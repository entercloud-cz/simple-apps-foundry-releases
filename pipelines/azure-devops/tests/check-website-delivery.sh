#!/usr/bin/env bash
# check-website-delivery.sh — offline tests of a public website's publish job (ADR-0080, amended 2026-11-29 and
# 2026-11-30): scripts/website-publish.sh (validate, content, scan, release) and website-deploy.sh with the built
# platform CLI, a fake az (a folder per storage account and container, Content-MD5 kept as Blob Storage
# does, the calls logged), a fake bicep (names.bicep's outputs for the website) and a fake Trivy (it finds a
# "secret" in any file holding SAF_FAKE_SECRET). No Azure:
#
#   1. validate: the live target needs the default branch as Build.SourceBranch AND as the checked-out
#      app ref, the draft target refs/heads/draft; another branch fails before anything else;
#   2. content packs the checkout's public/ as site.tar and writes site-files.json; scan and release write
#      the release manifest (kind website, target, digest = content hash);
#   3. a live publish: every file goes to the live account's $web, HTML with Cache-Control no-cache and
#      last, the release marker, release-result.json (target live, the counts);
#   4. the same content again: nothing uploaded, 4 storage calls in all (marker, list, marker, smoke);
#   5. a new version: only the changed file goes up, the file it no longer has is deleted, a blob with
#      an odd name that the delivery never wrote is left alone;
#   6. the newer-run guard: an older run changes nothing (skipped-newer-deployed);
#   7. tampered content (a file changed after the manifest): the upload fails before any az call;
#   8. the draft: a push to draft goes to the draft account only, the live account is untouched;
#   9. redeploy of an earlier run (go back): no newer-run guard, the marker names that run;
#  10. static website off ($web missing): the upload fails with the provisioning hint and the failure
#      not-ready; a data role that isn't effective yet is tried again, then not-ready too;
#  11. platform.yaml still asks for an npm build: content fails with the reason; website.build none
#      (an rc.20 starter) publishes;
#  12. a secret in the content stops the publish (scan), with the failure secret;
#  13. an archive with a link or a path that isn't a plain URL path is refused (saf_extract_site);
#  14. content the app definition's documents don't fit: the failure content;
#  15. a role-convention environment whose token is not its name (ADR-0084): the naming input is instance.yaml's, the
#      account follows the token, the service connection and the environment keep the name.
#
# Needs: bash, jq, tar, python3, node and the built CLI (tools/platform-cli: npm ci && npm run build).

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
scripts="$repo/pipelines/azure-devops/scripts"
# The CI provider of this run (SAF_TEST_CI, ci-env.sh): ci_export, ci_run_var.
# shellcheck source=ci-env.sh
source "$here/ci-env.sh"
[ -f "$repo/tools/platform-cli/dist/src/cli.js" ] || { echo "build the platform CLI first (tools/platform-cli: npm ci && npm run build)" >&2; exit 2; }

root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
fails=0
pass() { printf 'ok    %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; fails=$((fails + 1)); }
expect() { # expect <label> <command...>: the command must succeed
  local label="$1"; shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

pin="$(jq -r '.tools.bicep.version' "$repo/pipelines/azure-devops/tools/tools.json")"
core_ref="refs/tags/$(sed -n 's/^coreVersion: *\([^ #]*\).*/\1/p' "$repo/config/examples/instance.example.yaml")"

# ---------------------------------------------------------------------------------------------
# A workspace: core (scripts and CLI of this checkout, names.bicepparam in a folder of its own),
# platform-config (the example instance and the hotel-news website), the website repo, fake tools.
# ---------------------------------------------------------------------------------------------
new_ws() { # new_ws <name>: sets ws, store and the environment of one simulated job
  ws="$root/$1"
  mkdir -p "$ws/s/core/infra/app/delivery" "$ws/s/config/apps/hotel-news" "$ws/s/app" "$ws/tools/saf/bin" "$ws/fake"
  ln -s "$repo/pipelines" "$ws/s/core/pipelines"
  ln -s "$repo/tools" "$ws/s/core/tools"
  cp "$repo/infra/app/delivery/names.bicepparam" "$ws/s/core/infra/app/delivery/"
  cp "$repo/config/examples/instance.example.yaml" "$ws/s/config/instance.yaml"
  cp "$repo/config/examples/apps/hotel-news/app.yaml" "$ws/s/config/apps/hotel-news/app.yaml"
  store="$root/store"
  mkdir -p "$store"
  write_fakes
  ci_export "$ws" "$ws/tools" 1 "$ws/fake/github-output"
  export FAKE_STORE="$store" FAKE_LOG="$ws/fake/az.log" FAKE_BICEP_LOG="$ws/fake/bicep.log" FAKE_PIN="$pin"
  export PATH="$ws/tools/saf/bin:$PATH"
  : > "$ws/fake/az.log"
}

write_fakes() {
  # bicep: --version, and `snapshot` of names.bicepparam: the website's names from SAF_NAMES_JSON, as names.bicep derives them:
  # the naming input is required (no default) and a legacy token is the environment's name (ADR-0084); an app's names follow
  # the token, the names in a shared scope (Azure DevOps) the environment's name.
  cat > "$ws/tools/saf/bin/bicep" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = --version ]; then echo "Bicep CLI version $FAKE_PIN (fake)"; exit 0; fi
[ "${1:-}" = snapshot ] || { echo "fake bicep: $*" >&2; exit 2; }
param="$2"
slug="$(jq -r '.slug' <<<"$SAF_NAMES_JSON")"; env="$(jq -r '.environmentName' <<<"$SAF_NAMES_JSON")"
gen="$(jq -r '.generation' <<<"$SAF_NAMES_JSON")"
token="$(jq -er '.environmentNaming.token' <<<"$SAF_NAMES_JSON")" || { echo "fake bicep: environmentNaming is missing" >&2; exit 2; }
if [ "$(jq -r '.environmentNaming.convention' <<<"$SAF_NAMES_JSON")" = legacy ] && [ "$token" != "$env" ]; then
  echo "fake bicep: a legacy token is the environment's name" >&2; exit 2
fi
printf '%s\n' "$SAF_NAMES_JSON" >> "${FAKE_BICEP_LOG:?}"
jq -n --arg s "$slug" --arg e "$env" --arg t "$token" --arg g "$gen" \
  '{outputs: {websiteStorageAccount: ("web" + ($s | gsub("-"; "")) + $t + $g), websiteDraftStorageAccount: ("draft" + ($s | gsub("-"; "")) + $t + $g),
    websiteReleaseContainer: "saf-release", adoServiceConnection: ("sc-" + $s + "-" + $e), adoEnvironment: ($s + "-" + $e),
    appResourceGroup: ("rg-contoso-app-" + $s + "-" + $t)}}' \
  > "${param%.bicepparam}.snapshot.json"
EOF
  # trivy: --version, `fs --scanners secret|vuln ... --output <file> <dir>`: a secret in any file with SAF_FAKE_SECRET.
  cat > "$ws/tools/saf/bin/trivy" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = --version ]; then echo "Version: 0.0.0 (fake)"; exit 0; fi
out=""; prev=""; scanner=""
for a in "$@"; do
  [ "$prev" = --output ] && out="$a"
  [ "$prev" = --scanners ] && scanner="$a"
  prev="$a"
done
dir="${!#}"
if [ "$scanner" = secret ] && grep -rlq SAF_FAKE_SECRET "$dir"; then
  f="$(grep -rl SAF_FAKE_SECRET "$dir" | head -n 1)"
  jq -n --arg t "${f#"$dir"/}" '{SchemaVersion: 2, Results: [{Target: $t, Secrets: [{RuleID: "aws-access-key-id", Title: "AWS Access Key ID", StartLine: 1}]}]}' > "$out"
else
  printf '{"SchemaVersion":2,"Results":[]}\n' > "$out"
fi
EOF
  # az: account show, config set, bicep version, and the storage data plane on folders of FAKE_STORE.
  # Every uploaded blob keeps its Content-MD5 (base64), Content-Type, Cache-Control and size, as Blob Storage
  # does for a blob put in one request.
  cat > "$ws/tools/saf/bin/az" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_LOG"
arg() { # arg <option>: the value after it
  local want="$1"; shift; local prev=""
  for a in "${ARGS[@]}"; do if [ "$prev" = "$want" ]; then printf '%s' "$a"; return 0; fi; prev="$a"; done
  return 1
}
meta() { # meta <file> <type> <cache>
  jq -n --arg t "$2" --arg c "$3" --arg m "$(python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1")" \
    --argjson s "$(wc -c < "$1")" '{type: $t, cache: $c, md5: $m, size: $s}' > "$1.meta"
}
ARGS=("$@")
case "$1 $2" in
  "account show") echo "${FAKE_SUBSCRIPTION:?}"; exit 0 ;;
  "config set") exit 0 ;;
  "bicep version") echo "Bicep CLI version $FAKE_PIN (fake)"; exit 0 ;;
esac
[ "$1" = storage ] || { echo "fake az: unexpected $*" >&2; exit 2; }
case " $* " in *" --auth-mode login "*) ;; *) echo "fake az: storage call without --auth-mode login" >&2; exit 2 ;; esac
account="$(arg --account-name)"
if [ -n "${FAKE_DENY:-}" ]; then
  # The delivery identity's data role isn't effective yet: FAKE_DENY calls are refused, then it works.
  n="$(cat "$FAKE_STORE/deny.count" 2>/dev/null || echo 0)"
  if [ "$n" -lt "$FAKE_DENY" ]; then
    echo $((n + 1)) > "$FAKE_STORE/deny.count"
    echo "ErrorCode:AuthorizationPermissionMismatch This request is not authorized to perform this operation using this permission." >&2
    exit 3
  fi
fi
case "$2 $3" in
  "blob list")
    dir="$FAKE_STORE/$account/$(arg --container-name)"
    [ -d "$dir" ] || { echo "ErrorCode:ContainerNotFound The specified container does not exist." >&2; exit 3; }
    (cd "$dir" && find . -type f ! -name '*.meta' | sed 's|^\./||' | sort) | while IFS= read -r f; do
      if [ -f "$dir/$f.meta" ]; then
        jq -c --arg n "$f" '{name: $n, md5: .md5, contentType: .type, cacheControl: .cache, size: .size}' "$dir/$f.meta"
      else
        jq -nc --arg n "$f" '{name: $n, md5: null, contentType: null, cacheControl: null, size: null}'
      fi
    done | jq -s . ;;
  "blob download")
    src="$FAKE_STORE/$account/$(arg --container-name)/$(arg --name)"
    [ -f "$src" ] || { echo "ErrorCode:BlobNotFound The specified blob does not exist." >&2; exit 3; }
    cp "$src" "$(arg --file)" ;;
  "blob upload")
    dir="$FAKE_STORE/$account/$(arg --container-name)"; mkdir -p "$dir"
    cp "$(arg --file)" "$dir/$(arg --name)"
    meta "$dir/$(arg --name)" "$(arg --content-type)" "" ;;
  "blob upload-batch")
    dir="$FAKE_STORE/$account/$(arg --destination)"; src="$(arg --source)"
    type="$(arg --content-type)"; cache="$(arg --content-cache-control)"
    printf 'batch %s %s\n' "$account" "$type" >> "$FAKE_STORE/batches.log"
    (cd "$src" && find . -type f | sed 's|^\./||') | while IFS= read -r f; do
      mkdir -p "$(dirname "$dir/$f")"; cp "$src/$f" "$dir/$f"
      printf 'put %s %s\n' "$account" "$f" >> "$FAKE_STORE/puts.log"
      meta "$dir/$f" "$type" "$cache"
    done ;;
  "blob delete")
    f="$FAKE_STORE/$account/$(arg --container-name)/$(arg --name)"
    [ -f "$f" ] || { echo "ErrorCode:BlobNotFound" >&2; exit 3; }
    rm -f "$f" "$f.meta" ;;
  "blob show")
    jq '{type: .type, cache: .cache, md5: .md5}' "$FAKE_STORE/$account/$(arg --container-name)/$(arg --name).meta" ;;
  *) echo "fake az: unexpected $*" >&2; exit 2 ;;
esac
EOF
  chmod +x "$ws/tools/saf/bin/bicep" "$ws/tools/saf/bin/az" "$ws/tools/saf/bin/trivy"
}

cli() { node "$repo/tools/platform-cli/dist/src/cli.js" "$@"; }

# The website repo (build none) and its first version.
website_v1() {
  cat > "$ws/s/app/platform.yaml" <<'EOF'
schemaVersion: "1.0-draft"
app: hotel-news
kind: website
EOF
  rm -rf "$ws/s/app/public"
  mkdir -p "$ws/s/app/public/css" "$ws/s/app/public/img" "$ws/s/app/public/.well-known"
  printf '<!doctype html><h1>Hotel News</h1>\n' > "$ws/s/app/public/index.html"
  printf '<!doctype html><h1>Not found</h1>\n' > "$ws/s/app/public/404.html"
  printf 'h1{color:teal}\n' > "$ws/s/app/public/css/site.css"
  printf 'PNG' > "$ws/s/app/public/img/logo.png"
  printf 'Contact: mailto:security@contoso.com\n' > "$ws/s/app/public/.well-known/security.txt"
}

params_json() { # params_json <action> <target env> <source run>
  jq -nc --arg a "$1" --arg t "$2" --argjson r "$3" \
    '{app: {slug: "hotel-news", defaultBranch: "refs/heads/main", kind: "website"}, environments: [{name: "prod", kind: "prod", promoteFrom: ""}],
      action: $a, targetEnvironment: $t, sourceRunId: $r}'
}

# validate (as the publish job's first step): SAF_TARGET, Build.SourceBranch, the checked-out app ref.
validate() { # validate <target> <Build.SourceBranch> <app ref>
  SAF_PARAMS_JSON="$(params_json deliver none 0)" SAF_SLUG=hotel-news SAF_DEFAULT_BRANCH=refs/heads/main SAF_TARGET="$1" \
    BUILD_SOURCEBRANCH="$2" RESOURCES_REPOSITORIES_APP_REF="$3" RESOURCES_REPOSITORIES_CORE_REF="$core_ref" \
    bash "$scripts/website-publish.sh" validate > "$ws/fake/validate.log" 2>&1
}

# content, scan and release of the website in ws as run <id> for <target>: the release-manifest folder and
# saf-out/site/site.tar are where the upload reads them.
publish_content() { # publish_content <run id> <target>
  export SAF_SLUG=hotel-news "$(ci_run_var)=$1"
  rm -rf "$ws/saf-out" "$ws/saf-work"
  bash "$scripts/website-publish.sh" content > "$ws/fake/content.log" 2>&1 || { cat "$ws/fake/content.log"; return 1; }
  bash "$scripts/website-publish.sh" scan > "$ws/fake/scan.log" 2>&1 || { cat "$ws/fake/scan.log"; return 1; }
  SAF_TARGET="$2" RESOURCES_REPOSITORIES_APP_REF=refs/heads/main RESOURCES_REPOSITORIES_APP_VERSION=0123456789abcdef0123456789abcdef0123456"$(( $1 % 10 ))" \
    RESOURCES_REPOSITORIES_CORE_REF="$core_ref" bash "$scripts/website-publish.sh" release >> "$ws/fake/scan.log" 2>&1 \
    || { cat "$ws/fake/scan.log"; return 1; }
}

upload() { # upload <target> <run id>: website-deploy.sh as run <id>; output in $ws/fake/deploy.log
  rm -rf "$ws/saf-out/release-result" "$ws/saf-work/website-deploy"
  : > "$FAKE_LOG"
  env "$(ci_run_var)=$2" SAF_ENV_NAME=prod SAF_TARGET="$1" SAF_SERVICE_CONNECTION="sc-hotel-news-prod" \
    SAF_ADO_ENVIRONMENT="hotel-news-prod" SAF_ACTION="${SAF_ACTION:-deliver}" SAF_STORAGE_RETRY_SECONDS=0 \
    bash "$scripts/website-deploy.sh" > "$ws/fake/deploy.log" 2>&1
}

failure() { jq -r '.reason' "$ws/saf-out/release-result/website-failure.json" 2>/dev/null || echo none; }

result() { jq -r "$1" "$ws/saf-out/release-result/release-result.json"; }
storage_calls() { grep -c '^storage' "$FAKE_LOG" || true; }

# ---------------------------------------------------------------------------------------------
new_ws job
FAKE_SUBSCRIPTION="$(cli pipeline instance-env --instance "$ws/s/config/instance.yaml" --env prod --output "$ws/fake/env.json" > /dev/null && jq -r '.subscriptionId' "$ws/fake/env.json")"
export FAKE_SUBSCRIPTION
website_v1
live=webhotelnewsprod0
draft=drafthotelnewsprod0

# 1. validate: the branch
expect "1 live from the default branch" validate live refs/heads/main refs/heads/main
expect "1 draft from the branch draft" validate draft refs/heads/draft refs/heads/draft
if validate live refs/heads/feature refs/heads/feature; then fail "1 another branch fails"; else pass "1 another branch fails"; fi
if validate live refs/heads/main refs/heads/feature; then fail "1 a hand-queued run with another app ref fails"; else pass "1 a hand-queued run with another app ref fails"; fi
expect "1 ...naming the checkout" grep -q "the website's checkout is not its live branch" "$ws/fake/validate.log"
if validate draft refs/heads/main refs/heads/main; then fail "1 the draft target from the default branch fails"; else pass "1 the draft target from the default branch fails"; fi

# 2. content, scan, release
expect "2 content, scan and release of run 100" publish_content 100 live
hash1="$(jq -r '.contentHash' "$ws/saf-out/release-manifest/site-files.json")"
expect "2 site.tar holds the checkout's public/" test "$(tar -tf "$ws/saf-out/site/site.tar" | grep -c 'index.html')" = 1
expect "2 the release manifest: website, live, digest = content hash, no library scan" \
  test "$(jq -r '[.kind, .target, .digest, .files, (.verdict == null), .secrets.count] | map(tostring) | join(" ")' "$ws/saf-out/release-manifest/release-manifest.json")" = "website live $hash1 5 true 0"
expect "2 HTML is no-cache in site-files.json" \
  test "$(jq -r '.files[] | select(.path == "index.html") | .cacheControl' "$ws/saf-out/release-manifest/site-files.json")" = no-cache

# 3. a live publish
mkdir -p "$store/$live/\$web" "$store/$draft/\$web"
: > "$store/batches.log"; : > "$store/puts.log"
if upload live 100; then pass "3 the live publish succeeds"; else fail "3 the live publish succeeds"; cat "$ws/fake/deploy.log"; fi
expect "3 every file is in the live \$web" test "$(cd "$store/$live/\$web" && find . -type f ! -name '*.meta' | wc -l)" = 5
expect "3 HTML has its type and no-cache" \
  test "$(jq -r '"\(.type)|\(.cache)"' "$store/$live/\$web/index.html.meta")" = "text/html; charset=utf-8|no-cache"
expect "3 a PNG keeps image/png" test "$(jq -r '.type' "$store/$live/\$web/img/logo.png.meta")" = image/png
expect "3 the HTML batch is the last upload" test "$(tail -n 1 "$store/batches.log")" = "batch $live text/html; charset=utf-8"
expect "3 the release marker names run 100" test "$(jq -r '"\(.runId) \(.target)"' "$store/$live/saf-release/release.json")" = "100 live"
expect "3 release-result: succeeded, live, digest = content hash, 5 uploaded" \
  test "$(result '[.result, .kind, .target, .digest, .storageAccount, .uploaded, .unchanged, .deleted] | map(tostring) | join(" ")')" = "succeeded website live $hash1 $live 5 0 0"
expect "3 every storage call used Entra ID" bash -c "! grep '^storage' \"\$FAKE_LOG\" | grep -v -- '--auth-mode login'"
expect "3 the draft account is untouched" test -z "$(ls -A "$store/$draft/\$web")"

# 4. the same content again (run 101): nothing uploaded, four storage calls
expect "4 run 101 with the same content" publish_content 101 live
: > "$store/puts.log"
if upload live 101; then pass "4 publishes"; else fail "4 publishes"; cat "$ws/fake/deploy.log"; fi
expect "4 nothing uploaded" test ! -s "$store/puts.log"
expect "4 four storage calls: the marker, one listing, the marker, the smoke test" test "$(storage_calls)" = 4
expect "4 release-result counts 5 unchanged" test "$(result '"\(.uploaded) \(.unchanged)"')" = "0 5"

# 5. a new version: img/logo.png removed, the CSS changed; a stray blob with an odd name stays
rm "$ws/s/app/public/img/logo.png"
printf 'h1{color:navy}\n' > "$ws/s/app/public/css/site.css"
printf 'x' > "$store/$live/\$web/odd name.txt"
expect "5 run 102" publish_content 102 live
: > "$store/puts.log"
expect "5 publish run 102" upload live 102
expect "5 only the changed CSS goes up" test "$(cat "$store/puts.log")" = "put $live css/site.css"
expect "5 the file the new version no longer has is gone" test ! -e "$store/$live/\$web/img/logo.png"
expect "5 the changed CSS is there" grep -q navy "$store/$live/\$web/css/site.css"
expect "5 a blob the delivery never writes is left alone, with a warning" \
  bash -c "test -e \"$store/$live/\\\$web/odd name.txt\" && grep -q 'left alone' \"$ws/fake/deploy.log\""
hash2="$(jq -r '.contentHash' "$ws/saf-out/release-manifest/site-files.json")"
cp -R "$ws/saf-out/release-manifest" "$root/manifest-102"
cp "$ws/saf-out/site/site.tar" "$root/site-102.tar"

# 6. the newer-run guard: run 99's publish after 102 changes nothing
expect "6 run 99" publish_content 99 live
if upload live 99; then pass "6 an older run exits 0"; else fail "6 an older run exits 0"; fi
expect "6 result skipped-newer-deployed" test "$(result '.result')" = skipped-newer-deployed
expect "6 nothing was uploaded" bash -c "! grep -q 'upload' \"\$FAKE_LOG\""
expect "6 the marker still names run 102" test "$(jq -r '.runId' "$store/$live/saf-release/release.json")" = 102

# 7. tampered content: a file changed after the manifest; no az call at all
expect "7 run 103" publish_content 103 live
tamper="$root/tamper"; rm -rf "$tamper"; mkdir -p "$tamper"
tar -xf "$ws/saf-out/site/site.tar" -C "$tamper"
printf 'evil' > "$tamper/index.html"
tar --create --file "$ws/saf-out/site/site.tar" --directory "$tamper" .
if upload live 103; then fail "7 tampered content fails"; else pass "7 tampered content fails"; fi
expect "7 ...before any az call" test ! -s "$FAKE_LOG"
expect "7 ...naming the file" grep -q 'index.html differs from site-files.json' "$ws/fake/deploy.log"

# 8. the draft: a new page on the branch draft goes to the draft account only
printf '<!doctype html><h1>Coming soon</h1>\n' > "$ws/s/app/public/soon.html"
expect "8 run 104 for the draft" publish_content 104 draft
before="$(cd "$store/$live/\$web" && find . -type f -print0 | sort -z | xargs -0 sha256sum)"
if upload draft 104; then pass "8 the draft publish succeeds"; else fail "8 the draft publish succeeds"; cat "$ws/fake/deploy.log"; fi
expect "8 the draft account has the new page" test -f "$store/$draft/\$web/soon.html"
expect "8 the live account is unchanged" test "$(cd "$store/$live/\$web" && find . -type f -print0 | sort -z | xargs -0 sha256sum)" = "$before"
expect "8 the draft's own marker names run 104" test "$(jq -r '"\(.runId) \(.target)"' "$store/$draft/saf-release/release.json")" = "104 draft"
expect "8 release-result: target draft, the draft account" test "$(result '"\(.target) \(.storageAccount)"')" = "draft $draft"
rm "$ws/s/app/public/soon.html"
if upload live 104; then fail "8 a draft manifest never goes live"; else pass "8 a draft manifest never goes live"; fi

# 9. redeploy of run 102 (go back): the source run's artifacts as source-run.sh check stages them
rm -rf "$ws/saf-out" && mkdir -p "$ws/saf-out/site"
cp -R "$root/manifest-102" "$ws/saf-out/release-manifest"
cp "$root/site-102.tar" "$ws/saf-out/site/site.tar"
jq -n --arg c "$(jq -r '.commit' "$ws/saf-out/release-manifest/release-manifest.json")" '{runId: 102, commit: $c, appRef: "refs/heads/main", path: "rollback"}' \
  > "$ws/saf-out/release-manifest/source.json"
if bash "$scripts/website-publish.sh" gate > "$ws/fake/gate.log" 2>&1; then fail "9 no scan gate any more"; else pass "9 no scan gate any more"; fi
if SAF_ACTION=redeploy upload live 205; then pass "9 redeploy of run 102 in run 205"; else fail "9 redeploy of run 102 in run 205"; cat "$ws/fake/deploy.log"; fi
expect "9 the marker names run 102, the result the redeploy" \
  test "$(jq -r '.runId' "$store/$live/saf-release/release.json") $(result '"\(.action) \(.imageRunId) \(.runId) \(.digest)"')" = "102 redeploy 102 205 $hash2"
if SAF_ACTION=redeploy upload draft 206; then fail "9 a draft is never redeployed"; else pass "9 a draft is never redeployed"; fi

# 10. static website off
rm -rf "$store/$live/\$web"
expect "10 run 106" publish_content 106 live
if upload live 106; then fail "10 a missing \$web fails"; else pass "10 a missing \$web fails"; fi
expect "10 ...with the provisioning hint" grep -q 'static website is not on yet' "$ws/fake/deploy.log"
expect "10 ...as the failure not-ready (the platform's side)" test "$(failure)" = not-ready
mkdir -p "$store/$live/\$web"
rm -f "$store/deny.count"
if FAKE_DENY=3 upload live 106; then pass "10 a data role not effective yet: tried again, then published"; else fail "10 a data role not effective yet: tried again, then published"; cat "$ws/fake/deploy.log"; fi
expect "10 ...saying it waits" grep -q "doesn't accept this publish yet" "$ws/fake/deploy.log"
rm -f "$store/deny.count"
expect "10 run 109" publish_content 109 live
if FAKE_DENY=99 upload live 109; then fail "10 a role that never becomes effective fails"; else pass "10 a role that never becomes effective fails"; fi
expect "10 ...as the failure not-ready" test "$(failure)" = not-ready
rm -f "$store/deny.count"

# 11. platform.yaml still asks for an npm build: refused; website.build none (an rc.20 starter) publishes
printf 'website:\n  build: npm\n' >> "$ws/s/app/platform.yaml"
if publish_content 107 live > /dev/null 2>&1; then fail "11 npm in platform.yaml fails"; else pass "11 npm in platform.yaml fails"; fi
expect "11 ...saying the platform builds nothing" grep -q "builds nothing" "$ws/fake/content.log"
website_v1
printf 'website:\n  build: none\n  output: public\n' >> "$ws/s/app/platform.yaml"
expect "11 website.build none and output public still publish" publish_content 110 live
website_v1

# 12. a secret in the content stops the publish
printf 'const key = "SAF_FAKE_SECRET";\n' > "$ws/s/app/public/app.js"
if publish_content 108 live > /dev/null 2>&1; then fail "12 a secret in the content fails"; else pass "12 a secret in the content fails"; fi
expect "12 ...naming the file" grep -q "a secret (aws-access-key-id" "$ws/fake/scan.log"
expect "12 ...as the failure secret" test "$(failure)" = secret
rm "$ws/s/app/public/app.js"

# 13. saf_extract_site refuses links and odd paths
odd="$root/odd"; mkdir -p "$odd/c"; printf 'x' > "$odd/c/index.html"; ln -s /etc/hostname "$odd/c/link.txt"
tar --create --file "$odd/link.tar" --directory "$odd/c" .
rm "$odd/c/link.txt"; printf 'x' > "$odd/c/my page.html"
tar --create --file "$odd/space.tar" --directory "$odd/c" .
for t in link space; do
  if (bash -c "source \"$scripts/lib.sh\"; saf_extract_site \"$odd/$t.tar\" \"$odd/out-$t\"") > /dev/null 2>&1; then
    fail "13 saf_extract_site refuses the $t archive"
  else
    pass "13 saf_extract_site refuses the $t archive"
  fi
done

# 14. content that doesn't fit the app definition's documents: the failure content
yq_app="$ws/s/config/apps/hotel-news/app.yaml"
cp "$yq_app" "$root/app.yaml.bak"
sed -i 's/^  indexDocument: index.html/  indexDocument: start.html/' "$yq_app"
if publish_content 111 live > /dev/null 2>&1; then fail "14 content without app.yaml's start page fails"; else pass "14 content without app.yaml's start page fails"; fi
expect "14 ...as the failure content" test "$(failure)" = content
cp "$root/app.yaml.bak" "$yq_app"

# 15. ADR-0084: the environment `prod` in the role convention with the token `east`, which is not its name. The naming input
# is instance.yaml's (a platform-owned source, never the website's repository), the account follows the token, and the
# service connection and the Azure DevOps environment keep the environment's name.
new_ws role
rm -rf "$store"; mkdir -p "$store"
sed -i '/^  - name: prod$/,/^    subscriptionId:/ s/^    kind: prod$/    kind: prod\n    azureNames:\n      convention: role\n      token: east/' "$ws/s/config/instance.yaml"
FAKE_SUBSCRIPTION="$(cli pipeline instance-env --instance "$ws/s/config/instance.yaml" --env prod --output "$ws/fake/env.json" > /dev/null && jq -r '.subscriptionId' "$ws/fake/env.json")"
export FAKE_SUBSCRIPTION
expect "15 instance-env gives the role convention's naming input" \
  test "$(jq -c '.azureNames' "$ws/fake/env.json")" = '{"convention":"role","role":"apps","token":"east"}'
website_v1
role_live=webhotelnewseast0
mkdir -p "$store/$role_live/\$web"
expect "15 run 300" publish_content 300 live
if upload live 300; then pass "15 the live publish succeeds"; else fail "15 the live publish succeeds"; cat "$ws/fake/deploy.log"; fi
expect "15 the files are in the account the token names" test -f "$store/$role_live/\$web/index.html"
expect "15 ...and in none that carries the environment's name" test ! -e "$store/webhotelnewsprod0"
expect "15 release-result names the account of the token" test "$(result .storageAccount)" = "$role_live"
expect "15 names.bicep got instance.yaml's naming input and the logical name" \
  test "$(tail -n 1 "$ws/fake/bicep.log" | jq -c '[.environmentName, .environmentNaming]')" = '["prod",{"convention":"role","role":"apps","token":"east"}]'

if [ "$fails" -gt 0 ]; then
  echo "check-website-delivery: $fails failure(s)"
  exit 1
fi
echo "check-website-delivery: all passed"
