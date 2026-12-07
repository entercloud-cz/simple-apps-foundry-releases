#!/usr/bin/env bash
# check-core-fetch.sh — the steps of core's reusable workflows that fetch core (ADR-0081 section 4, open question 11),
# run as GitHub would run them, offline: the `run:` text of the job core's step "Core at this run's commit" and of a
# later job's step of the same name, taken from .github/workflows/saf-platform.yml, against
#   - a fake OIDC endpoint (ACTIONS_ID_TOKEN_REQUEST_URL) that answers a token with the claims a case sets, and only
#     to the audience saf-core;
#   - the public releases repository as a local bare repository (git's insteadOf for its https URL);
#   - platform-config's pipelines/inputs/core.json in a fake GITHUB_WORKSPACE.
# Checks:
#   1. core: the release tag at the token's job_workflow_sha passes and writes sha, tag and env to GITHUB_OUTPUT; the
#      environment is the caller's file name (platform.yml is the platform environment, platform-<env>.yml another,
#      ADR-0084 section 1);
#   2. core: a tag at another commit, another workflow of core, a branch instead of a tag, a caller that isn't
#      platform.yml or platform-<env>.yml (platform-platform.yml included), a releases repository that isn't
#      https://github.com/<owner>/<repo>, and a token asked for with another audience all fail, writing no output;
#   3. a later job: the tag at core's commit is checked out into s/core; at another commit it fails;
#   4. validate: the step "Names of this environment's deploy" writes the GitHub environments and the federated
#      credentials the CLI names for the environment (`platform pipeline platform-names`), and fails when the caller's
#      file is not the workflow the CLI names for it.
# Needs bash, git, jq, curl, node with the platform CLI built (tools/platform-cli), python3 (PyYAML, as check-workflows.py).

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
workflow="$repo/.github/workflows/saf-platform.yml"
tmp="$(mktemp -d)"
server_pid=""
cleanup() {
  if [ -n "$server_pid" ]; then kill "$server_pid" 2> /dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

failures=0
check() {
  local what="$1"
  shift
  if "$@"; then
    printf 'ok    %s\n' "$what"
  else
    printf 'FAIL  %s\n' "$what"
    failures=$((failures + 1))
  fi
}

# The run text of a job's step (default "Core at this run's commit").
step_of() {
  local step="Core at this run's commit"
  python3 - "$workflow" "$1" "${2:-$step}" << 'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for s in doc["jobs"][sys.argv[2]]["steps"] if s.get("name") == sys.argv[3]]
assert len(steps) == 1, f"job {sys.argv[2]}: expected one step {sys.argv[3]!r}"
sys.stdout.write(steps[0]["run"])
PY
}
step_of core > "$tmp/core-step.sh"
step_of validate > "$tmp/later-step.sh"
step_of validate "Names of this environment's deploy" > "$tmp/names-step.sh"

# The releases repository: two release commits, v1.2.3 and v1.2.4.
fgit() { git -c user.name=test -c user.email=test@example.invalid -c init.defaultBranch=main -c commit.gpgsign=false "$@"; }
src="$tmp/src"
fgit init -q "$src"
printf 'one\n' > "$src/file"
fgit -C "$src" add file
fgit -C "$src" commit -qm "SAF core v1.2.3"
fgit -C "$src" tag v1.2.3
printf 'two\n' > "$src/file"
fgit -C "$src" commit -qam "SAF core v1.2.4"
fgit -C "$src" tag v1.2.4
fgit clone -q --bare "$src" "$tmp/releases.git"
sha123="$(git -C "$src" rev-parse 'v1.2.3^{commit}')"
sha124="$(git -C "$src" rev-parse 'v1.2.4^{commit}')"
RELEASES=https://github.com/contoso/simple-apps-foundry-releases

# The fake OIDC endpoint: the claims of $tmp/claims.json, only for the audience saf-core.
cat > "$tmp/oidc.py" << 'PY'
import base64, json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
claims_file = sys.argv[1]
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if self.headers.get("Authorization") != "bearer request-token" or q.get("audience") != ["saf-core"]:
            self.send_response(400); self.end_headers(); return
        claims = json.load(open(claims_file))
        jwt = ".".join([b64(b'{"alg":"RS256"}'), b64(json.dumps(claims).encode()), "sig"])
        body = json.dumps({"value": jwt}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
s = HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[2], "w").write(str(s.server_port))
s.serve_forever()
PY
printf '{}' > "$tmp/claims.json"
python3 "$tmp/oidc.py" "$tmp/claims.json" "$tmp/port" &
server_pid=$!
for _ in $(seq 1 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done
port="$(cat "$tmp/port")"
oidc_url="http://127.0.0.1:$port/token?api-version=2.0"

# run_step <script> <workspace>: the step as GitHub runs it (bash -e), with the environment of the case.
run_step() {
  local script="$1" ws="$2"
  : > "$ws/output"
  env -i PATH="$PATH" HOME="$tmp" \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.$tmp/releases.git.insteadOf" GIT_CONFIG_VALUE_0="$RELEASES.git" \
    GITHUB_WORKSPACE="$ws" GITHUB_OUTPUT="$ws/output" \
    GITHUB_WORKFLOW_REF="${CASE_CALLER:-contoso/contoso-platform-config/.github/workflows/platform-prod.yml@refs/heads/main}" \
    ACTIONS_ID_TOKEN_REQUEST_URL="$oidc_url" \
    ACTIONS_ID_TOKEN_REQUEST_TOKEN="${CASE_REQUEST_TOKEN:-request-token}" \
    SAF_CORE_SHA="${CASE_SHA:-}" SAF_CORE_TAG="${CASE_TAG:-}" \
    bash -e "$script" > "$ws/log" 2>&1
}
# workspace <name> [releases]: a fresh GITHUB_WORKSPACE with platform-config's core.json.
workspace() {
  local ws="$tmp/ws-$1"
  mkdir -p "$ws/s/config/pipelines/inputs"
  jq -n --arg r "${2:-$RELEASES}" '{coreVersion: "v1.2.3", releasesRepository: $r}' > "$ws/s/config/pipelines/inputs/core.json"
  printf '%s' "$ws"
}
claims() { jq -n --arg ref "$1" --arg sha "$2" '{job_workflow_ref: $ref, job_workflow_sha: $sha}' > "$tmp/claims.json"; }
CORE_REF=contoso/contoso-core/.github/workflows/saf-platform.yml@refs/tags

# 1. core: the release at the token's commit.
ws="$(workspace ok)"
claims "$CORE_REF/v1.2.3" "$sha123"
check "core: the tag at the token's job_workflow_sha passes" run_step "$tmp/core-step.sh" "$ws"
check "core: sha, tag and env (the caller's file name) as outputs" \
  test "$(sort "$ws/output" | paste -sd ' ' -)" = "env=prod sha=$sha123 tag=v1.2.3"
ws="$(workspace platform)"
CASE_CALLER="contoso/contoso-platform-config/.github/workflows/platform.yml@refs/heads/main" check "core: platform.yml is the platform environment" run_step "$tmp/core-step.sh" "$ws"
check "core: its env output is platform" test "$(sort "$ws/output" | paste -sd ' ' -)" = "env=platform sha=$sha123 tag=v1.2.3"

# 2. core: every other case fails and writes no output.
refuse() {
  local what="$1" ws
  ws="$(workspace "${2:-x}" "${3:-$RELEASES}")"
  if run_step "$tmp/core-step.sh" "$ws"; then return 1; fi
  [ ! -s "$ws/output" ] || return 1
  grep -q "$what" "$ws/log"
}
claims "$CORE_REF/v1.2.3" "$sha124"
check "core: a tag at another commit than the token's fails" refuse "is not this run's commit of core" a
claims "contoso/contoso-core/.github/workflows/saf-other.yml@refs/tags/v1.2.3" "$sha123"
check "core: another workflow of core fails" refuse "is not core's saf-platform.yml at a release tag" b
claims "contoso/contoso-core/.github/workflows/saf-platform.yml@refs/heads/main" "$sha123"
check "core: a branch instead of a release tag fails" refuse "is not core's saf-platform.yml at a release tag" c
claims "$CORE_REF/v1.2.3" "$sha123"
CASE_CALLER="contoso/contoso-platform-config/.github/workflows/sneaky.yml@refs/heads/main" check "core: a caller that isn't platform.yml or platform-<env>.yml fails" refuse "is not platform-config's" d
CASE_CALLER="contoso/contoso-platform-config/.github/workflows/platform-platform.yml@refs/heads/main" check "core: platform-platform.yml is no caller (the platform environment's file is platform.yml)" refuse "not platform-platform.yml" g
CASE_CALLER="contoso/contoso-platform-config/.github/workflows/platform-prod.yml@refs/tags/v1.0.0" check "core: a caller on a tag, not a branch, fails" refuse "is not platform-config's" h
CASE_CALLER="contoso/contoso-platform-config/.github/workflows/platform-p.yml@refs/heads/main" check "core: an environment name of one character fails" refuse "is not platform-config's" i
check "core: a releases repository that isn't github.com/<owner>/<repo> fails" refuse "names no releases repository" e "https://example.invalid/x"
CASE_REQUEST_TOKEN=wrong check "core: a refused token request fails" refuse "" f

# 3. a later job: checked against core's commit, then checked out.
ws="$(workspace later)"
CASE_SHA="$sha124" CASE_TAG=v1.2.4 check "later job: the tag at core's commit is checked out" run_step "$tmp/later-step.sh" "$ws"
check "later job: s/core holds that release" test "$(cat "$ws/s/core/file" 2> /dev/null)" = two
ws="$(workspace later-bad)"
later_refused() { ! CASE_SHA="$sha123" CASE_TAG=v1.2.4 run_step "$tmp/later-step.sh" "$ws" && grep -q "is not this run's commit of core" "$ws/log"; }
check "later job: the tag at another commit than core's fails" later_refused

# 4. validate: the names of this environment's deploy, from the CLI, for the caller's file.
cli="$repo/tools/platform-cli/dist/src/cli.js"
if [ ! -f "$cli" ]; then
  printf 'FAIL  the platform CLI is not built (cd tools/platform-cli && npm ci && npm run build)\n'
  failures=$((failures + 1))
else
  names_ws="$tmp/ws-names"
  mkdir -p "$names_ws/s/config" "$names_ws/tmp"
  ln -s "$repo" "$names_ws/s/core"
  cp "$repo/config/examples/instance.platform.example.yaml" "$names_ws/s/config/instance.yaml"
  # names_step <environment> <caller file>: the step as GitHub runs it; its outputs in $names_ws/output.
  names_step() {
    : > "$names_ws/output"
    env -i PATH="$PATH" HOME="$tmp" GITHUB_WORKSPACE="$names_ws" GITHUB_OUTPUT="$names_ws/output" RUNNER_TEMP="$names_ws/tmp" \
      GITHUB_WORKFLOW_REF="contoso/contoso-platform-config/.github/workflows/$2@refs/heads/main" SAF_ENV_NAME="$1" \
      bash -e "$tmp/names-step.sh" > "$names_ws/log" 2>&1
  }
  output_of() { sort "$names_ws/output" | paste -sd ' ' -; }
  check "validate: platform.yml, the platform environment: platform-plan, platform, github-platform-plan, github-platform" names_step platform platform.yml
  check "validate: its outputs name no doubled word" \
    test "$(output_of)" = "deployCredential=github-platform deployEnvironment=platform planCredential=github-platform-plan planEnvironment=platform-plan"
  check "validate: platform-nonprod.yml, an app environment" names_step nonprod platform-nonprod.yml
  check "validate: its outputs carry the environment" \
    test "$(output_of)" = "deployCredential=github-platform-nonprod deployEnvironment=platform-nonprod planCredential=github-platform-nonprod-plan planEnvironment=platform-nonprod-plan"
  names_refused() {
    local what="$1"
    shift
    if names_step "$@"; then return 1; fi
    [ ! -s "$names_ws/output" ] && grep -q "$what" "$names_ws/log"
  }
  check "validate: the platform environment under platform-nonprod.yml fails" names_refused "is not the workflow instance.yaml gives this environment" platform platform-nonprod.yml
  check "validate: an app environment under platform.yml fails" names_refused "is not the workflow instance.yaml gives this environment" nonprod platform.yml
  check "validate: an environment instance.yaml lacks fails" names_refused "" staging platform-staging.yml
fi

if [ "$failures" -gt 0 ]; then
  printf 'check-core-fetch: %d check(s) failed\n' "$failures"
  exit 1
fi
printf 'check-core-fetch: all checks passed\n'
