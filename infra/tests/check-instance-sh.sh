#!/usr/bin/env bash
# check-instance-sh.sh — offline tests of infra/platform/instance/instance.sh (ADR-0066). No Azure, no Azure
# DevOps: a fake `az` that records every call and answers from fake deployments (the state fixtures of
# tools/platform-cli/test/fixtures/instance), a fake `dig`, and a fake `platform` that passes everything
# to the built CLI except `ado bootstrap`, which it records (the token only as set or not) and answers
# with the fixture's connections. config/examples/instance.example.yaml is the instance.
#
#   1. what-if by default, create with --apply: roles (sub scope, host subscription), entra-permissions
#      and portal-registration (validate by default: Graph has no what-if), audit-alert (the workspace's
#      group), bootstrap; the exact az command lines, the core .bicepparam, and SAF_INSTANCE_JSON equal to
#      infra/platform/instance/examples/;
#   2. the state: the host's bootstrap read for another environment's bootstrap, the federation from
#      `platform ado bootstrap plan --phase connections` for pass 2, the portal and platform
#      deployments; a missing deployment fails with what to run first;
#   3. the ReadOnly lock: a what-if never touches it; --apply stops while it exists and prints the
#      removal command; --remove-lock deletes it before the deployment, and puts it back when the
#      deployment fails;
#   4. ado: all runs connections, pipeline, grants, policies and, with approvals.entraChanges pullRequest,
#      connections again, then grants again (ADR-0049; plan, or apply with --apply), with the organisation of instance.yaml and the
#      bootstraps' outputs; the exit code is the last run of each phase; the token never on a command line;
#   5. sync: the registration and the portal deployment read from Azure, instance.yaml written only with --apply,
#      portal.apiBaseUrl only while it is not set;
#   6. preflight: read-only (no write, no deployment), blocking findings exit 1;
#   7. the CLI from the core checkout when `platform` is not on PATH; usage errors exit 2;
#   8. core (ADR-0067): the release from a local releases repository (real git, its https URLs rewritten to
#      local bare repositories by insteadOf in a test git config) and a fake `curl` for the GitHub Release
#      downloads: the checks (SHA256SUMS, release.json, the tag's commit, the commit's files against the
#      list), the plan, --apply (phase core, main and the tag pushed, never forced, phase core again), a tag
#      already at the release's commit, one at another commit (exit 2), coreReleases unset; a `git` wrapper
#      logs each call, so the token is seen to come only through the environment;
#   9. providers: the preview lists the missing providers per subscription and registers nothing; --apply
#      registers only those (--wait) and reports the state read back; a refused or unfinished registration exits 1;
#  10. dns: an existing zone is only read, its NS record set printed for the delegation; a missing zone (and
#      group) is planned, and created only with --apply (--if-none-match); each allowed environment's
#      provisioning identity's role on the zone (ok, or warn with the grant command; never granted); a zone ID
#      that isn't the zone's and a read error block. The fake answers as az does: tsv one value per line, a
#      missing zone or group an error on stderr with exit code 3 and (ResourceNotFound) or (ResourceGroupNotFound);
#  11. plan and status (ADR-0072): plan reads nothing (no az, no curl, no Azure DevOps) and fills in the instance's
#      environments; status only reads: each deployment once (its state, outputs and federation), the providers, the
#      zones and the provisioning identities' roles, `platform ado bootstrap plan` per phase (only those whose
#      bootstraps exist), /readyz of the portal; then `platform instance status` reports the current phase and step and
#      the next one (text or JSON). Not logged in, no token, an invalid instance.yaml: reported, never a failure. The
#      setup steps S02 to S05 follow instance.yaml setup (ADR-0073): open without it, a skipped one shown as skipped.
#  13. the hosted demo (ADR-0079): demo-registration (validate by default, its input the example, refused while the
#      demo is off), demo-secret (the preview reads the secret's expiry and writes nothing; --apply runs `platform
#      provisioning easyauth-secret` with the registration's client ID, the kvset job and public vault of the demo's
#      environment, the tokens only in its environment, then restarts the demo's revision; with demo.environment
#      nonprod: nonprod's registration, platform deployment and Container App), and sync's demo.clientId.
#  12. upgrade (docs/runbooks/upgrade-instance-core.md, steps 1 to 3): a clone of the instance's platform-config from a
#      fake Azure DevOps remote (a local bare repository, by insteadOf), the release of this core's version, and the
#      fake `platform ado pull-request`. The plan changes nothing (core and the connections planned, the branch's files
#      shown); --apply runs core, commits one commit "Core <version>" (coreVersion alone, its comment and quotes kept, and
#      what platform generate renders) on a new branch, pushes it with the token only in that git command's
#      environment (plain git for an ssh remote), applies the connections with the branch's instance.yaml, then opens
#      the pull request; the clone stays on main. Every failing check stops before anything changes. A second run after a
#      failure in step 3 or 4 continues: the tag is nothing to push, the branch with exactly that commit is reused.
#  14. GitHub (ADR-0081), with config/examples/instance.github.example.yaml: github runs `platform github bootstrap`
#      (recorded by the fake platform) per phase, all of them in order (organization, teams, core, config,
#      environments), plan or apply, exit 1 of a phase is the result and exit 2 stops; the person's token from
#      GITHUB_TOKEN, else `gh auth token` (a fake gh), only in the CLI's environment; no token, the wrong provider (ado
#      on GitHub, github on Azure DevOps) and a bad phase refused. status on GitHub reads the five phases with
#      `platform github bootstrap plan` (nothing applied, no Azure DevOps) and reports a GitHub instance's plan, the
#      environments phase with each bootstrapped environment's outputs (--identities), as github environments and all
#      pass them; the bootstrap of a GitHub instance reads the organisation's and platform-config's IDs (platform github
#      bootstrap plan --phase config) into --github, so SAF_INSTANCE_JSON has the federation of core's platform
#      workflow, runs without it (a note) before platform-config exists or without a token, and makes no GitHub call
#      on Azure DevOps. core on GitHub: the release's checks as in 8, the plan
#      of phase core, --apply applies phase core before pushing main and the tag to <prefix>-core (a local bare
#      repository by insteadOf) and never after, with the token as basic x-access-token in one header for
#      https://github.com/ only; a tag at another commit exits 2.
#  15. the GitHub Apps' keys (ADR-0081 section 6): github-apps reads the App keys' vault from the host's bootstrap; the
#      plan changes nothing; --apply gives the person Key Vault Crypto Officer at the host's subscription (never the
#      vault, which is under the identities lock), waits until the key list works (a fake sleep), runs `platform github
#      apps create` with the vault token only in its environment, writes both Apps' IDs into instance.yaml (the real
#      `platform instance sync --github-apps`) and removes the role, also when apps create fails; a role the person
#      holds already is never removed; no vault output, or an Azure DevOps instance, refused; a locked GitHub instance's
#      bootstrap says to re-run with --remove-lock, not --pass 2.
# Needs the platform CLI built (cd tools/platform-cli && npm ci && npm run build), and git.
# Usage: bash infra/tests/check-instance-sh.sh (exit 0 = every check passed).

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$repo/infra/platform/instance/instance.sh"
cli="$repo/tools/platform-cli/dist/src/cli.js"
state="$repo/tools/platform-cli/test/fixtures/instance"
examples="$repo/infra/platform/instance/examples"
params="$repo/infra/platform/instance"
tmp="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$tmp"' EXIT
[ -z "${KEEP:-}" ] || printf 'workspace: %s\n' "$tmp"
failures=0
PROD=00000000-0000-0000-0000-00000000b001
NONPROD=00000000-0000-0000-0000-00000000a001
IDENTITY_TEAM=/subscriptions/$PROD/resourceGroups/rg-contoso-identity/providers/Microsoft.Insights/actionGroups/ag-contoso-identity-team

if [ ! -f "$cli" ]; then
  printf 'FAIL  the platform CLI is not built (cd tools/platform-cli && npm ci && npm run build)\n'
  exit 1
fi

check() { # check <description> <command...>
  local what="$1"
  shift
  if "$@"; then
    printf 'ok    %s\n' "$what"
  else
    printf 'FAIL  %s\n' "$what"
    failures=$((failures + 1))
  fi
}

# --- the fakes ------------------------------------------------------------------------------------
fake="$tmp/fake"
bin_az="$tmp/bin-az"
bin_platform="$tmp/bin-platform"
mkdir -p "$bin_az" "$bin_platform" "$tmp/cwd"
cat > "$bin_az/az" << 'EOF'
#!/usr/bin/env bash
# The fake az: logs the call, answers from $SAF_FAKE.
set -euo pipefail
d="$SAF_FAKE"
printf '%s\n' "$*" >> "$d/az.log"
args=("$@")
opt() { # the value of option $1
  local i
  for ((i = 0; i < ${#args[@]} - 1; i++)); do
    if [ "${args[i]}" = "$1" ]; then
      printf '%s' "${args[i + 1]}"
      return 0
    fi
  done
  return 1
}
flag() { case " ${args[*]} " in *" $1 "*) return 0 ;; esac; return 1; } # flag <flag>: the call has it
unexpected() {
  echo "unexpected az call: ${args[*]}" >> "$d/unexpected.log"
  exit 1
}
# is_registered <subscription> <namespace>: not in SAF_FAKE_UNREGISTERED (<namespace> for every subscription,
# <subscription>:<namespace> for one), or registered since ($d/registered).
is_registered() {
  if grep -qxF "$1 $2" "$d/registered" 2> /dev/null; then return 0; fi
  case " ${SAF_FAKE_UNREGISTERED:-} " in *" $2 "* | *" $1:$2 "*) return 1 ;; esac
  return 0
}
if [ "$1" = rest ]; then
  case "$(opt --url)" in
    */Microsoft.DBforPostgreSQL/locations/*/capabilities*)
      # As Azure answered on the test instance (ONB-1): a restricted subscription gets a reason and no version;
      # --output tsv prints null as None.
      if [[ " ${SAF_FAKE_DB_RESTRICTED:-} " == *" postgres "* ]]; then
        printf 'Provisioning is restricted in this region. Please choose a different region. For exceptions to this rule please open a support request with Issue type of '"'"'Service and subscription limits'"'"'.\t0\n'
      else
        printf 'None\t8\n'
      fi
      ;;
    */Microsoft.Sql/locations/*/capabilities*)
      if [[ " ${SAF_FAKE_DB_RESTRICTED:-} " == *" azureSql "* ]]; then printf 'Disabled\tNone\n'; else printf 'Available\tNone\n'; fi
      ;;
    *)
      # As az prints --output tsv: a flat list (`| [0].[a, b]`) one value per line, a list of rows
      # (`[?…].[a, b]`) one tab-separated line per row. A preflight that reads a flat list gets no limit.
      case "$(opt --query)" in
        *'| [0].['*) printf '%s\n50\n' "${SAF_FAKE_CAES:-3}" ;;
        *) printf '%s\t50\n' "${SAF_FAKE_CAES:-3}" ;;
      esac
      ;;
  esac
  exit 0
fi
case "$1 ${2:-}" in
  "deployment sub" | "deployment group")
    name="$(opt --name)"
    case "$3" in
      show)
        f="$d/deployments/$name.json"
        if [ ! -f "$f" ]; then
          echo "ERROR: (DeploymentNotFound) Deployment '$name' could not be found." >&2
          exit 3
        fi
        q="$(opt --query)"
        if [ "$q" = name ]; then
          # instance.sh bootstrap and audit-alert: does the record exist, in any state.
          echo "$name"
        elif [ "$q" = "properties.provisioningState=='Succeeded' && properties.outputs" ]; then
          # JMESPath's && gives the left side when it is false: a deployment that hasn't succeeded prints false.
          if [ -f "$d/deployments/$name.failed" ]; then echo false; else cat "$f"; fi
        elif [ "$q" = "{state: properties.provisioningState, outputs: properties.outputs, federation: properties.parameters.federation.value}" ]; then
          # instance.sh status: one read of the state, the outputs and a bootstrap's parameter federation.
          node -e 'const fs = require("fs"), [f, failed, fed] = process.argv.slice(1);
const bad = fs.existsSync(failed);
console.log(JSON.stringify({ state: bad ? "Failed" : "Succeeded", outputs: bad ? null : JSON.parse(fs.readFileSync(f, "utf8")), federation: fs.existsSync(fed) ? JSON.parse(fs.readFileSync(fed, "utf8")) : null }, null, 2));' \
            "$f" "$d/deployments/$name.failed" "$d/deployments/$name.federation.json"
        else
          key="${q#properties.outputs.}"
          node -e 'const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(o[process.argv[2]].value)' "$f" "${key%.value}"
        fi
        ;;
      delete)
        # instance.sh audit-alert: the record from before ADR-0084; the resources of a deployment stay.
        rm -f "$d/deployments/$name.json"
        ;;
      what-if | create | validate)
        printf '%s' "${SAF_INSTANCE_JSON:-}" > "$d/inputs-$name-$3.json"
        rc="${SAF_FAKE_DEPLOY_RC:-0}"
        if [ "$3" = what-if ]; then echo "Resource changes: 0 to create."; elif [ "$rc" = 0 ]; then echo Succeeded; fi
        exit "$rc"
        ;;
      *) echo "unexpected az call: $*" >> "$d/unexpected.log"; exit 1 ;;
    esac
    ;;
  "lock show")
    if [ -f "$d/lock" ]; then exit 0; fi
    echo "ERROR: lock not found" >&2
    exit 3
    ;;
  "lock delete") rm -f "$d/lock" ;;
  "lock create") touch "$d/lock" ;;
  "account get-access-token")
    if [ -n "${SAF_FAKE_NOT_LOGGED_IN:-}" ]; then echo "ERROR: Please run 'az login' to setup account." >&2; exit 1; fi
    # Key Vault's (instance.sh github-apps), else Azure DevOps'.
    if [ "$(opt --resource || true)" = https://vault.azure.net ]; then echo fake-vault-token; else echo fake-ado-token; fi
    ;;
  "keyvault key")
    # instance.sh github-apps: the person's key list of the App keys' vault, refused SAF_FAKE_KV_DENIED times first.
    [ "${3:-}" = list ] && [ "$(opt --vault-name)" = kvcontosoghaauvvxs ] || unexpected
    n="$(cat "$d/kv-list-tries" 2> /dev/null || echo 0)"
    echo $((n + 1)) > "$d/kv-list-tries"
    if [ "$n" -lt "${SAF_FAKE_KV_DENIED:-0}" ]; then
      echo "ERROR: (Forbidden) Caller is not authorized to perform action on resource. Action: 'Microsoft.KeyVault/vaults/keys/read'" >&2
      exit 1
    fi
    ;;
  "account show")
    if [ -n "${SAF_FAKE_NOT_LOGGED_IN:-}" ]; then echo "ERROR: Please run 'az login' to setup account." >&2; exit 1; fi
    if sub="$(opt --subscription)"; then
      case " ${SAF_FAKE_UNREACHABLE:-} " in *" $sub "*) echo "ERROR: subscription $sub not found" >&2; exit 1 ;; esac
      echo "$sub"
    else
      echo "${SAF_FAKE_TENANT:-00000000-0000-0000-0000-000000000001}"
    fi
    ;;
  "ad signed-in-user") echo 00000000-0000-0000-0000-0000000000aa ;;
  "role assignment")
    # instance.sh github-apps: the person's Key Vault Crypto Officer at the host's subscription. $d/kv-officer-existing:
    # one the person holds already (its ID); create and delete are recorded in $d/kv-officer.log.
    case "${3:-}" in
      create)
        [ "$(opt --role)" = "Key Vault Crypto Officer" ] && [ "$(opt --assignee-principal-type)" = User ] && [ "$(opt --query)" = id ] || unexpected
        printf 'create %s %s\n' "$(opt --assignee-object-id)" "$(opt --scope)" >> "$d/kv-officer.log"
        echo "$(opt --scope)/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-0000000000f1"
        exit 0
        ;;
      delete)
        printf 'delete %s\n' "$(opt --ids)" >> "$d/kv-officer.log"
        exit 0
        ;;
      list) ;;
      *) unexpected ;;
    esac
    if [ "$(opt --role || true)" = "Key Vault Crypto Officer" ]; then
      [ "$(opt --query)" = "[].id" ] && [ "$(opt --output)" = tsv ] || unexpected
      if [ -f "$d/kv-officer-existing" ]; then cat "$d/kv-officer-existing"; fi
      exit 0
    fi
    if pid="$(opt --assignee-object-id)"; then
      # A provisioning identity's assignments ($d/assignments: principal, role, scope) as the subscription's list
      # returns them: at, above or below the subscription only.
      [ "$(opt --query)" = "[].[roleDefinitionName, scope]" ] && [ "$(opt --output)" = tsv ] && flag --all && flag --include-inherited || unexpected
      sub="$(opt --subscription)"
      [ ! -f "$d/assignments" ] || awk -F'\t' -v p="$pid" -v s="/subscriptions/${sub,,}" '$1 == p {
        l = tolower($3); if (l == "/" || index(l, "/providers/microsoft.management/") == 1 || l == s || index(l, s "/") == 1) print $2 "\t" $3 }' "$d/assignments"
    else
      printf '%s\n' "${SAF_FAKE_ROLES:-Owner}"
    fi
    ;;
  "provider list")
    [ "$(opt --query)" = "[?registrationState=='Registered'].namespace" ] && [ "$(opt --output)" = tsv ] || unexpected
    sub="$(opt --subscription)"
    # A flat list in tsv: one namespace per line, the subscription's others too.
    for p in Microsoft.App Microsoft.ContainerRegistry Microsoft.KeyVault Microsoft.OperationalInsights Microsoft.Insights \
      Microsoft.AlertsManagement Microsoft.DBforPostgreSQL Microsoft.Sql Microsoft.Storage Microsoft.Network Microsoft.Cdn \
      Microsoft.ManagedIdentity Microsoft.Consumption Microsoft.CostManagement Microsoft.DataProtection Microsoft.Resources; do
      if is_registered "$sub" "$p"; then echo "$p"; fi
    done
    ;;
  "provider register")
    sub="$(opt --subscription)"
    p="$(opt --namespace)"
    flag --wait || unexpected
    if [ "$p" = "${SAF_FAKE_REGISTER_FAIL:-}" ]; then
      echo "ERROR: (AuthorizationFailed) The client '00000000-0000-0000-0000-0000000000aa' with object id '00000000-0000-0000-0000-0000000000aa' does not have authorization to perform action '$p/register/action' over scope '/subscriptions/$sub' or the scope is invalid. If access was recently granted, please refresh your credentials." >&2
      exit 1
    fi
    # With --wait az prints nothing; SAF_FAKE_REGISTERING stays Registering.
    [ "$p" = "${SAF_FAKE_REGISTERING:-}" ] || echo "$sub $p" >> "$d/registered"
    ;;
  "provider show")
    [ "$(opt --query)" = registrationState ] && [ "$(opt --output)" = tsv ] || unexpected
    sub="$(opt --subscription)"
    p="$(opt --namespace)"
    if is_registered "$sub" "$p"; then echo Registered; elif [ "$p" = "${SAF_FAKE_REGISTERING:-}" ]; then echo Registering; else echo NotRegistered; fi
    ;;
  "group list")
    # instance.sh bootstrap of the portal host: the Entra records groups that exist ($d/groups/<subscription>: one
    # group name per line), by the prefix the query names.
    sub="$(opt --subscription)"
    p="$(sed -nE "s/^\[\?starts_with\(name, '([^']+)'\)\]\.name\$/\1/p" <<< "$(opt --query)")"
    [ -n "$p" ] && [ "$(opt --output)" = tsv ] || unexpected
    if [ -f "$d/groups/${sub,,}" ]; then grep -F -- "$p" "$d/groups/${sub,,}" || true; fi
    ;;
  "group create")
    sub="$(opt --subscription)"
    rg="$(opt --name)"
    opt --location > /dev/null || unexpected
    mkdir -p "$d/dns/${sub,,}/${rg,,}"
    ;;
  "network dns")
    # Azure DNS: $d/dns/<subscription>/<group>/<zone> holds a zone's name servers (names compare without case).
    sub="$(opt --subscription)"
    rg="$(opt --resource-group)"
    zone="$(opt --name)"
    case "${3:-} ${4:-}" in "zone show" | "zone create") ;; *) unexpected ;; esac
    if [ -n "${SAF_FAKE_DNS_ERROR:-}" ]; then
      echo "ERROR: (AuthorizationFailed) The client '00000000-0000-0000-0000-0000000000aa' does not have authorization to perform action 'Microsoft.Network/dnszones/read' over scope '/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Network/dnszones/$zone' or the scope is invalid." >&2
      exit 1
    fi
    if [ ! -d "$d/dns/${sub,,}/${rg,,}" ]; then
      printf "ERROR: (ResourceGroupNotFound) Resource group '%s' could not be found.\nCode: ResourceGroupNotFound\nMessage: Resource group '%s' could not be found.\n" "$rg" "$rg" >&2
      exit 3
    fi
    f="$d/dns/${sub,,}/${rg,,}/${zone,,}"
    if [ "$4" = show ]; then
      if [ ! -f "$f" ]; then
        m="The Resource 'Microsoft.Network/dnszones/$zone' under resource group '$rg' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix"
        printf 'ERROR: (ResourceNotFound) %s\nCode: ResourceNotFound\nMessage: %s\n' "$m" "$m" >&2
        exit 3
      fi
      [ "$(opt --query)" = nameServers ] && [ "$(opt --output)" = tsv ] || unexpected
      cat "$f"
    else
      if [ -f "$f" ] && flag --if-none-match; then
        echo "ERROR: (PreconditionFailed) The Zone $zone exists already and hence cannot be created again." >&2
        exit 1
      fi
      printf 'ns1-03.azure-dns.example.\nns2-03.azure-dns.example.\nns3-03.azure-dns.example.\nns4-03.azure-dns.example.\n' > "$f"
    fi
    ;;
  "policy assignment") printf 'Allowed locations\tDefault\t/providers/Microsoft.Management/managementGroups/root\n' ;;
  "resource show")
    case "$(opt --ids || true)" in
      */secrets/*)
        # The hosted demo's Easy Auth secret: $d/demo-secret-exp holds its expiry (epoch seconds), else it is absent.
        [ "$(opt --query)" = properties.attributes.exp ] || unexpected
        if [ -f "$d/demo-secret-exp" ]; then cat "$d/demo-secret-exp"; else echo "ERROR: (ResourceNotFound) The Resource was not found." >&2; exit 3; fi
        ;;
      *) echo northeurope ;;
    esac
    ;;
  "containerapp show")
    [ "$(opt --query)" = properties.latestRevisionName ] || unexpected
    if [ -f "$d/demo-app" ]; then echo "$(opt --name)--r1"; else echo "ERROR: (ResourceNotFound) The Resource 'Microsoft.App/containerApps/$(opt --name)' was not found." >&2; exit 3; fi
    ;;
  "containerapp revision")
    [ "${3:-}" = restart ] || unexpected
    ;;
  *) echo "unexpected az call: $*" >> "$d/unexpected.log"; exit 1 ;;
esac
EOF
cat > "$bin_az/dig" << 'EOF'
#!/usr/bin/env bash
# The fake dig: dig +short CAA <name>; contoso.com has a CAA set without digicert.com.
printf 'dig %s\n' "$*" >> "$SAF_FAKE/az.log"
if [ "${3:-}" = contoso.com ]; then echo '0 issue "ca.example"'; fi
EOF
cat > "$bin_platform/platform" << 'EOF'
#!/usr/bin/env bash
# The fake platform: the built CLI, except `ado bootstrap` (recorded; connections writes the fixture's output) and
# `ado pull-request` (the fake Azure DevOps API of instance.sh upgrade); SAF_FAKE_PLATFORM_VERSION: its --version.
set -euo pipefail
printf '%s token=%s\n' "$*" "${AZURE_DEVOPS_TOKEN:+set}" >> "$SAF_FAKE/platform.log"
if [ "${1:-}" = --version ] && [ -n "${SAF_FAKE_PLATFORM_VERSION:-}" ]; then
  echo "$SAF_FAKE_PLATFORM_VERSION"
  exit 0
fi
if [ "${1:-} ${2:-}" = "ado pull-request" ]; then
  # The pull request: the branch must be in the fake platform-config at --commit; an active pull request of it
  # ($SAF_FAKE/prs/<branch>) is reused, else one is created. SAF_FAKE_PR_RC: the call fails with that exit code.
  args=("$@")
  source=""
  commit=""
  output=""
  for ((i = 2; i < ${#args[@]} - 1; i++)); do
    case "${args[i]}" in
      --source) source="${args[i + 1]}" ;;
      --commit) commit="${args[i + 1]}" ;;
      --output) output="${args[i + 1]}" ;;
      --description-file) cp "${args[i + 1]}" "$SAF_FAKE/pr-description.md" ;;
    esac
  done
  printf 'ado pull-request %s\n' "$source" >> "$SAF_FAKE/git.log"
  if [ -n "${SAF_FAKE_PR_RC:-}" ]; then
    echo "platform ado pull-request: POST pullrequests failed (fake)" >&2
    exit "$SAF_FAKE_PR_RC"
  fi
  at="$("$SAF_REAL_GIT" --git-dir "$SAF_FAKE/ado/platform-config" rev-parse --verify --quiet "refs/heads/$source" || true)"
  if [ "$at" != "$commit" ]; then
    echo "platform ado pull-request: platform-config's branch $source is at ${at:-nothing}, not at $commit" >&2
    exit 1
  fi
  mkdir -p "$SAF_FAKE/prs"
  f="$SAF_FAKE/prs/${source//\//_}"
  created=false
  if [ ! -f "$f" ]; then
    echo 500 > "$f"
    created=true
  fi
  url="https://dev.azure.com/contoso/Platform/_git/platform-config/pullrequest/$(cat "$f")"
  echo "platform ado pull-request: Platform/platform-config refs/heads/$source -> refs/heads/main (https://dev.azure.com/contoso) (fake)"
  echo "$url"
  printf '{"pullRequestId": %s, "url": "%s", "created": %s, "buildValidation": "requeued"}\n' "$(cat "$f")" "$url" "$created" > "$output"
  exit 0
fi
if [ "${1:-} ${2:-}" = "provisioning easyauth-secret" ]; then
  # instance.sh demo-secret (ADR-0079): recorded with whether the tokens came through the environment; the output
  # as the command writes it.
  printf '%s arm=%s graph=%s\n' "$*" "${SAF_ARM_TOKEN:+set}" "${SAF_GRAPH_TOKEN:+set}" >> "$SAF_FAKE/easyauth.log"
  args=("$@")
  for ((i = 2; i < ${#args[@]} - 1; i++)); do
    if [ "${args[i]}" = --output ]; then
      echo '{"secretName": "easyauth-portal", "vault": "kvcontosoprodpabcde", "execution": "caj-contoso-kvset-ext-x1", "keyId": "00000000-0000-0000-0000-0000000000c1", "endDateTime": "2027-05-27T00:00:00Z", "mode": "new", "written": true}' > "${args[i + 1]}"
    fi
  done
  exit 0
fi
if [ "${1:-} ${2:-} ${3:-}" = "github apps create" ]; then
  # instance.sh github-apps (ADR-0081): recorded (in az.log too, for the order) with whether the vault token came in the
  # environment (never the token); --output gets both Apps (new IDs). SAF_FAKE_APPS_RC: 1 writes the output and exits 1
  # (not every App installed), 2 writes nothing and exits 2.
  printf 'platform github apps create %s vault_token=%s\n' "${*:4}" "${AZURE_KEYVAULT_TOKEN:+set}" >> "$SAF_FAKE/az.log"
  args=("$@")
  output=""
  for ((i = 3; i < ${#args[@]} - 1; i++)); do
    if [ "${args[i]}" = --output ]; then output="${args[i + 1]}"; fi
  done
  echo "Open http://127.0.0.1:43210/ in a browser signed in to github.com as an owner of contoso. (fake)" >&2
  rc="${SAF_FAKE_APPS_RC:-0}"
  if [ "$rc" != 2 ] && [ -n "$output" ]; then
    echo '{"organization":"contoso","apps":[{"role":"automation","id":3000001,"clientId":"Iv23liCCCCCCCCCCCCCC","slug":"contoso-contoso-automation","created":true,"installation":{"id":11,"repositorySelection":"selected","repositories":["contoso-platform-config"]}},{"role":"portal","id":3000002,"clientId":"Iv23liDDDDDDDDDDDDDD","slug":"contoso-contoso-portal","created":true,"installation":null}]}' > "$output"
  fi
  exit "$rc"
fi
if [ "${1:-} ${2:-}" = "instance sync" ] && [[ " $* " == *" --github-apps "* ]]; then
  printf 'platform instance sync --github-apps\n' >> "$SAF_FAKE/az.log"
fi
if [ "${1:-} ${2:-}" = "github bootstrap" ]; then
  # instance.sh github and core on GitHub (ADR-0081): recorded with where the token came from (never the token);
  # phase core: apply creates <prefix>-core (an empty bare repository in $SAF_FAKE/github), --output says whether it
  # exists; phase config: --output has the organisation's and platform-config's IDs (the bootstrap's federation),
  # platform-config null with SAF_FAKE_GH_NO_CONFIG. SAF_FAKE_GH_RC_<PHASE>: that phase's exit code.
  args=("$@")
  phase=""
  output=""
  for ((i = 0; i < ${#args[@]} - 1; i++)); do
    case "${args[i]}" in
      --phase) phase="${args[i + 1]}" ;;
      --output) output="${args[i + 1]}" ;;
    esac
  done
  case "${GITHUB_TOKEN:-}" in
    *fake-gh-env*) from=env ;;
    *fake-gh-cli*) from=cli ;;
    "") from=none ;;
    *) from=other ;;
  esac
  echo "platform github bootstrap $3 --phase $phase (fake)"
  printf 'github bootstrap %s --phase %s %s token=%s\n' "$3" "$phase" "${args[*]:3}" "$from" >> "$SAF_FAKE/github.log"
  printf 'platform github bootstrap %s --phase %s\n' "$3" "$phase" >> "$SAF_FAKE/git.log"
  core="$SAF_FAKE/github/contoso/contoso-core.git"
  if [ "$phase" = core ] && [ "$3" = apply ] && [ ! -d "$core" ]; then mkdir -p "$SAF_FAKE/github/contoso" && "$SAF_REAL_GIT" init --quiet --bare "$core"; fi
  if [ -n "$output" ] && [ "$phase" = core ] && [ -d "$core" ]; then
    echo '{"organization":"https://github.com/contoso","core":{"repository":{"id":101,"name":"contoso-core","defaultBranch":"main","visibility":"private"},"cloneUrl":"https://github.com/contoso/contoso-core.git"}}' > "$output"
  elif [ -n "$output" ] && [ "$phase" = core ]; then
    echo '{"organization":"https://github.com/contoso","core":{"repository":null,"cloneUrl":"https://github.com/contoso/contoso-core.git"}}' > "$output"
  elif [ -n "$output" ] && [ "$phase" = config ] && [ -n "${SAF_FAKE_GH_NO_CONFIG:-}" ]; then
    echo '{"organization":"https://github.com/contoso","organizationId":100000001,"config":{"repository":null}}' > "$output"
  elif [ -n "$output" ] && [ "$phase" = config ]; then
    echo '{"organization":"https://github.com/contoso","organizationId":100000001,"config":{"repository":{"id":200000002,"name":"contoso-platform-config","defaultBranch":"main","visibility":"private"}}}' > "$output"
  elif [ -n "$output" ]; then
    echo '{"organization":"https://github.com/contoso"}' > "$output"
  fi
  rcvar="SAF_FAKE_GH_RC_${phase^^}"
  exit "${!rcvar:-0}"
fi
if [ "${1:-} ${2:-}" = "ado bootstrap" ]; then
  args=("$@")
  phase=""
  output=""
  inst=""
  for ((i = 0; i < ${#args[@]} - 1; i++)); do
    case "${args[i]}" in
      --phase) phase="${args[i + 1]}" ;;
      --output) output="${args[i + 1]}" ;;
      --instance) inst="${args[i + 1]}" ;;
    esac
  done
  echo "platform ado bootstrap $3 --phase $phase (fake)"
  printf 'platform ado bootstrap %s --phase %s\n' "$3" "$phase" >> "$SAF_FAKE/git.log"
  # The coreVersion the connections were planned or applied with (instance.sh upgrade: the branch's).
  if [ "$phase" = connections ]; then printf '%s %s\n' "$3" "$(grep '^coreVersion:' "$inst")" >> "$SAF_FAKE/connections-core.log"; fi
  rc=0
  if [ "$phase" = core ]; then
    # apply creates the repository (an empty bare one); --output says whether it exists.
    if [ "$3" = apply ] && [ ! -d "$SAF_FAKE/ado/core" ]; then "$SAF_REAL_GIT" init --quiet --bare "$SAF_FAKE/ado/core"; fi
    if [ -n "$output" ] && [ -d "$SAF_FAKE/ado/core" ]; then
      echo '{"core":{"repository":{"id":"00000000-0000-0000-0000-0000000000b2","name":"core"},"tags":[]}}' > "$output"
    elif [ -n "$output" ]; then
      echo '{"core":{"repository":null,"tags":[]}}' > "$output"
    fi
    rc="${SAF_FAKE_CORE_RC:-0}"
  fi
  if [ "$phase" = connections ]; then
    n="$(cat "$SAF_FAKE/connections-runs" 2> /dev/null || echo 0)"
    echo $((n + 1)) > "$SAF_FAKE/connections-runs"
    # A new instance: the first connections run is blocked on the pull request policy (exit 1).
    if [ "$n" = 0 ]; then rc="${SAF_FAKE_FIRST_CONNECTIONS_RC:-1}"; fi
    if [ -n "$output" ]; then cp "$SAF_FAKE/connections.json" "$output"; fi
    echo "Federation for infra/platform/bootstrap.bicep pass 2 (read back from Azure DevOps):"
  fi
  # The rows of a plan and its --output, when a case gives them (instance.sh status).
  if [ -f "$SAF_FAKE/ado-rows/$phase" ]; then cat "$SAF_FAKE/ado-rows/$phase"; fi
  if [ -n "$output" ] && [ -f "$SAF_FAKE/ado-out/$phase.json" ]; then cp "$SAF_FAKE/ado-out/$phase.json" "$output"; fi
  exit "$rc"
fi
exec node "$SAF_CLI" "$@"
EOF
cat > "$bin_az/curl" << 'EOF'
#!/usr/bin/env bash
# The fake curl: the GitHub Release downloads, from $SAF_FAKE/download/<version>/<file>; logs every call.
set -euo pipefail
printf 'curl %s\n' "$*" >> "$SAF_FAKE/curl.log"
args=("$@")
out=""
url=""
flags=""
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --output)
      out="${args[i + 1]}"
      i=$((i + 1))
      ;;
    --write-out)
      flags="$flags--write-out"
      i=$((i + 1))
      ;;
    --fail | --location) flags="$flags${args[i]}" ;;
    --proto)
      if [ "${args[i + 1]}" = "=https" ]; then flags="$flags--proto"; fi
      i=$((i + 1))
      ;;
    --proto-redir | --max-time) i=$((i + 1)) ;;
    -*) ;;
    *) url="${args[i]}" ;;
  esac
done
# instance.sh status: /readyz of the portal, https only; $SAF_FAKE/readyz holds the HTTP status (none: unreachable).
if [[ $url == */readyz ]]; then
  if [ "$flags" != "--proto--write-out" ]; then
    echo "fake curl: /readyz without --proto =https and --write-out" >&2
    exit 99
  fi
  if [ ! -f "$SAF_FAKE/readyz" ]; then
    echo "curl: (6) Could not resolve host: ${url#https://}" >&2
    exit 6
  fi
  printf '%s' "$(cat "$SAF_FAKE/readyz")"
  exit 0
fi
if [ "$flags" != "--fail--location--proto" ]; then
  echo "fake curl: called without --fail --location --proto =https" >&2
  exit 99
fi
prefix=https://github.com/contoso/simple-apps-foundry-releases/releases/download/
file="$SAF_FAKE/download/${url#"$prefix"}"
if [[ $url != "$prefix"* ]] || [ ! -f "$file" ]; then
  echo "curl: (22) The requested URL returned error: 404" >&2
  exit 22
fi
cp "$file" "$out"
EOF
cat > "$bin_az/gh" << 'EOF'
#!/usr/bin/env bash
# The fake GitHub CLI: `gh auth token --hostname <host>` answers a token while SAF_FAKE_GH_LOGGED_IN is set.
printf 'gh %s\n' "$*" >> "$SAF_FAKE/gh.log"
if [ "$*" = "auth token --hostname github.com" ] && [ -n "${SAF_FAKE_GH_LOGGED_IN:-}" ]; then
  echo gho_fake-gh-cli-token
  exit 0
fi
echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2
exit 1
EOF
cat > "$bin_az/git" << 'EOF'
#!/usr/bin/env bash
# The git wrapper: logs the arguments and whether the Azure DevOps token came in the environment (env) or the GitHub
# token as the password of x-access-token in a basic header (basic-x-access-token), never the token; then runs git.
token=no
case "${GIT_CONFIG_VALUE_0:-}" in
  *fake-ado-token* | *preset*) token=env ;;
  "AUTHORIZATION: basic "*)
    case "$(printf '%s' "${GIT_CONFIG_VALUE_0#AUTHORIZATION: basic }" | base64 -d 2> /dev/null)" in
      x-access-token:gho_fake-gh-*) token=basic-x-access-token ;;
      *) token=basic-other ;;
    esac
    ;;
esac
printf 'git %s header=%s key=%s\n' "$*" "$token" "${GIT_CONFIG_KEY_0:-}" >> "$SAF_FAKE/git.log"
exec "$SAF_REAL_GIT" "$@"
EOF
cat > "$bin_az/sleep" << 'EOF'
#!/usr/bin/env bash
# The fake sleep: instance.sh github-apps waits for a role to reach Key Vault; recorded, no wait.
printf 'sleep %s\n' "$*" >> "$SAF_FAKE/sleep.log"
EOF
chmod +x "$bin_az/az" "$bin_az/dig" "$bin_az/curl" "$bin_az/git" "$bin_az/gh" "$bin_az/sleep" "$bin_platform/platform"
base_path="$(dirname "$(command -v node)"):/usr/bin:/bin"
real_git="$(command -v git)"
# A git config of the tests' own: the releases repository and the platform project's core are local bare repositories.
gitconfig="$tmp/gitconfig"
cat > "$gitconfig" << EOF
[init]
	defaultBranch = main
[advice]
	detachedHead = false
[url "$fake/github/"]
	insteadOf = https://github.com/
[url "$fake/ado/"]
	insteadOf = https://dev.azure.com/contoso/Platform/_git/
	insteadOf = git@ssh.dev.azure.com:v3/contoso/Platform/
[user]
	name = Operator
	email = operator@example.com
EOF
# fgit: git for the fixtures, with that config and a fixed author.
fgit() {
  GIT_CONFIG_GLOBAL="$gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.com \
    GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.com "$real_git" "$@"
}

# reset [deployment...]: an empty fake Azure with these deployments (bootstrap-contoso-prod, ...).
reset() {
  # The unexpected calls of every case, for the last check.
  if [ -f "$fake/unexpected.log" ]; then cat "$fake/unexpected.log" >> "$tmp/unexpected.all"; fi
  rm -rf "$fake"
  mkdir -p "$fake/deployments"
  cp "$state/connections.json" "$fake/connections.json"
  local d
  for d in "$@"; do
    case "$d" in
      bootstrap-contoso-prod | bootstrap-contoso-apps-nonprod | bootstrap-contoso-apps-prod) cp "$state/bootstrap-prod.outputs.json" "$fake/deployments/$d.json" ;;
      bootstrap-contoso-nonprod) cp "$state/bootstrap-nonprod.outputs.json" "$fake/deployments/$d.json" ;;
      bootstrap-contoso-platform-prod | bootstrap-contoso-platform | bootstrap-portal-platform-prod) cp "$state/bootstrap-platform.outputs.json" "$fake/deployments/$d.json" ;;
      portal-contoso-prod) cp "$state/portal-prod.outputs.json" "$fake/deployments/$d.json" ;;
      entra-portal-prod) cp "$state/entra-portal-prod.outputs.json" "$fake/deployments/$d.json" ;;
      entra-portal-prod--demo | entra-portal-nonprod--demo) cp "$state/entra-portal-prod--demo.outputs.json" "$fake/deployments/$d.json" ;;
      platform-contoso-prod | platform-contoso-nonprod) cp "$state/platform-prod.outputs.json" "$fake/deployments/$d.json" ;;
      roles-contoso | entra-permissions | entra-audit-alert | entra-audit-contoso) echo '{}' > "$fake/deployments/$d.json" ;;
      lock) touch "$fake/lock" ;;
    esac
  done
  : > "$fake/az.log"
  : > "$fake/platform.log"
  : > "$fake/git.log"
  : > "$fake/curl.log"
  : > "$fake/easyauth.log"
  : > "$fake/github.log"
  : > "$fake/gh.log"
  cp "$repo/config/examples/instance.example.yaml" "$tmp/cwd/instance.yaml"
}
# demo_on [environment]: the cwd's instance.yaml with the hosted demo turned on (ADR-0079; `demo` is a reserved
# subdomain of the example already); with an environment, demo.environment.
demo_on() {
  printf 'demo:\n  enabled: true\n' >> "$tmp/cwd/instance.yaml"
  if [ -n "${1:-}" ]; then printf '  environment: %s\n' "$1" >> "$tmp/cwd/instance.yaml"; fi
}
ALL=(bootstrap-contoso-prod bootstrap-contoso-nonprod portal-contoso-prod entra-portal-prod platform-contoso-prod)
# in_cwd <PATH> <instance.sh args...>: the script in $tmp/cwd (./instance.yaml) with the fakes.
in_cwd() {
  local path="$1" token=()
  shift
  [ -z "${TEST_ADO_TOKEN:-}" ] || token=("AZURE_DEVOPS_TOKEN=$TEST_ADO_TOKEN")
  [ -z "${TEST_GH_TOKEN:-}" ] || token+=("GITHUB_TOKEN=$TEST_GH_TOKEN")
  (cd "$tmp/cwd" && env -u AZURE_DEVOPS_TOKEN -u GITHUB_TOKEN -u GH_TOKEN -u GIT_CONFIG_COUNT ${token[@]+"${token[@]}"} PATH="$path" SAF_FAKE="$fake" SAF_CLI="$cli" \
    SAF_REAL_GIT="$real_git" GIT_CONFIG_GLOBAL="$gitconfig" GIT_CONFIG_NOSYSTEM=1 bash "$script" "$@")
}
# run <case> <instance.sh args...>: env from the caller (SAF_FAKE_*, PATH_MODE, TEST_ADO_TOKEN: the person's
# AZURE_DEVOPS_TOKEN, TEST_GH_TOKEN: their GITHUB_TOKEN; the caller's own never reaches the script). stdout and stderr in <case>.out, or with
# STDOUT_ONLY=1 stderr in <case>.err (the JSON of status).
run() {
  local c="$1" path="$bin_platform:$bin_az:$base_path"
  shift
  [ "${PATH_MODE:-}" != no-platform ] || path="$bin_az:$base_path"
  set +e
  if [ -n "${STDOUT_ONLY:-}" ]; then
    in_cwd "$path" "$@" > "$tmp/$c.out" 2> "$tmp/$c.err"
  else
    in_cwd "$path" "$@" > "$tmp/$c.out" 2>&1
  fi
  printf '%s' "$?" > "$tmp/$c.rc"
  set -e
}
rc_is() { [ "$(cat "$tmp/$1.rc")" = "$2" ]; }
out_has() { grep -qF -- "$2" "$tmp/$1.out"; }
az_has() { grep -qxF -- "$1" "$fake/az.log"; }
az_lacks() { ! grep -qE -- "$1" "$fake/az.log"; }
json_equal() { # json_equal <file> <file>
  node -e 'const fs = require("fs"), u = require("util"); process.exit(u.isDeepStrictEqual(JSON.parse(fs.readFileSync(process.argv[1], "utf8")), JSON.parse(fs.readFileSync(process.argv[2], "utf8"))) ? 0 : 1)' "$1" "$2"
}
# order <regex>...: the az calls matching each regex come in this order (the first match of each).
order() {
  local prev=0 n re
  for re in "$@"; do
    n="$(grep -nE -- "$re" "$fake/az.log" | head -n 1 | cut -d: -f1)"
    if [ -z "$n" ] || [ "$n" -le "$prev" ]; then return 1; fi
    prev="$n"
  done
}
# The outputs of a deployment only when it succeeded (az.log holds the arguments joined by spaces).
succeeded_q="properties.provisioningState=='Succeeded' && properties.outputs"
show_host="deployment sub show --subscription $PROD --name bootstrap-contoso-prod --query $succeeded_q --output json"

# --- 1. what-if by default, create with --apply ---------------------------------------------------
reset
run roles roles
check "roles: what-if in the host's subscription with core's roles.bicepparam" \
  az_has "deployment sub what-if --subscription $PROD --name roles-contoso --location westeurope --parameters $params/roles.bicepparam"
check "roles: SAF_INSTANCE_JSON is examples/contoso.roles.json" json_equal "$fake/inputs-roles-contoso-what-if.json" "$examples/contoso.roles.json"
check "roles: says which right it needs, exit 0" \
  test "$(out_has roles 'Needs: Owner or User Access Administrator on every environment subscription' && echo y)$(cat "$tmp/roles.rc")" = y0
check "roles: no create without --apply" az_lacks ' create '
reset
run roles-apply --apply roles
check "roles --apply: create, its state only" \
  az_has "deployment sub create --subscription $PROD --name roles-contoso --location westeurope --parameters $params/roles.bicepparam --query properties.provisioningState --output tsv"

reset bootstrap-contoso-prod
run perm entra-permissions
check "entra-permissions: the host's bootstrap read from Azure" az_has "$show_host"
check "entra-permissions: validate (Graph has no what-if) in rg-contoso-entra" \
  az_has "deployment group validate --subscription $PROD --resource-group rg-contoso-entra --name entra-permissions --parameters $params/entra-permissions.bicepparam --query properties.provisioningState --output tsv"
check "entra-permissions: SAF_INSTANCE_JSON is the example" json_equal "$fake/inputs-entra-permissions-validate.json" "$examples/contoso.entra-permissions.json"
check "entra-permissions: needs Privileged Role Administrator" out_has perm "Needs: Privileged Role Administrator or Global Administrator in tenant 00000000-0000-0000-0000-000000000001"
run perm-apply --apply entra-permissions
check "entra-permissions --apply: create" \
  az_has "deployment group create --subscription $PROD --resource-group rg-contoso-entra --name entra-permissions --parameters $params/entra-permissions.bicepparam --query properties.provisioningState --output tsv"
reset bootstrap-contoso-prod
touch "$fake/deployments/bootstrap-contoso-prod.failed"
run perm-failed entra-permissions
check "entra-permissions: a host bootstrap that hasn't succeeded counts as absent, exit 1, nothing deployed" \
  test "$(out_has perm-failed 'deployment bootstrap-contoso-prod has not succeeded' && az_lacks 'validate|what-if|create' && echo y)$(cat "$tmp/perm-failed.rc")" = y1

reset bootstrap-contoso-prod portal-contoso-prod
run reg portal-registration
check "portal-registration: the portal's deployment read from Azure" \
  az_has "deployment sub show --subscription $PROD --name portal-contoso-prod --query $succeeded_q --output json"
check "portal-registration: validate entra-portal-prod in rg-contoso-entra with core's file" \
  az_has "deployment group validate --subscription $PROD --resource-group rg-contoso-entra --name entra-portal-prod --parameters $params/portal-registration.bicepparam --query properties.provisioningState --output tsv"
check "portal-registration: SAF_INSTANCE_JSON is the example" json_equal "$fake/inputs-entra-portal-prod-validate.json" "$examples/contoso-prod.portal-registration.json"
check "portal-registration: says it is the tenant's admin consent" out_has reg "Running it is the tenant's admin consent"
# ADR-0071: the portal's own host name (portal.contoso.com by default) is the redirect URI, so the registration
# needs no portal deployment; without a host name of its own it needs pass 1's Container App address.
reset bootstrap-contoso-prod
run reg-early portal-registration
check "portal-registration before portal pass 1, own host name: noted, validated with the same input" \
  test "$(out_has reg-early 'Note: no portal deployment portal-contoso-prod yet' && echo y)$(cat "$tmp/reg-early.rc")" = y0
check "portal-registration before portal pass 1: SAF_INSTANCE_JSON is the example" \
  json_equal "$fake/inputs-entra-portal-prod-validate.json" "$examples/contoso-prod.portal-registration.json"
reset bootstrap-contoso-prod
sed -i '/^  hostEnvironment: prod/a\  hostName: ""' "$tmp/cwd/instance.yaml"
run reg-none portal-registration
check "portal-registration without a host name of its own or portal pass 1: exit 1, what to run first, nothing deployed" \
  test "$(out_has reg-none 'needs the Container App'"'"'s address: --portal-outputs <file>, the outputs of portal-contoso-prod' && echo y)$(cat "$tmp/reg-none.rc")" = y1
check "portal-registration without portal pass 1: no validate" az_lacks 'validate'

reset bootstrap-contoso-prod platform-contoso-prod
run alert audit-alert --action-group "$IDENTITY_TEAM"
check "audit-alert: what-if next to the host's platform workspace, in the record entra-audit-<prefix> (ADR-0084)" \
  az_has "deployment group what-if --subscription $PROD --resource-group rg-contoso-platform-prod --name entra-audit-contoso --parameters $params/entra-audit-alert.bicepparam"
check "audit-alert: no record from before ADR-0084, so nothing to remove" test "$(az_lacks 'deployment group delete' && echo y)" = y
check "audit-alert: SAF_INSTANCE_JSON is the example" json_equal "$fake/inputs-entra-audit-contoso-what-if.json" "$examples/contoso.entra-audit-alert.json"
other_ws=/subscriptions/$NONPROD/resourceGroups/rg-identity-logs/providers/Microsoft.OperationalInsights/workspaces/log-identity
run alert-ws audit-alert --workspace "$other_ws"
check "audit-alert --workspace: its region read, the deployment in its group and subscription" \
  test "$(az_has "resource show --ids $other_ws --query location --output tsv" && az_has "deployment group what-if --subscription $NONPROD --resource-group rg-identity-logs --name entra-audit-contoso --parameters $params/entra-audit-alert.bicepparam" && echo y)" = y
check "audit-alert without --action-group: says the identity team's is missing" out_has alert-ws "add the identity team's with --action-group"
# The record from before ADR-0084 (entra-audit-alert): the preview says it goes, --apply deploys the new record first and
# then deletes the old one (a deployment record's deletion changes no resource: the alerts stay).
reset bootstrap-contoso-prod platform-contoso-prod entra-audit-alert
run alert-old audit-alert --action-group "$IDENTITY_TEAM"
check "audit-alert preview with the old record: says --apply removes it, deletes nothing" \
  test "$(out_has alert-old 'The record entra-audit-alert (before ADR-0084) is removed by --apply, once entra-audit-contoso has deployed: the alerts stay.' && az_lacks 'deployment group delete' && echo y)$(cat "$tmp/alert-old.rc")" = y0
run alert-old-apply --apply audit-alert --action-group "$IDENTITY_TEAM"
check "audit-alert --apply with the old record: the new record created, then the old one deleted in the workspace's group" \
  test "$(order '^deployment group create --subscription '"$PROD"' --resource-group rg-contoso-platform-prod --name entra-audit-contoso ' '^deployment group delete --subscription '"$PROD"' --resource-group rg-contoso-platform-prod --name entra-audit-alert --output none$' && echo y)$(cat "$tmp/alert-old-apply.rc")" = y0
reset bootstrap-contoso-prod platform-contoso-prod entra-audit-alert
SAF_FAKE_DEPLOY_RC=1 run alert-old-fail --apply audit-alert --action-group "$IDENTITY_TEAM"
check "audit-alert --apply: a failed deployment leaves the old record alone, exit 1" \
  test "$(az_lacks 'deployment group delete' && echo y)$(cat "$tmp/alert-old-fail.rc")" = y1

# --- 13. the hosted demo (ADR-0079) ---------------------------------------------------------------
reset bootstrap-contoso-prod
run demo-off demo-registration
check "demo-registration while the demo is off: exit 1, says so, nothing deployed" \
  test "$(out_has demo-off "doesn't turn the hosted demo on" && az_lacks 'validate|what-if|create' && echo y)$(cat "$tmp/demo-off.rc")" = y1
demo_on
run demo-reg demo-registration
check "demo-registration: validate entra-portal-prod--demo in rg-contoso-entra with core's file" \
  az_has "deployment group validate --subscription $PROD --resource-group rg-contoso-entra --name entra-portal-prod--demo --parameters $params/demo-registration.bicepparam --query properties.provisioningState --output tsv"
check "demo-registration: SAF_INSTANCE_JSON is the example" json_equal "$fake/inputs-entra-portal-prod--demo-validate.json" "$examples/contoso-prod.demo-registration.json"
check "demo-registration: says what it needs and what it consents to" out_has demo-reg "the tenant's consent for the demo's sign-in scopes (openid profile email User.Read)"
run demo-reg-apply --apply demo-registration
check "demo-registration --apply: create, then what comes next" \
  test "$(az_has "deployment group create --subscription $PROD --resource-group rg-contoso-entra --name entra-portal-prod--demo --parameters $params/demo-registration.bicepparam --query properties.provisioningState --output tsv" && out_has demo-reg-apply 'Next: instance.sh demo-secret --apply' && echo y)" = y
reset bootstrap-contoso-prod platform-contoso-prod
demo_on
run demo-secret-none demo-secret
check "demo-secret without the registration: exit 1, what to run first" \
  test "$(out_has demo-secret-none 'run instance.sh demo-registration --apply first' && echo y)$(cat "$tmp/demo-secret-none.rc")" = y1
reset bootstrap-contoso-prod platform-contoso-prod entra-portal-prod--demo
demo_on
run demo-secret demo-secret
check "demo-secret preview: reads the secret, plans the write, writes nothing" \
  test "$(out_has demo-secret 'the secret easyauth-portal is not in kvcontosoprodpabcde yet' && out_has demo-secret 'plan   a new password of the demo registration 00000000-0000-0000-0000-00000000e201' \
    && [ ! -s "$fake/easyauth.log" ] && az_lacks 'get-access-token|containerapp' && echo y)$(cat "$tmp/demo-secret.rc")" = y0
echo 1795737600 > "$fake/demo-secret-exp"
touch "$fake/demo-app"
run demo-secret-apply --apply demo-secret
check "demo-secret --apply: easyauth-secret with the registration, the kvset job and the public vault, tokens only in its environment" \
  test "$(grep -cxF "provisioning easyauth-secret --client-id 00000000-0000-0000-0000-00000000e201 --job /subscriptions/$PROD/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.App/jobs/caj-contoso-kvset-ext --secret-name easyauth-portal --vault kvcontosoprodpabcde --display-name easyauth-prod --output $(sed -n 's/.* --output \([^ ]*\) arm=.*/\1/p' "$fake/easyauth.log") arm=set graph=set" "$fake/easyauth.log")" = 1
check "demo-secret --apply: the current expiry shown, the demo's revision restarted" \
  test "$(out_has demo-secret-apply 'the secret easyauth-portal exists in kvcontosoprodpabcde, expires 2026-11-27' && az_has "containerapp revision restart --subscription $PROD --resource-group rg-contoso-demo-prod --name ca-contoso-demo-prod --revision ca-contoso-demo-prod--r1 --output none" && echo y)$(cat "$tmp/demo-secret-apply.rc")" = y0
check "demo-secret: no token on a command line" test "$(grep -c 'fake-ado-token' "$fake/az.log" "$fake/platform.log" | grep -vc ':0$')" = 0
# demo.environment nonprod: its registration, nonprod's platform deployment, vault, kvset job and Container App (the
# fake's platform-contoso-nonprod holds the prod fixture's outputs, so the vault's name and group are those).
reset bootstrap-contoso-prod platform-contoso-nonprod entra-portal-nonprod--demo
demo_on nonprod
run demo-reg-np demo-registration
check "demo-registration with demo.environment nonprod: entra-portal-nonprod--demo, still in rg-contoso-entra of the host" \
  az_has "deployment group validate --subscription $PROD --resource-group rg-contoso-entra --name entra-portal-nonprod--demo --parameters $params/demo-registration.bicepparam --query properties.provisioningState --output tsv"
check "demo-registration with demo.environment nonprod: environmentName and environmentKind are nonprod's" \
  test "$(jq -r '[.environmentName, .environmentKind] | join(" ")' "$fake/inputs-entra-portal-nonprod--demo-validate.json")" = "nonprod nonprod"
echo 1795737600 > "$fake/demo-secret-exp"
touch "$fake/demo-app"
run demo-secret-np --apply demo-secret
check "demo-secret with demo.environment nonprod: nonprod's platform outputs, its vault's secret, its revision restarted" \
  test "$(grep -qF "deployment sub show --subscription $NONPROD --name platform-contoso-nonprod " "$fake/az.log" \
    && grep -q "resource show --ids /subscriptions/$NONPROD/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.KeyVault/vaults/kvcontosoprodpabcde/secrets/easyauth-portal " "$fake/az.log" \
    && grep -q -- '--display-name easyauth-nonprod ' "$fake/easyauth.log" \
    && az_has "containerapp revision restart --subscription $NONPROD --resource-group rg-contoso-demo-nonprod --name ca-contoso-demo-nonprod --revision ca-contoso-demo-nonprod--r1 --output none" \
    && echo y)$(cat "$tmp/demo-secret-np.rc")" = y0
reset bootstrap-contoso-prod entra-portal-prod entra-portal-prod--demo
demo_on
run demo-sync --apply sync
check "sync --apply with the demo registration: demo.clientId written" \
  test "$(grep -qE '^instance sync --instance \./instance\.yaml --outputs prod=[^ ]+ --registration [^ ]+ --demo-registration [^ ]+ --write token=$' "$fake/platform.log" && grep -c '^  clientId: 00000000-0000-0000-0000-00000000e201$' "$tmp/cwd/instance.yaml")" = 1

# --- 2. bootstrap and its state -------------------------------------------------------------------
reset bootstrap-contoso-prod bootstrap-contoso-nonprod
run np1 bootstrap nonprod
check "bootstrap nonprod: the host's outputs read, what-if in nonprod's subscription" \
  test "$(az_has "$show_host" && az_has "deployment sub what-if --subscription $NONPROD --name bootstrap-contoso-nonprod --location westeurope --parameters $params/bootstrap.bicepparam" && echo y)" = y
check "bootstrap nonprod: SAF_INSTANCE_JSON is examples/contoso-nonprod.bootstrap.json" json_equal "$fake/inputs-bootstrap-contoso-nonprod-what-if.json" "$examples/contoso-nonprod.bootstrap.json"
check "bootstrap nonprod: needs Owner, the lock untouched by a what-if" \
  test "$(out_has np1 "Needs: Owner of subscription $NONPROD (environment nonprod)" && az_lacks '^lock ' && echo y)" = y
reset bootstrap-contoso-nonprod
run np-nohost bootstrap nonprod
check "bootstrap nonprod before the host: exit 1, bootstrap the host first, nothing deployed" \
  test "$(out_has np-nohost 'run instance.sh bootstrap prod --apply first' && az_lacks 'what-if' && echo y)$(cat "$tmp/np-nohost.rc")" = y1

reset "${ALL[@]}"
run p2 bootstrap prod --pass 2
check "bootstrap pass 2: the federation read by platform ado bootstrap plan --phase connections, with every bootstrap and the token" \
  grep -qE "^ado bootstrap plan --instance \./instance\.yaml --org-url https://dev\.azure\.com/contoso --phase connections --identities nonprod=[^ ]+/bootstrap-nonprod\.json --identities prod=[^ ]+/bootstrap-prod\.json --output [^ ]+/connections\.json token=set$" "$fake/platform.log"
check "bootstrap pass 2: SAF_INSTANCE_JSON is examples/contoso-prod.bootstrap.json (exit 1 of the plan is no failure)" \
  test "$(json_equal "$fake/inputs-bootstrap-contoso-prod-what-if.json" "$examples/contoso-prod.bootstrap.json" && echo y)$(cat "$tmp/p2.rc")" = y0
check "bootstrap pass 2: prints the federation, gets the token from az" \
  test "$(out_has p2 'Federation for infra/platform/bootstrap.bicep pass 2' && az_has 'account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken --output tsv' && echo y)" = y
check "the token never on a command line" test "$(grep -c fake-ado-token "$fake/platform.log" "$fake/az.log" | grep -vc ':0$')" = 0

# --- 3. the ReadOnly lock -------------------------------------------------------------------------
lock_show="lock show --subscription $PROD --resource-group rg-contoso-identities-prod --name lock-contoso-identities-readonly --output none"
reset "${ALL[@]}" lock
run lock-stop --apply bootstrap prod --pass 2
check "pass 2 --apply with the lock: exit 1, the removal command printed" \
  test "$(out_has lock-stop "  az lock delete --subscription $PROD --resource-group rg-contoso-identities-prod --name lock-contoso-identities-readonly" && echo y)$(cat "$tmp/lock-stop.rc")" = y1
check "pass 2 --apply with the lock: read, not deleted, nothing deployed" \
  test "$(az_has "$lock_show" && az_lacks 'lock delete|deployment sub create' && test -f "$fake/lock" && echo y)" = y
no_ado() { ! grep -q '^ado bootstrap' "$fake/platform.log"; }
check "pass 2 --apply with the lock: stops before reading Azure DevOps" no_ado
reset "${ALL[@]}" lock
run lock-p1 --apply bootstrap prod
check "pass 1 --apply on a bootstrapped environment: stops, says a re-run takes --pass 2" \
  test "$(out_has lock-p1 'a re-run takes --pass 2' && echo y)$(cat "$tmp/lock-p1.rc")" = y1
reset "${ALL[@]}" lock
run lock-rm --apply bootstrap prod --pass 2 --remove-lock
check "--remove-lock: lock deleted, then the deployment; exit 0" \
  test "$(order '^lock show' '^lock delete --subscription '"$PROD"' --resource-group rg-contoso-identities-prod --name lock-contoso-identities-readonly$' '^deployment sub create --subscription '"$PROD"' --name bootstrap-contoso-prod ' && echo y)$(cat "$tmp/lock-rm.rc")" = y0
check "--remove-lock: the script doesn't put the lock back after a success (the template does)" az_lacks '^lock create'
reset "${ALL[@]}" lock
SAF_FAKE_DEPLOY_RC=1 run lock-fail --apply bootstrap prod --pass 2 --remove-lock
check "--remove-lock and a failed deployment: the lock is put back, exit 1" \
  test "$(order '^lock delete' '^deployment sub create' '^lock create --subscription '"$PROD"' --resource-group rg-contoso-identities-prod --name lock-contoso-identities-readonly --lock-type ReadOnly --notes ' && test -f "$fake/lock" && echo y)$(cat "$tmp/lock-fail.rc")" = y1
reset bootstrap-contoso-prod
run fresh --apply bootstrap prod
check "a new environment (no lock): create, no lock delete" \
  test "$(az_has "deployment sub create --subscription $PROD --name bootstrap-contoso-prod --location westeurope --parameters $params/bootstrap.bicepparam --query properties.provisioningState --output tsv" && az_lacks 'lock delete' && echo y)$(cat "$tmp/fresh.rc")" = y0

# --- 4. ado ---------------------------------------------------------------------------------------
ado_phases() { sed -nE 's/^ado bootstrap (plan|apply) .*--phase ([a-z]+) .*/\1 \2/p' "$fake/platform.log" | paste -sd, -; }
reset "${ALL[@]}"
run ado-all ado all
check "ado all (pullRequest): projects, core, config, connections, pipeline, grants, policies, connections, grants; plans" \
  test "$(ado_phases)" = "plan projects,plan core,plan config,plan connections,plan pipeline,plan grants,plan policies,plan connections,plan grants"
check "ado all: phase core never pushes (no git or curl call)" test "$(grep -c '^git ' "$fake/git.log")$(grep -c . "$fake/curl.log")" = 00
check "ado all: the organisation and both bootstraps, the token set" \
  grep -qE "^ado bootstrap plan --instance \./instance\.yaml --org-url https://dev\.azure\.com/contoso --phase grants --identities nonprod=[^ ]+ --identities prod=[^ ]+ token=set$" "$fake/platform.log"
check "ado all: the blocked first connections is superseded by the second (exit 0)" rc_is ado-all 0
reset "${ALL[@]}"
sed -i 's/^  entraChanges: pullRequest$/  entraChanges: separate/' "$tmp/cwd/instance.yaml"
SAF_FAKE_FIRST_CONNECTIONS_RC=1 run ado-sep --apply ado all
check "ado all --apply (separate): the phases applied, connections once, grants again after the policies; its exit 1 is the result" \
  test "$(ado_phases)$(cat "$tmp/ado-sep.rc")" = "apply projects,apply core,apply config,apply connections,apply pipeline,apply grants,apply policies,apply grants1"
reset
run ado-projects --apply ado projects
check "ado projects --apply before any bootstrap: the one phase, no identities, no bootstrap read, Create new projects named" \
  test "$(ado_phases)$(grep -c -- '--identities' "$fake/platform.log")$(grep -c 'deployment sub show' "$fake/az.log")$(out_has ado-projects 'Needs: Create new projects in the Azure DevOps organisation' && echo y)$(cat "$tmp/ado-projects.rc")" = "apply projects00y0"
reset
run ado-config ado config
check "ado config before any bootstrap: the one phase, no identities, no bootstrap read" \
  test "$(ado_phases)$(grep -c -- '--identities' "$fake/platform.log")$(grep -c 'deployment sub show' "$fake/az.log")$(cat "$tmp/ado-config.rc")" = "plan config000"
reset bootstrap-contoso-prod
TEST_ADO_TOKEN=preset run ado-one --apply ado grants
check "ado grants --apply: one phase; a missing bootstrap is noted, not passed" \
  test "$(ado_phases),$(out_has ado-one 'Note: no bootstrap of nonprod yet' && echo y)" = "apply grants,y"
check "ado with AZURE_DEVOPS_TOKEN set: no token from az" az_lacks 'get-access-token'

# --- 5. sync --------------------------------------------------------------------------------------
reset bootstrap-contoso-prod entra-portal-prod
sed -i 's/00000000-0000-0000-0000-00000000e101/00000000-0000-0000-0000-00000000e999/' "$tmp/cwd/instance.yaml"
run sync sync
check "sync: the registration read from Azure, platform instance sync without --write" \
  test "$(az_has "deployment group show --subscription $PROD --resource-group rg-contoso-entra --name entra-portal-prod --query $succeeded_q --output json" && grep -qE '^instance sync --instance \./instance\.yaml --outputs prod=[^ ]+ --registration [^ ]+ token=$' "$fake/platform.log" && echo y)" = y
check "sync: instance.yaml unchanged without --apply" grep -q 'clientId: 00000000-0000-0000-0000-00000000e999' "$tmp/cwd/instance.yaml"
check "sync without a portal deployment: noted, no --portal-outputs" \
  test "$(out_has sync 'Note: no portal deployment yet (portal-contoso-prod): portal.apiBaseUrl stays as it is.' && echo y)$(grep -c -- '--portal-outputs' "$fake/platform.log")" = y0
run sync-apply --apply sync
check "sync --apply: portal.clientId written, instance.yaml as the example again" cmp -s "$tmp/cwd/instance.yaml" "$repo/config/examples/instance.example.yaml"
reset bootstrap-contoso-prod entra-portal-prod portal-contoso-prod
sed -i '/^  apiBaseUrl: /d' "$tmp/cwd/instance.yaml"
run sync-url --apply sync
check "sync --apply with the portal deployment: portal.apiBaseUrl from its portalUrl" \
  test "$(az_has "deployment sub show --subscription $PROD --name portal-contoso-prod --query $succeeded_q --output json" \
    && grep -qE '^instance sync --instance \./instance\.yaml --outputs prod=[^ ]+ --registration [^ ]+ --portal-outputs [^ ]+ --write token=$' "$fake/platform.log" \
    && grep -c '^  apiBaseUrl: https://portal\.contoso\.com$' "$tmp/cwd/instance.yaml")" = 1
reset bootstrap-contoso-prod entra-portal-prod portal-contoso-prod
sed -i 's|^  apiBaseUrl: .*|  apiBaseUrl: https://saf.contoso.org|' "$tmp/cwd/instance.yaml"
run sync-kept --apply sync
check "sync --apply keeps another apiBaseUrl set by hand" \
  test "$(out_has sync-kept "kept https://saf.contoso.org (set by hand; the portal's own host name is https://portal.contoso.com)" && grep -c '^  apiBaseUrl: https://saf.contoso.org$' "$tmp/cwd/instance.yaml")" = 1

# --- 6. preflight ---------------------------------------------------------------------------------
reset
run pre preflight
check "preflight: exit 0 when nothing blocks" rc_is pre 0
check "preflight: tenant, subscriptions, Owner, providers, policies, quota" \
  test "$(out_has pre 'ok     logged in to the instance'"'"'s tenant' && out_has pre "ok     subscription $NONPROD (environments: nonprod) is reachable." \
    && out_has pre "ok     Owner on $PROD" && out_has pre "ok     the 15 resource providers are registered in $PROD." \
    && out_has pre 'info     Allowed locations (Default' && out_has pre "ok     Container Apps environments in westeurope ($PROD): 3 of 50 used; this instance needs up to 3." && echo y)" = y
check "preflight: CAA of every dns.zones zone, a set without digicert.com warned" \
  test "$(out_has pre 'warn   CAA of contoso.com (at contoso.com) doesn'"'"'t allow digicert.com' && out_has pre 'ok     no CAA record for contoso.eu or above' && echo y)" = y
check "preflight: PostgreSQL and Azure SQL allowed in each subscription and region" \
  test "$(out_has pre "ok     PostgreSQL Flexible Server can be created in westeurope ($PROD)." && out_has pre "ok     Azure SQL can be created in westeurope ($NONPROD)." && echo y)" = y
check "preflight: read-only (no create, delete, register, lock, what-if or validate)" az_lacks 'create|delete|register|^lock |what-if|validate'
reset
SAF_FAKE_DB_RESTRICTED="postgres azureSql" run pre-db preflight
check "preflight: a subscription restricted from PostgreSQL or Azure SQL in a region blocks, with the support request; exit 1" \
  test "$(out_has pre-db "BLOCK  PostgreSQL Flexible Server can't be created in westeurope ($PROD): Provisioning is restricted in this region." \
    && out_has pre-db "Ask for region access: a support request of type Service and subscription limits (quotas), PostgreSQL Flexible Server, region westeurope" \
    && out_has pre-db "BLOCK  Azure SQL can't be created in westeurope ($NONPROD): status Disabled." && echo y)$(cat "$tmp/pre-db.rc")" = y1
reset
SAF_FAKE_TENANT=00000000-0000-0000-0000-000000000002 run pre-tenant preflight
check "preflight: another tenant blocks (exit 1)" \
  test "$(out_has pre-tenant 'BLOCK  logged in to tenant 00000000-0000-0000-0000-000000000002' && echo y)$(cat "$tmp/pre-tenant.rc")" = y1
reset
SAF_FAKE_UNREGISTERED=Microsoft.Cdn SAF_FAKE_ROLES=Reader SAF_FAKE_UNREACHABLE=$NONPROD SAF_FAKE_CAES=49 run pre-block preflight
check "preflight: an unregistered provider blocks, naming instance.sh providers --apply and the az command" \
  out_has pre-block "BLOCK  resource provider Microsoft.Cdn is not registered in $PROD: instance.sh providers --apply (or az provider register --subscription $PROD --namespace Microsoft.Cdn)"
check "preflight: an unreachable subscription blocks; no Owner and a tight quota warn; exit 1" \
  test "$(out_has pre-block "BLOCK  subscription $NONPROD (environments: nonprod) is not reachable" && out_has pre-block "warn   no active Owner on $PROD" \
    && out_has pre-block 'warn   Container Apps environments in westeurope' && echo y)$(cat "$tmp/pre-block.rc")" = y1

# --- 7. the CLI fallback and usage ----------------------------------------------------------------
reset
PATH_MODE=no-platform run fallback roles
check "without platform on PATH: the core checkout's CLI" \
  test "$(az_has "deployment sub what-if --subscription $PROD --name roles-contoso --location westeurope --parameters $params/roles.bicepparam" && echo y)$(cat "$tmp/fallback.rc")" = y0
check "without platform on PATH: the fake platform was not called" test ! -s "$fake/platform.log"
reset
run u1 nope
run u2 roles --pass 2
run u3 bootstrap
run u4 --apply preflight
run u5 ado everything
run u6 --instance missing.yaml roles
check "usage: unknown subcommand, an option of another subcommand, a missing argument, preflight --apply, a bad phase: exit 2" \
  test "$(cat "$tmp/u1.rc")$(cat "$tmp/u2.rc")$(cat "$tmp/u3.rc")$(cat "$tmp/u4.rc")$(cat "$tmp/u5.rc")" = 22222
check "a missing instance file: exit 1" test "$(cat "$tmp/u6.rc")" = 1
check "no az call outside the fake's list" test ! -s "$fake/unexpected.log"

# --- 8. core: the release from the releases repository (ADR-0067) ---------------------------------
CORE_URL=https://dev.azure.com/contoso/Platform/_git/core
RELEASES=https://github.com/contoso/simple-apps-foundry-releases
release_commit=""
release_main=""
# make_release <version> [extra-file|changed-file|wrong-mirror]: the releases repository (bare, in $fake/github) with
# main (its README) and the tag <version> at a mirror commit without a parent, and the release's downloads.
make_release() {
  local v="$1" variant="${2:-}" src="$tmp/release-src" dl="$fake/download/$1" tree mirror
  rm -rf "$src"
  fgit init --quiet "$src"
  printf '# Releases\n' > "$src/README.md"
  fgit -C "$src" add README.md
  fgit -C "$src" commit --quiet -m README
  release_main="$(fgit -C "$src" rev-parse HEAD)"
  fgit -C "$src" checkout --quiet --orphan mirror
  fgit -C "$src" rm --quiet -r --cached .
  rm "$src/README.md"
  mkdir -p "$src/pipelines/azure-devops/scripts" "$src/infra/app" "$src/tools/platform-cli" "$dl"
  printf 'stages: []\n' > "$src/pipelines/azure-devops/app-delivery.yml"
  printf '#!/usr/bin/env bash\necho run\n' > "$src/pipelines/azure-devops/scripts/run.sh"
  chmod +x "$src/pipelines/azure-devops/scripts/run.sh"
  printf 'param x string\n' > "$src/infra/app/release.bicep"
  printf '{ "version": "%s" }\n' "${v#v}" > "$src/tools/platform-cli/package.json"
  (cd "$src" && find . -type f -not -path './.git/*' | sed 's#^\./##' | LC_ALL=C sort | while IFS= read -r f; do sha256sum "$f"; done) > "$dl/saf-core-$v-pipelines.sha256"
  case "$variant" in
    extra-file) printf 'not listed\n' > "$src/infra/extra.txt" ;;
    changed-file) printf 'param y string\n' > "$src/infra/app/release.bicep" ;;
  esac
  fgit -C "$src" add -A
  fgit -C "$src" commit --quiet -m "SAF core $v"
  release_commit="$(fgit -C "$src" rev-parse HEAD)"
  tree="$(fgit -C "$src" rev-parse 'HEAD^{tree}')"
  fgit -C "$src" tag "$v"
  mirror="$release_commit"
  if [ "$variant" = wrong-mirror ]; then mirror="$release_main"; fi
  mkdir -p "$fake/github/contoso"
  fgit clone --quiet --bare "$src" "$fake/github/contoso/simple-apps-foundry-releases.git"
  printf '{\n  "formatVersion": 2,\n  "version": "%s",\n  "commit": "%s",\n  "mirror": { "commit": "%s", "tree": "%s" }\n}\n' \
    "$v" "$(printf 'c%.0s' {1..40})" "$mirror" "$tree" > "$dl/release.json"
  (cd "$dl" && sha256sum release.json "saf-core-$v-pipelines.sha256" && printf '%s  simple-apps-foundry-platform-cli-%s.tgz\n' "$(printf '0%.0s' {1..64})" "${v#v}") > "$dl/SHA256SUMS"
}
core_ref() { fgit -C "$fake/ado/core" rev-parse --verify --quiet "$1" 2> /dev/null || true; }
git_pushes() { grep -E '^git .* push ' "$fake/git.log" || true; }
# pushes_between_applies: exactly two pushes, after the first apply of phase core and before the second.
pushes_between_applies() {
  local first second
  first="$(grep -n '^platform ado bootstrap apply --phase core$' "$fake/git.log" | sed -n 1p | cut -d: -f1)"
  second="$(grep -n '^platform ado bootstrap apply --phase core$' "$fake/git.log" | sed -n 2p | cut -d: -f1)"
  [ -n "$first" ] && [ -n "$second" ] || return 1
  awk -v a="$first" -v b="$second" '/^git .* push / { if (NR < a || NR > b) bad = 1; n++ } END { exit (bad || n != 2) }' "$fake/git.log"
}

reset
make_release v0.1.0
run core-plan core
check "core: release.json, SHA256SUMS and the list downloaded from the GitHub Release of coreVersion, with --fail --location --proto =https" \
  test "$(grep -cE "^curl --fail --location --proto =https .* $RELEASES/releases/download/v0\.1\.0/(release\.json|SHA256SUMS|saf-core-v0\.1\.0-pipelines\.sha256)$" "$fake/curl.log")" = 3
check "core: the tag fetched anonymously (no token, no credential helper)" \
  grep -qE "^git -c credential.helper= -C [^ ]+/releases.git fetch --quiet --no-tags $RELEASES.git \+refs/tags/v0.1.0:refs/tags/v0.1.0 header=no key=$" "$fake/git.log"
check "core plan: the checks pass, then the plan of phase core and what would be pushed; exit 0" \
  test "$(out_has core-plan "ok     release.json and saf-core-v0.1.0-pipelines.sha256 match SHA256SUMS." && out_has core-plan "ok     the mirror commit's 4 files are exactly the pipelines list" \
    && out_has core-plan "Plan: create the repository core, then push $RELEASES's main as refs/heads/main (fast-forward only) and the mirror commit $release_commit as refs/tags/v0.1.0" \
    && out_has core-plan "Needs: Azure DevOps Project Administrator of the platform project Platform" && echo y)$(cat "$tmp/core-plan.rc")" = y0
check "core plan: platform ado bootstrap plan --phase core only, nothing created or pushed" \
  test "$(ado_phases)|$(git_pushes)|$([ -d "$fake/ado/core" ] || echo none)" = "plan core||none"
run core-apply --apply core
check "core --apply: phase core applied, main and the tag pushed, phase core applied again; exit 0" \
  test "$(ado_phases)$(cat "$tmp/core-apply.rc")" = "plan core,plan core,apply core,apply core0"
check "core --apply: core's tag is the mirror commit, its main the releases repository's main" \
  test "$(core_ref refs/tags/v0.1.0) $(core_ref refs/heads/main)" = "$release_commit $release_main"
check "core --apply: the two pushes between the two applies of phase core" pushes_between_applies
check "core --apply: main fast-forward only and the tag, never forced" \
  test "$(git_pushes | sed -E 's/ header=.*//; s#^git -C [^ ]+ push --quiet ##' | paste -sd '|' -)" = "$CORE_URL refs/heads/main:refs/heads/main|$CORE_URL $release_commit:refs/tags/v0.1.0"
check "core --apply: the token only in the environment, as an extra header for the organisation's URLs (two pushes, one ls-remote)" \
  test "$(grep -c "$CORE_URL.* header=env key=http.https://dev.azure.com/contoso/.extraheader$" "$fake/git.log") $(grep -c 'fake-ado-token' "$fake/git.log" "$fake/platform.log" "$fake/curl.log" | grep -vc ':0$')" = "3 0"
check "core --apply: the releases repository never gets the token" \
  test -z "$(grep "$RELEASES" "$fake/git.log" | grep -v 'header=no key=$' || true)"
check "core --apply: says the tag is protected" out_has core-apply "core has refs/tags/v0.1.0 at $release_commit, protected."
: > "$fake/git.log"
: > "$fake/platform.log"
run core-again --apply core
check "core again: the tag at the release's commit, nothing to push; the protection applied again; exit 0" \
  test "$(out_has core-again 'nothing to push' && echo y)|$(git_pushes)|$(ado_phases)|$(cat "$tmp/core-again.rc")" = "y||plan core,apply core|0"
run core-again-plan core
check "core again without --apply: a plan only, exit 0" test "$(ado_phases)|$(cat "$tmp/core-again-plan.rc")" = "plan core,apply core,plan core|0"

reset
make_release v0.1.0
fgit init --quiet --bare "$fake/ado/core"
fgit -C "$tmp/release-src" push --quiet "$fake/ado/core" "main:refs/tags/v0.1.0"
run core-moved --apply core
check "core: the tag at another commit is an incident: exit 2, nothing pushed or applied" \
  test "$(out_has core-moved "core has the tag v0.1.0 at $release_main, not at the release's mirror commit $release_commit." && out_has core-moved 'A moved or foreign tag is an incident' && echo y)|$(git_pushes)|$(ado_phases)|$(cat "$tmp/core-moved.rc")" = "y||plan core|2"
check "core: the foreign tag stays as it is" test "$(core_ref refs/tags/v0.1.0)" = "$release_main"

reset
make_release v0.1.0
fgit init --quiet --bare "$fake/ado/core"
fgit -C "$tmp/release-src" push --quiet "$fake/ado/core" "mirror:refs/heads/main"
run core-own-main --apply core
check "core with a main of its own (an older instance): main stays (never forced), the tag is pushed; exit 0" \
  test "$(out_has core-own-main "Note: core's main ($release_commit) is not an ancestor" && echo y)|$(core_ref refs/heads/main)|$(core_ref refs/tags/v0.1.0)|$(cat "$tmp/core-own-main.rc")" = "y|$release_commit|$release_commit|0"

reset
make_release v0.1.0
printf 'tampered\n' >> "$fake/download/v0.1.0/saf-core-v0.1.0-pipelines.sha256"
run core-sum core
check "core: a download that fails SHA256SUMS: exit 1 before Azure DevOps and git" \
  test "$(out_has core-sum "the download of v0.1.0 doesn't match its SHA256SUMS" && echo y)|$(grep -c '^ado bootstrap' "$fake/platform.log")|$(grep -c '^git ' "$fake/git.log")|$(cat "$tmp/core-sum.rc")" = "y|0|0|1"

reset
make_release v0.1.0 extra-file
run core-extra core
check "core: a file in the mirror commit outside the pipelines list: exit 1, nothing read from Azure DevOps" \
  test "$(out_has core-extra 'the mirror commit of v0.1.0 has files outside the pipelines list (infra/extra.txt)' && echo y)|$(grep -c '^ado bootstrap' "$fake/platform.log")|$(cat "$tmp/core-extra.rc")" = "y|0|1"
reset
make_release v0.1.0 changed-file
run core-changed core
check "core: a file of the mirror commit that differs from its list entry: exit 1" \
  test "$(out_has core-changed "the mirror commit of v0.1.0 doesn't match its pipelines list" && echo y)|$(cat "$tmp/core-changed.rc")" = "y|1"
reset
make_release v0.1.0 wrong-mirror
run core-wrong core
check "core: the tag not at release.json's mirror commit: exit 1" \
  test "$(out_has core-wrong "the tag v0.1.0 of $RELEASES is at $release_commit, but release.json's mirror.commit is $release_main" && echo y)|$(cat "$tmp/core-wrong.rc")" = "y|1"

reset
make_release v0.2.0-rc.1
run core-version core v0.2.0-rc.1
check "core <version>: that release instead of coreVersion" \
  test "$(grep -c "download/v0.2.0-rc.1/" "$fake/curl.log")|$(out_has core-version 'as refs/tags/v0.2.0-rc.1' && echo y)|$(cat "$tmp/core-version.rc")" = "3|y|0"
run core-missing core v0.3.0
check "core: a version without a GitHub Release: exit 1, with the question" \
  test "$(out_has core-missing 'could not download release.json of v0.3.0' && echo y)|$(cat "$tmp/core-missing.rc")" = "y|1"
run core-bad core 0.2.0
run core-two core v0.1.0 v0.2.0
check "core: not a version, or two: exit 2" test "$(cat "$tmp/core-bad.rc")$(cat "$tmp/core-two.rc")" = 22

reset
sed -i '/^coreReleases:/,/^  repository:/d' "$tmp/cwd/instance.yaml"
run core-unset core
check "core without coreReleases.repository: exit 1, what to set, nothing downloaded" \
  test "$(out_has core-unset 'instance.yaml has no coreReleases.repository' && echo y)|$(grep -c . "$fake/curl.log")|$(cat "$tmp/core-unset.rc")" = "y|0|1"

# --- 9. providers ---------------------------------------------------------------------------------
missing_providers="Microsoft.Cdn $NONPROD:Microsoft.App"
reset
SAF_FAKE_UNREGISTERED="$missing_providers" run prov providers
check "providers: says which right it needs" \
  out_has prov 'Needs: the preview reads (Reader); --apply needs a role with */register/action (Contributor or Owner) on each environment subscription'
check "providers: one plan line per missing provider and subscription; one list per subscription; exit 0" \
  test "$(grep -c '^plan ' "$tmp/prov.out")|$(grep -c '^provider list ' "$fake/az.log")|$(out_has prov "plan   register the resource provider Microsoft.App in $NONPROD (environments: nonprod)." \
    && out_has prov "plan   register the resource provider Microsoft.Cdn in $NONPROD (environments: nonprod)." \
    && out_has prov "plan   register the resource provider Microsoft.Cdn in $PROD (environments: prod)." && echo y)|$(cat "$tmp/prov.rc")" = "3|2|y|0"
check "providers: the preview registers nothing" az_lacks '^provider (register|show)'
SAF_FAKE_UNREGISTERED="$missing_providers" run prov-apply --apply providers
check "providers --apply: only the missing ones registered, with --wait" \
  test "$(grep '^provider register ' "$fake/az.log" | paste -sd '|' -)" = "provider register --subscription $NONPROD --namespace Microsoft.App --wait|provider register --subscription $NONPROD --namespace Microsoft.Cdn --wait|provider register --subscription $PROD --namespace Microsoft.Cdn --wait"
check "providers --apply: each state read back and reported; exit 0" \
  test "$(az_has "provider show --subscription $PROD --namespace Microsoft.Cdn --query registrationState --output tsv" \
    && out_has prov-apply "ok     Microsoft.App is Registered in $NONPROD." && out_has prov-apply "ok     Microsoft.Cdn is Registered in $PROD." && echo y)$(cat "$tmp/prov-apply.rc")" = y0
: > "$fake/az.log"
SAF_FAKE_UNREGISTERED="$missing_providers" run prov-after providers
check "providers afterwards: nothing missing in either subscription, nothing registered, exit 0" \
  test "$(out_has prov-after "ok     the 15 resource providers are registered in $NONPROD (environments: nonprod)." \
    && out_has prov-after "ok     the 15 resource providers are registered in $PROD (environments: prod)." && az_lacks '^provider register' && echo y)$(cat "$tmp/prov-after.rc")" = y0
reset
SAF_FAKE_UNREGISTERED="Microsoft.App Microsoft.Cdn" SAF_FAKE_REGISTER_FAIL=Microsoft.Cdn SAF_FAKE_REGISTERING=Microsoft.App run prov-fail --apply providers
check "providers --apply: a refused registration and one still Registering block, the others go on; exit 1" \
  test "$(out_has prov-fail "BLOCK  could not register Microsoft.Cdn in $PROD: ERROR: (AuthorizationFailed)" \
    && out_has prov-fail "BLOCK  Microsoft.App is Registering in $NONPROD after az provider register --wait" && echo y)|$(grep -c '^provider register ' "$fake/az.log")|$(cat "$tmp/prov-fail.rc")" = "y|4|1"

# --- 10. dns --------------------------------------------------------------------------------------
DNS_SUB=00000000-0000-0000-0000-00000000d001
ZONE_ID=/subscriptions/$DNS_SUB/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com
PROD_PID=00000000-0000-0000-0000-00000000f012
NONPROD_PID=00000000-0000-0000-0000-00000000f002
# dns_zone: the resource group rg-dns and the zone contoso.com exist (dns_group: the group only).
dns_group() { mkdir -p "$fake/dns/$DNS_SUB/rg-dns"; }
dns_zone() {
  dns_group
  printf 'ns1-01.azure-dns.example.\nns2-01.azure-dns.example.\nns3-01.azure-dns.example.\nns4-01.azure-dns.example.\n' > "$fake/dns/$DNS_SUB/rg-dns/contoso.com"
}
assign() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$fake/assignments"; } # assign <principal> <role> <scope>
last_dns_call() { grep '^network dns ' "$fake/az.log" | tail -n 1 | cut -d' ' -f1-4; }

reset bootstrap-contoso-prod bootstrap-contoso-nonprod
dns_zone
assign "$PROD_PID" "DNS Zone Contributor" "$ZONE_ID"
assign "$NONPROD_PID" Contributor "/subscriptions/$NONPROD"
assign "$NONPROD_PID" Reader "/subscriptions/$DNS_SUB/resourceGroups/rg-dns"
assign "$NONPROD_PID" "DNS Zone Contributor" "/subscriptions/$DNS_SUB/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.co"
run dns dns
check "dns: says which right it needs, and that it grants no role" \
  test "$(out_has dns 'Needs: read access to each Azure DNS zone of dns.zones' && out_has dns "It grants no role: DNS Zone Contributor on a zone is the DNS team's step." && echo y)" = y
check "dns: the zone read by its ID's subscription, group and name; ok" \
  test "$(az_has "network dns zone show --subscription $DNS_SUB --resource-group rg-dns --name contoso.com --query nameServers --output tsv" \
    && out_has dns "ok     the zone contoso.com exists (resource group rg-dns, subscription $DNS_SUB)." && echo y)" = y
check "dns: the NS record set for the delegation, relative to the parent zone and as an FQDN" \
  test "$(out_has dns 'info   the delegation of contoso.com: the owner of its parent zone com adds this NS record set' \
    && out_has dns '         contoso NS ns1-01.azure-dns.example. ns2-01.azure-dns.example. ns3-01.azure-dns.example. ns4-01.azure-dns.example.' \
    && out_has dns '         contoso.com. NS ns1-01.azure-dns.example. ns2-01.azure-dns.example. ns3-01.azure-dns.example. ns4-01.azure-dns.example.' && echo y)" = y
check "dns: each allowed environment's provisioning identity's roles listed in the zone's subscription" \
  test "$(az_has "role assignment list --subscription $DNS_SUB --assignee-object-id $PROD_PID --all --include-inherited --fill-principal-name false --query [].[roleDefinitionName, scope] --output tsv" \
    && az_has "role assignment list --subscription $DNS_SUB --assignee-object-id $NONPROD_PID --all --include-inherited --fill-principal-name false --query [].[roleDefinitionName, scope] --output tsv" && echo y)" = y
check "dns: DNS Zone Contributor on the zone is ok" \
  out_has dns "ok     id-contoso-provisioning-prod (prod) holds DNS Zone Contributor on $ZONE_ID: it may write records in contoso.com."
check "dns: a role in another subscription, a weaker role, or one on a zone whose ID is a string prefix: warn with the grant command; exit 0" \
  test "$(out_has dns "warn   id-contoso-provisioning-nonprod (nonprod) holds no DNS Zone Contributor, Contributor or Owner on contoso.com or above; the DNS team grants it (onboarding step 2): az role assignment create --role \"DNS Zone Contributor\" --assignee-object-id $NONPROD_PID --assignee-principal-type ServicePrincipal --scope $ZONE_ID" \
    && echo y)$(cat "$tmp/dns.rc")" = y0
check "dns: an existing zone only read; no role granted; the manual zone not read" az_lacks 'create|delete|update|contoso\.eu'
: > "$fake/assignments"
assign "$PROD_PID" Contributor "/subscriptions/00000000-0000-0000-0000-00000000D001/resourceGroups/RG-DNS"
assign "$NONPROD_PID" Owner /providers/Microsoft.Management/managementGroups/contoso
run dns-above --apply dns
check "dns --apply on an existing zone: only read; a role on its group (any case) or a management group is ok; exit 0" \
  test "$(az_lacks 'create|delete|update' && out_has dns-above "ok     id-contoso-provisioning-prod (prod) holds Contributor on /subscriptions/00000000-0000-0000-0000-00000000D001/resourceGroups/RG-DNS:" \
    && out_has dns-above 'ok     id-contoso-provisioning-nonprod (nonprod) holds Owner on /providers/Microsoft.Management/managementGroups/contoso:' && echo y)$(cat "$tmp/dns-above.rc")" = y0

reset bootstrap-contoso-prod
dns_group
run dns-nozone dns
check "dns without the zone: the preview plans the zone only, creates nothing, lists no role; exit 0" \
  test "$(out_has dns-nozone "plan   create the DNS zone contoso.com in the resource group rg-dns (subscription $DNS_SUB; DNS zones are global)." \
    && az_lacks 'create|^role ' && echo y)$(cat "$tmp/dns-nozone.rc")" = y0
run dns-nozone-apply --apply dns
check "dns --apply without the zone: the zone created (--if-none-match), not the group, then read back" \
  test "$(az_has "network dns zone create --subscription $DNS_SUB --resource-group rg-dns --name contoso.com --if-none-match --output none" \
    && az_lacks '^group create' && echo y)|$(last_dns_call)" = "y|network dns zone show"
check "dns --apply without the zone: says so, prints its NS records, checks the roles; exit 0" \
  test "$(out_has dns-nozone-apply "ok     created the zone contoso.com (resource group rg-dns, subscription $DNS_SUB)." \
    && out_has dns-nozone-apply '         contoso.com. NS ns1-03.azure-dns.example. ns2-03.azure-dns.example. ns3-03.azure-dns.example. ns4-03.azure-dns.example.' \
    && out_has dns-nozone-apply 'warn   id-contoso-provisioning-prod (prod) holds no DNS Zone Contributor' \
    && out_has dns-nozone-apply 'info   no bootstrap of nonprod yet (bootstrap-contoso-nonprod)' && echo y)$(cat "$tmp/dns-nozone-apply.rc")" = y0

reset
run dns-norg dns
check "dns without the group: the preview plans the group in the portal host's region, then the zone; creates nothing; exit 0" \
  test "$(out_has dns-norg "plan   create the resource group rg-dns in subscription $DNS_SUB (westeurope, the portal host's region), then the DNS zone contoso.com in it (DNS zones are global)." \
    && az_lacks 'create' && echo y)$(cat "$tmp/dns-norg.rc")" = y0
check "dns without the group: names the platform's default rg-contoso-dns (ADR-0084), and keeps the one in azureDnsZoneId" \
  out_has dns-norg "info   the platform proposes rg-contoso-dns for a DNS zone's resource group (ADR-0084); this one is rg-dns, the name in azureDnsZoneId, and stays."
run dns-norg-apply --apply dns
check "dns --apply without the group: the group, then the zone; no bootstrap, so no role listed; exit 0" \
  test "$(order "^group create --subscription $DNS_SUB --name rg-dns --location westeurope --output none\$" \
    "^network dns zone create --subscription $DNS_SUB --resource-group rg-dns --name contoso.com --if-none-match --output none\$" \
    && az_lacks '^role ' && echo y)$(cat "$tmp/dns-norg-apply.rc")" = y0
: > "$fake/az.log"
run dns-again --apply dns
check "dns --apply again: the zone it created is only read; exit 0" test "$(az_lacks 'create' && echo y)$(cat "$tmp/dns-again.rc")" = y0

reset
SAF_FAKE_DNS_ERROR=1 run dns-err --apply dns
check "dns: a read error other than not found blocks and creates nothing; exit 1" \
  test "$(out_has dns-err 'BLOCK  could not read the zone contoso.com: ERROR: (AuthorizationFailed)' && az_lacks 'create' && echo y)$(cat "$tmp/dns-err.rc")" = y1
reset
dns_zone
sed -i 's#/dnszones/contoso\.com$#/dnszones/contoso.org#' "$tmp/cwd/instance.yaml"
run dns-badid --apply dns
check "dns: an azureDnsZoneId that isn't the zone's blocks, nothing read or created; exit 1" \
  test "$(out_has dns-badid 'BLOCK  the azureDnsZoneId of contoso.com is not the resource ID of a DNS zone named contoso.com' \
    && az_lacks '^network |^group ' && echo y)$(cat "$tmp/dns-badid.rc")" = y1
reset
sed -i 's/^      provider: azureDns$/      provider: manual/' "$tmp/cwd/instance.yaml"
run dns-none dns
check "dns without an Azure DNS zone: ok, nothing read; exit 0" \
  test "$(out_has dns-none 'ok     dns.zones has no Azure DNS zone (provider: azureDns): nothing to do.' && az_lacks '^network ' && echo y)$(cat "$tmp/dns-none.rc")" = y0

# --- 11. plan and status (ADR-0072) ---------------------------------------------------------------
reset
run plan plan
check "plan: every phase and step, the instance's host filled in; exit 0" \
  test "$(out_has plan 'Phase base: Base deployment' && out_has plan 'Phase setup: Initial platform configuration' && out_has plan '  B01  Write the decisions into instance.yaml' \
    && out_has plan '       $ instance.sh bootstrap prod' && out_has plan '       $ instance.sh bootstrap nonprod --pass 2' && out_has plan '  S01  ' && echo y)$(cat "$tmp/plan.rc")" = y0
check "plan: reads nothing (no az, curl or Azure DevOps call)" \
  test "$(grep -c . "$fake/az.log")$(grep -c . "$fake/curl.log")$(grep -c '^ado ' "$fake/platform.log")" = 000
run plan-md plan --format markdown
check "plan --format markdown: the runbook's checklist" \
  test "$(out_has plan-md '- [ ] **B01** Write the decisions into instance.yaml and validate it' && out_has plan-md '[step 4](#4-identities-azure-side)' && echo y)$(cat "$tmp/plan-md.rc")" = y0
STDOUT_ONLY=1 run plan-json plan --format json --lang cs
check "plan --format json: the definition, both titles" \
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(j.formatVersion === 1 && j.steps.length > 30 && j.steps[0].id === "B01" && j.steps[0].title.cs && j.phases.map((p) => p.id).join() === "base,setup" ? 0 : 1)' "$tmp/plan-json.out"
run plan-cs plan --lang cs
check "plan --lang cs: the Czech titles" out_has plan-cs 'Fáze base: Základní nasazení'
rm "$tmp/cwd/instance.yaml"
run plan-none plan
check "plan without an instance file: the generic plan (<host>); exit 0" \
  test "$(out_has plan-none '       $ instance.sh bootstrap <host>' && echo y)$(cat "$tmp/plan-none.rc")" = y0
reset
run plan-apply --apply plan
run status-apply --apply status
run plan-format-roles --format json roles
run status-bad-lang status --lang de
check "usage: plan or status with --apply, --format for another subcommand: exit 2; a bad --lang: exit 2" \
  test "$(cat "$tmp/plan-apply.rc")$(cat "$tmp/status-apply.rc")$(cat "$tmp/plan-format-roles.rc")$(cat "$tmp/status-bad-lang.rc")" = 2222

# ado_rows <phase> <row>...: the rows the fake plan of a phase prints; ado_out <phase> <json>: its --output.
ado_rows() {
  local phase="$1"
  shift
  mkdir -p "$fake/ado-rows"
  printf '%s\n' "$@" > "$fake/ado-rows/$phase"
}
ado_out() {
  mkdir -p "$fake/ado-out"
  printf '%s\n' "$2" > "$fake/ado-out/$1.json"
}
status_reads_only() { az_lacks 'create|delete|update|register|^lock |what-if|validate' && ! grep -q '^ado bootstrap apply' "$fake/platform.log"; }
reads_once() { # reads_once <deployment>: one `az deployment ... show` of it
  test "$(grep -cE "^deployment (sub|group) show .*--name $1 " "$fake/az.log")" = 1
}
json_field() { node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(process.argv[2].split(".").reduce((v, k) => (v == null ? v : v[k]), j))' "$tmp/$1.out" "$2"; }
step_status() { node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(j.steps.find((s) => s.id === process.argv[2]).status)' "$tmp/$1.out" "$2"; }

reset
ado_rows projects 'create  project             Platform' 'create  project             Apps'
run st-new status
check "status of a new instance: the current step B02 (the security team), the next one B08 (dns --apply); exit 0" \
  test "$(out_has st-new "Onboarding of contoso (core v0.1.0): phase base, step B02" && out_has st-new 'Next: B08 Create the Azure DNS zones and have them delegated' \
    && out_has st-new '           $ instance.sh dns --apply' && echo y)$(cat "$tmp/st-new.rc")" = y0
check "status of a new instance: projects to create, the later phases skipped (no bootstrap), later steps blocked" \
  test "$(out_has st-new 'next     B09  Create the Azure DevOps projects' && out_has st-new 'blocked  B13  Bootstrap every other environment (pass 1) (waits for B12)' && echo y)|$(sed -nE 's/^ado bootstrap (plan|apply) .*--phase ([a-z]+) .*/\1 \2/p' "$fake/platform.log" | paste -sd, -)" = "y|plan projects,plan core,plan config"
check "status: only reads; each deployment once; the token only in the environment" \
  test "$(status_reads_only && reads_once bootstrap-contoso-prod && reads_once portal-contoso-prod && reads_once entra-portal-prod && reads_once roles-contoso && echo y)$(grep -c fake-ado-token "$fake/platform.log" "$fake/az.log" | grep -vc ':0$')" = y0
check "status: platform instance status with the state it read" grep -qE '^instance status --instance \./instance\.yaml --state [^ ]+ token=$' "$fake/platform.log"
check "status: no az call outside the fake's list" test ! -s "$fake/unexpected.log"

reset
SAF_FAKE_NOT_LOGGED_IN=1 STDOUT_ONLY=1 run st-nologin status --format json
check "status not logged in: B03 next with az login, Azure DevOps unknown (no token), nothing deployed; exit 0" \
  test "$(json_field st-nologin nextStep)|$(step_status st-nologin B03)|$(step_status st-nologin B09)|$(cat "$tmp/st-nologin.rc")|$(grep -c '^deployment' "$fake/az.log")" = "B03|next|unknown|0|0"
check "status not logged in: the reason says how" \
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const s = j.steps.find((x) => x.id === "B03"); process.exit(s.commands[0].run === "az login --tenant 00000000-0000-0000-0000-000000000001" && /no Azure DevOps token/.test(j.steps.find((x) => x.id === "B09").reason) ? 0 : 1)' "$tmp/st-nologin.out"

# A deployed instance: every deployment, the zone and its roles, every plan ok, the portal ready.
reset "${ALL[@]}" platform-contoso-nonprod roles-contoso entra-permissions entra-audit-alert entra-audit-contoso
node -e 'const fs = require("fs"); const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
for (const env of ["prod", "nonprod"]) fs.writeFileSync(process.argv[2] + "/deployments/bootstrap-contoso-" + env + ".federation.json", JSON.stringify(c.federation[env]));' "$state/connections.json" "$fake"
# Pass 2 of the portal: its Container App.
node -e 'const fs = require("fs"), f = process.argv[1], o = JSON.parse(fs.readFileSync(f, "utf8"));
o.containerApp = { type: "Object", value: { name: "ca-contoso-portal" } };
fs.writeFileSync(f, JSON.stringify(o));' "$fake/deployments/portal-contoso-prod.json"
dns_zone
assign "$PROD_PID" "DNS Zone Contributor" "$ZONE_ID"
assign "$NONPROD_PID" "DNS Zone Contributor" "$ZONE_ID"
for p in projects core grants policies; do ado_rows "$p" "ok      project             Platform"; done
ado_rows config 'ok      repository          Platform/platform-config (00000000-0000-0000-0000-0000000000c3)' \
  'ok      seed                Platform/platform-config: refs/heads/main (instance.yaml on refs/heads/main equals instance.yaml)'
ado_rows connections 'ok      endpoint            sc-platform-entra'
ado_rows pipeline 'ok      pipeline            \platform\provisioning'
ado_out core '{"core":{"repository":{"id":"00000000-0000-0000-0000-0000000000b2","name":"core"},"tags":["v0.1.0"]}}'
ado_out pipeline '{"pipeline":{"id":1},"validationPipeline":{"id":2},"platformPipelines":{"nonprod":{"id":3},"prod":{"id":4}}}'
printf '200' > "$fake/readyz"
STDOUT_ONLY=1 run st-done status --format json
check "status of a deployed instance: every base step done but the first app (B32 next); setup done; exit 0" \
  test "$(json_field st-done currentStep)|$(json_field st-done nextStep)|$(json_field st-done currentPhase)|$(step_status st-done S01)|$(step_status st-done B19)|$(cat "$tmp/st-done.rc")" = "B32|B32|base|done|done|0"
check "status of a deployed instance: the confirmed steps count as done once a step after them is" \
  test "$(step_status st-done B02)$(step_status st-done B06)$(step_status st-done B07)$(step_status st-done B17)" = donedonedonedone
check "status: /readyz on portal.apiBaseUrl, https only" grep -qE '^curl --silent --show-error --proto =https --max-time 20 --output /dev/null --write-out %\{http_code\} https://portal\.contoso\.com/readyz$' "$fake/curl.log"
check "status: every phase planned with the bootstraps, the audit alert next to the host's workspace; only reads" \
  test "$(sed -nE 's/^ado bootstrap (plan|apply) .*--phase ([a-z]+) .*/\1 \2/p' "$fake/platform.log" | paste -sd, -)|$(az_has "deployment group show --subscription $PROD --resource-group rg-contoso-platform-prod --name entra-audit-alert --query {state: properties.provisioningState, outputs: properties.outputs, federation: properties.parameters.federation.value} --output json" && status_reads_only && reads_once bootstrap-contoso-nonprod && reads_once platform-contoso-nonprod && echo y)" \
    = "plan projects,plan core,plan config,plan connections,plan pipeline,plan grants,plan policies|y"
mkdir -p "$tmp/cwd/apps/hotel-inventory"
: > "$tmp/cwd/apps/hotel-inventory/app.yaml"
run st-complete status
check "status with a first app: every step done, the skipped setup step named and shown as skipped (ADR-0073)" \
  test "$(out_has st-complete 'Onboarding of contoso (core v0.1.0): every step is done (skipped: S05).' && out_has st-complete '  skipped  S05  ' \
    && out_has st-complete 'Phase setup: Initial platform configuration, 6 of 6 done (1 skipped)' && out_has st-complete '  done     S06  ' && echo y)$(cat "$tmp/st-complete.rc")" = y0
check "status never writes instance.yaml" cmp -s "$tmp/cwd/instance.yaml" "$repo/config/examples/instance.example.yaml"
# The setup phase (ADR-0073): without instance.yaml setup, S02 to S05 are next (the email, S01, is done).
sed -i '/^setup:/,$d' "$tmp/cwd/instance.yaml"
STDOUT_ONLY=1 run st-setup status --format json
check "status without instance.yaml setup: S02 to S05 next, the current step S02, the email done; exit 0" \
  test "$(json_field st-setup currentPhase)|$(json_field st-setup currentStep)|$(step_status st-setup S01)|$(step_status st-setup S02)|$(step_status st-setup S05)|$(cat "$tmp/st-setup.rc")" = "setup|S02|done|next|next|0"
cp "$repo/config/examples/instance.example.yaml" "$tmp/cwd/instance.yaml"
rm -rf "$tmp/cwd/apps"

# Changes since: a stale pass 2, a failed portal, a missing role, the portal not ready, a pull request not merged.
printf '{"provisioning":{"issuer":"https://login.microsoftonline.com/00000000-0000-0000-0000-000000000001/v2.0","subject":"old"}}\n' > "$fake/deployments/bootstrap-contoso-nonprod.federation.json"
: > "$fake/assignments"
assign "$PROD_PID" "DNS Zone Contributor" "$ZONE_ID"
printf '503' > "$fake/readyz"
ado_rows config 'ok      repository          Platform/platform-config (00000000-0000-0000-0000-0000000000c3)' \
  'warn    seed                Platform/platform-config: refs/heads/main (instance.yaml on refs/heads/main differs from instance.yaml: change it through a pull request (this phase never pushes to a repository with commits))'
STDOUT_ONLY=1 run st-drift status --format json
check "status: pass 2 with another federation than the connections now: B19 next for nonprod" \
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const s = j.steps.find((x) => x.id === "B19");
process.exit(s.status === "next" && s.commands.map((c) => c.run).join("|") === "instance.sh bootstrap nonprod --pass 2|instance.sh bootstrap nonprod --pass 2 --apply --remove-lock" ? 0 : 1)' "$tmp/st-drift.out"
check "status: a missing DNS role is next, with the DNS team's grant command" \
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const s = j.steps.find((x) => x.id === "B14");
const want = "az role assignment create --role \"DNS Zone Contributor\" --assignee-object-id " + process.argv[2] + " --assignee-principal-type ServicePrincipal --scope " + process.argv[3];
process.exit(s.status === "next" && s.commands.some((c) => c.run === want) ? 0 : 1)' "$tmp/st-drift.out" "$NONPROD_PID" "$ZONE_ID"
check "status: instance.yaml not on the default branch: B15 waits for the pull request; /readyz 503: B31 next, S01 waits for it" \
  test "$(step_status st-drift B15)|$(step_status st-drift B31)|$(step_status st-drift S01)" = "waiting|next|blocked"
check "status: the portal's own host name (ADR-0071): B27, the pass 1 before the registration, is not needed" \
  test "$(step_status st-drift B27)" = "done"
touch "$fake/deployments/portal-contoso-prod.failed"
sed -i '/^  hostEnvironment: prod/a\  hostName: ""' "$tmp/cwd/instance.yaml"
STDOUT_ONLY=1 run st-failed status --format json
check "status: a portal without a host name of its own and a failed portal deployment: B27 next (run it again); the first next step is still B14" \
  test "$(step_status st-failed B27)|$(json_field st-failed nextStep)" = "next|B14"

reset bootstrap-contoso-prod platform-contoso-prod
run st-ws status --workspace "$other_ws"
check "status --workspace: the audit alert read in that workspace's group" \
  az_has "deployment group show --subscription $NONPROD --resource-group rg-identity-logs --name entra-audit-alert --query {state: properties.provisioningState, outputs: properties.outputs, federation: properties.parameters.federation.value} --output json"

reset
sed -i 's/^  prefix: contoso /  prefix: Contoso-X /' "$tmp/cwd/instance.yaml"
run st-invalid status
check "status with an invalid instance.yaml: B01 next with the problem, nothing read; exit 0" \
  test "$(out_has st-invalid 'Onboarding (instance.yaml is not valid)' && out_has st-invalid 'next     B01' && echo y)|$(grep -c . "$fake/az.log")|$(cat "$tmp/st-invalid.rc")" = "y|0|0"

# --- 12. upgrade: the release, the branch, the connections, the pull request -----------------------
V="v$(node -p 'require(process.argv[1]).version' "$repo/tools/platform-cli/package.json")"
CONFIG_URL=https://dev.azure.com/contoso/Platform/_git/platform-config
PIN='# the pinned core release (ADR-0067)'
# make_config [coreVersion line]: the instance's platform-config in the fake Azure DevOps (a bare repository whose main
# holds the example instance.yaml with that line, an app, and what platform generate renders), cloned into $tmp/cwd.
make_config() {
  local line="${1:-coreVersion: v0.1.0   $PIN}" src="$tmp/config-src"
  rm -rf "$src" "$fake/ado/platform-config" "$tmp/cwd"
  mkdir -p "$src/apps/hotel-inventory"
  awk -v l="$line" '/^coreVersion: v0\.1\.0$/ { print l; next } { print }' "$repo/config/examples/instance.example.yaml" > "$src/instance.yaml"
  cp "$repo/config/examples/apps/hotel-inventory/app.yaml" "$src/apps/hotel-inventory/app.yaml"
  node "$cli" generate --config-dir "$src" > /dev/null
  fgit init --quiet "$src"
  fgit -C "$src" add -A
  fgit -C "$src" commit --quiet -m "Start platform-config"
  fgit init --quiet --bare "$fake/ado/platform-config"
  fgit -C "$src" push --quiet "$fake/ado/platform-config" main
  fgit clone --quiet "$CONFIG_URL" "$tmp/cwd"
}
# up_reset [coreVersion line]: the instance with its bootstraps (the connections read them), the release $V, and its
# platform-config.
up_reset() {
  reset "${ALL[@]}"
  make_release "$V"
  make_config "$@"
}
cfg() { fgit -C "$tmp/cwd" "$@"; }
remote_ref() { fgit --git-dir "$fake/ado/platform-config" rev-parse --verify --quiet "$1" 2> /dev/null || true; }
local_ref() { cfg rev-parse --verify --quiet "$1" 2> /dev/null || true; }
# untouched: the clone on main, clean, no worktree left, no branch core/$V here or in the remote, nothing pushed.
untouched() {
  [ "$(cfg symbolic-ref --short HEAD)" = main ] && [ -z "$(cfg status --porcelain)" ] && [ "$(cfg worktree list | wc -l)" = 1 ] &&
    [ -z "$(local_ref "refs/heads/core/$V")" ] && [ -z "$(remote_ref "refs/heads/core/$V")" ] && [ -z "$(git_pushes)" ]
}
# log_order <regex>...: lines of git.log (git calls, the fake platform's ado bootstrap and pull-request) in this order.
log_order() {
  local prev=0 n re
  for re in "$@"; do
    n="$(grep -nE -- "$re" "$fake/git.log" | head -n 1 | cut -d: -f1)"
    if [ -z "$n" ] || [ "$n" -le "$prev" ]; then return 1; fi
    prev="$n"
  done
}
no_token_logged() { test "$(grep -c fake-ado-token "$fake/git.log" "$fake/platform.log" "$fake/az.log" | grep -vc ':0$')" = 0; }
pr_calls() { grep -c '^ado pull-request' "$fake/platform.log" || true; }

up_reset
main_commit="$(cfg rev-parse HEAD)"
SAF_FAKE_FIRST_CONNECTIONS_RC=0 run up-plan upgrade "$V"
check "upgrade (plan): the checks pass, then each step; exit 0" \
  test "$(out_has up-plan "ok     this instance.sh and the platform CLI (platform on PATH) are $V." && out_has up-plan "ok     coreVersion v0.1.0 -> $V." \
    && out_has up-plan "ok     $tmp/cwd is on main, nothing uncommitted, the same commit as origin ($CONFIG_URL): ${main_commit:0:12}." \
    && out_has up-plan "ok     no branch core/$V yet (here or on origin)." && out_has up-plan "== 1. The release into the platform project's core: instance.sh core $V" \
    && out_has up-plan "== 3. The connections before any merge: instance.sh ado connections, with the branch's instance.yaml (coreVersion $V)" \
    && out_has up-plan "That was the plan. Read it, then run the same command with --apply." && echo y)$(cat "$tmp/up-plan.rc")" = y0
check "upgrade (plan): the branch's files shown: coreVersion alone in instance.yaml, its comment kept, and what platform generate renders" \
  test "$(out_has up-plan "ok     the branch's files: coreVersion $V alone in instance.yaml (coreVersion: $V   $PIN), and 6 file(s) platform generate renders; validate and generate --check pass." \
    && out_has up-plan '         M instance.yaml' && out_has up-plan '         M apps/hotel-inventory/delivery.yml' && out_has up-plan '         M pipelines/provisioning.yml' \
    && out_has up-plan "plan   commit \"Core $V\" on main ${main_commit:0:12} as the new branch core/$V, and push it to origin ($CONFIG_URL), never forced, with your Azure DevOps token in that git command's environment only." \
    && out_has up-plan "plan   open the pull request \"Core $V\" from core/$V into main" && echo y)" = y
check "upgrade (plan): core checked and planned, the connections planned with the branch's instance.yaml; nothing applied, pushed or opened" \
  test "$(ado_phases)|$(cat "$fake/connections-core.log")|$(pr_calls)" = "plan core,plan connections|plan coreVersion: $V   $PIN|0"
check "upgrade (plan): the clone untouched (main, clean, no worktree, no branch); one token from az, passed on" \
  test "$(untouched && echo y)|$(grep -c 'get-access-token' "$fake/az.log")|$(no_token_logged && echo y)" = "y|1|y"

up_reset 'coreVersion: "v0.1.0"'
SAF_FAKE_FIRST_CONNECTIONS_RC=0 run up-quoted upgrade "$V"
check "upgrade (plan): a quoted coreVersion stays quoted" out_has up-quoted "alone in instance.yaml (coreVersion: \"$V\")"

up_reset
main_commit="$(cfg rev-parse HEAD)"
SAF_FAKE_FIRST_CONNECTIONS_RC=0 run up-apply --apply upgrade "$V"
up_commit="$(local_ref "refs/heads/core/$V")"
check "upgrade --apply: exit 0; the branch core/$V here and in platform-config at the same commit, one commit \"Core $V\" on main" \
  test "$(cat "$tmp/up-apply.rc")|$(remote_ref "refs/heads/core/$V")|$(cfg rev-list --parents -n 1 "$up_commit")|$(cfg log -1 --format=%s "$up_commit")" = "0|$up_commit|$up_commit $main_commit|Core $V"
check "upgrade --apply: instance.yaml changes in its coreVersion line alone, the comment kept" \
  test "$(cfg diff --numstat "$main_commit" "$up_commit" -- instance.yaml | cut -f1,2)|$(cfg show "$up_commit:instance.yaml" | grep '^coreVersion:')" = "$(printf '1\t1')|coreVersion: $V   $PIN"
rm -rf "$tmp/up-tree"
mkdir -p "$tmp/up-tree"
cfg archive "$up_commit" | tar -x -C "$tmp/up-tree"
check "upgrade --apply: the commit holds what platform generate renders for $V (generate --check passes on it), 7 files changed" \
  test "$(node "$cli" generate --config-dir "$tmp/up-tree" --check > /dev/null && echo y)|$(cfg diff --name-only "$main_commit" "$up_commit" | grep -c .)" = "y|7"
check "upgrade --apply: core applied (the tag pushed), the branch pushed, the connections applied with the branch's instance.yaml, then the pull request" \
  test "$(log_order '^platform ado bootstrap apply --phase core$' "^git .* push --quiet $CORE_URL $release_commit:refs/tags/$V " \
    "^git -C $tmp/cwd push --quiet origin refs/heads/core/$V:refs/heads/core/$V header=env key=http.https://dev.azure.com/contoso/.extraheader$" \
    '^platform ado bootstrap apply --phase connections$' "^ado pull-request core/$V$" && echo y)|$(core_ref "refs/tags/$V")|$(cat "$fake/connections-core.log")" = "y|$release_commit|apply coreVersion: $V   $PIN"
check "upgrade --apply: the pull request \"Core $V\" of that commit, the token in the environment only" \
  test "$(grep -cE "^ado pull-request --instance \./instance\.yaml --org-url https://dev\.azure\.com/contoso --source core/$V --commit $up_commit --title Core $V --description-file [^ ]+ --output [^ ]+ token=set$" "$fake/platform.log")|$(no_token_logged && echo y)" = "1|y"
# shellcheck disable=SC2016 # backticks are Markdown code spans
check "upgrade --apply: its description lists the change and the connections applied" \
  test "$(grep -cF -e "\`coreVersion\` v0.1.0 -> $V" -e '- M `instance.yaml`' -e '- M `apps/hotel-inventory/delivery.yml`' -e "\`instance.sh ado connections --apply\` with this branch's \`instance.yaml\`: the Required template checks name \`refs/tags/$V\`" "$fake/pr-description.md")" = 4
check "upgrade --apply: the pull request's URL and what comes next; never approved or completed" \
  test "$(out_has up-apply 'The pull request: https://dev.azure.com/contoso/Platform/_git/platform-config/pullrequest/500' \
    && out_has up-apply '- A person reviews and completes it. instance.sh never approves or completes it.' \
    && out_has up-apply "- Until it is merged, runs of \\platform\\provisioning and \\platform\\platform-<env> from main fail at their Required template checks (they name $V now)" && echo y)" = y
check "upgrade --apply: the clone stays on main, clean, without the worktree" \
  test "$(cfg symbolic-ref --short HEAD)|$(cfg status --porcelain)|$(cfg worktree list | wc -l)|$(cfg rev-parse HEAD)" = "main||1|$main_commit"

# The checks: each fails before anything changes (exit 1; a version that isn't one: exit 2).
up_reset
run up-badver upgrade 0.2.0
run up-nover upgrade
check "upgrade: not a version, or none: exit 2" test "$(cat "$tmp/up-badver.rc")$(cat "$tmp/up-nover.rc")" = 22
run up-other upgrade v0.2.0
check "upgrade: another version than this instance.sh's: exit 1, the release's instance.sh named, nothing done" \
  test "$(out_has up-other "this instance.sh is core ${V#v} ($repo/tools/platform-cli/package.json), not v0.2.0: run the instance.sh of v0.2.0, from its release: git clone --quiet --depth 1 --branch v0.2.0 https://github.com/contoso/simple-apps-foundry-releases core-v0.2.0" \
    && untouched && az_lacks 'deployment|get-access-token' && echo y)|$(grep -c '^ado ' "$fake/platform.log")|$(cat "$tmp/up-other.rc")" = "y|0|1"
SAF_FAKE_PLATFORM_VERSION=0.1.9 run up-cli upgrade "$V"
check "upgrade: a platform CLI of another version: exit 1, nothing done" \
  test "$(out_has up-cli "the platform CLI is 0.1.9 (platform on PATH), not $V: install the CLI of $V, or take platform off PATH" && untouched && echo y)$(cat "$tmp/up-cli.rc")" = y1
printf 'note\n' > "$tmp/cwd/notes.txt"
run up-dirty upgrade "$V"
check "upgrade: an untracked file in the clone: exit 1, nothing done" \
  test "$(out_has up-dirty "has uncommitted or untracked files (notes.txt)" && echo y)|$(grep -c '^ado ' "$fake/platform.log")|$(cat "$tmp/up-dirty.rc")" = "y|0|1"
rm "$tmp/cwd/notes.txt"
cfg switch --quiet -c topic
run up-topic upgrade "$V"
check "upgrade: the clone not on main: exit 1" \
  test "$(out_has up-topic "is not on main (instance.yaml scm.azureDevOps.platformConfigDefaultBranch): git switch main first." && echo y)$(cat "$tmp/up-topic.rc")" = y1
cfg switch --quiet main
cfg branch --quiet -D topic
printf 'more\n' >> "$tmp/config-src/AGENTS.md"
fgit -C "$tmp/config-src" commit --quiet -am "Someone else's change"
fgit -C "$tmp/config-src" push --quiet "$fake/ado/platform-config" main
run up-behind upgrade "$V"
check "upgrade: main behind its remote: exit 1, pull first; nothing done" \
  test "$(out_has up-behind "main is at $(cfg rev-parse HEAD | cut -c1-12) here and at $(remote_ref refs/heads/main) on origin: git pull --ff-only first" && echo y)|$(git_pushes)|$(grep -c '^ado ' "$fake/platform.log")|$(cat "$tmp/up-behind.rc")" = "y||0|1"
cfg pull --quiet --ff-only
cfg remote set-url origin https://dev.azure.com/contoso/Platform/_git/other-config
run up-remote upgrade "$V"
check "upgrade: a remote that isn't the instance's platform-config: exit 1" \
  test "$(out_has up-remote "the remote origin (https://dev.azure.com/contoso/Platform/_git/other-config) is contoso/Platform/other-config, not the instance's contoso/Platform/platform-config" && echo y)$(cat "$tmp/up-remote.rc")" = y1
cfg remote set-url origin "$CONFIG_URL"
cfg branch --quiet "core/$V"
run up-branch upgrade "$V"
check "upgrade: a branch core/$V here that isn't this upgrade's commit: exit 1, what to delete; nothing applied" \
  test "$(out_has up-branch "the branch core/$V exists here, but not with this upgrade's commit (one commit \"Core $V\" on main" && out_has up-branch "git branch -D core/$V; git push origin --delete core/$V" && echo y)|$(grep -c '^ado ' "$fake/platform.log")|$(cat "$tmp/up-branch.rc")" = "y|0|1"
cfg branch --quiet -D "core/$V"
cfg push --quiet origin "main:refs/heads/core/$V"
run up-rbranch upgrade "$V"
check "upgrade: a branch core/$V on the remote that isn't this upgrade's commit: exit 1" \
  test "$(out_has up-rbranch "the branch core/$V exists on origin, but not with this upgrade's commit" && echo y)$(cat "$tmp/up-rbranch.rc")" = y1
up_reset "coreVersion: $V"
run up-same upgrade "$V"
check "upgrade: coreVersion already the version: exit 1, nothing done" \
  test "$(out_has up-same "instance.yaml coreVersion is $V already: nothing to upgrade." && untouched && echo y)$(cat "$tmp/up-same.rc")" = y1
up_reset "coreVersion: v99.0.0"
run up-older upgrade "$V"
check "upgrade: coreVersion newer than the version: exit 1, a rollback is a revert" \
  test "$(out_has up-older "$V is not newer than instance.yaml coreVersion v99.0.0: a rollback is a revert" && untouched && echo y)$(cat "$tmp/up-older.rc")" = y1

# A second run continues: after step 3 failed, and after step 4 failed.
up_reset
SAF_FAKE_FIRST_CONNECTIONS_RC=1 run up-fail3 --apply upgrade "$V"
first_commit="$(remote_ref "refs/heads/core/$V")"
check "upgrade --apply, the connections fail: exit 1, the branch pushed, no pull request" \
  test "$(out_has up-fail3 "step 3 (instance.sh ado connections --apply) ended with exit 1: the pull request is not opened." && echo y)|$([ -n "$first_commit" ] && echo pushed)|$(pr_calls)|$(cat "$tmp/up-fail3.rc")" = "y|pushed|0|1"
: > "$fake/git.log"
: > "$fake/platform.log"
run up-again3 --apply upgrade "$V"
check "upgrade --apply again: the tag nothing to push, the branch reused (same commit, nothing pushed), the connections, the pull request; exit 0" \
  test "$(out_has up-again3 "core has the tag $V at the release's mirror commit: nothing to push." && out_has up-again3 "with this upgrade's commit ${first_commit:0:12}: it is reused (a second run)." \
    && out_has up-again3 "ok     origin has core/$V at that commit already: nothing to push." && echo y)|$(git_pushes)|$(remote_ref "refs/heads/core/$V")|$(ado_phases)|$(pr_calls)|$(cat "$tmp/up-again3.rc")" \
    = "y||$first_commit|plan core,apply core,apply connections|1|0"
cfg branch --quiet -D "core/$V"
: > "$fake/platform.log"
run up-again-remote --apply upgrade "$V"
check "upgrade --apply in another clone (the branch on the remote only): reused and created here; the open pull request reused" \
  test "$(out_has up-again-remote "the branch core/$V exists on origin with this upgrade's commit ${first_commit:0:12}" && echo y)|$(local_ref "refs/heads/core/$V")|$(pr_calls)|$(cat "$fake/prs/core_$V")|$(cat "$tmp/up-again-remote.rc")" = "y|$first_commit|1|500|0"

up_reset
SAF_FAKE_FIRST_CONNECTIONS_RC=0 SAF_FAKE_PR_RC=1 run up-fail4 --apply upgrade "$V"
first_commit="$(remote_ref "refs/heads/core/$V")"
check "upgrade --apply, the pull request fails: exit 1, says to run it again" \
  test "$(out_has up-fail4 "the pull request could not be opened (exit 1). The branch core/$V is pushed and the connections are applied: run instance.sh upgrade $V --apply again" && echo y)|$([ -n "$first_commit" ] && echo pushed)|$(cat "$tmp/up-fail4.rc")" = "y|pushed|1"
: > "$fake/git.log"
run up-again4 --apply upgrade "$V"
check "upgrade --apply again after step 4: the branch reused, the pull request opened; exit 0" \
  test "$(out_has up-again4 'The pull request: https://dev.azure.com/contoso/Platform/_git/platform-config/pullrequest/500' && echo y)|$(git_pushes)|$(remote_ref "refs/heads/core/$V")|$(cat "$tmp/up-again4.rc")" = "y||$first_commit|0"

# An ssh remote: the person's own git credentials, no token header.
up_reset
cfg remote set-url origin git@ssh.dev.azure.com:v3/contoso/Platform/platform-config
SAF_FAKE_FIRST_CONNECTIONS_RC=0 run up-ssh --apply upgrade "$V"
check "upgrade --apply with an ssh remote: pushed with plain git (no token header); exit 0" \
  test "$(grep -c "^git -C $tmp/cwd push --quiet origin refs/heads/core/$V:refs/heads/core/$V header=no key=$" "$fake/git.log")|$([ -n "$(remote_ref "refs/heads/core/$V")" ] && echo pushed)|$(cat "$tmp/up-ssh.rc")" = "1|pushed|0"

# --- 14. GitHub (ADR-0081) -----------------------------------------------------------------------------
GH_CORE=https://github.com/contoso/contoso-core.git
GH_TOKEN_ENV=gho_fake-gh-env-token
# gh_reset [deployment...]: reset (with these deployments), with the GitHub example as ./instance.yaml.
gh_reset() {
  reset "$@"
  cp "$repo/config/examples/instance.github.example.yaml" "$tmp/cwd/instance.yaml"
}
gh_phases() { sed -nE 's/^github bootstrap (plan|apply) --phase ([a-z]+) .*/\1 \2/p' "$fake/github.log" | paste -sd, -; }
gh_from() { sed -nE 's/.* token=([a-z]+)$/\1/p' "$fake/github.log" | sort -u | paste -sd, -; }
gh_core_ref() { fgit -C "$fake/github/contoso/contoso-core.git" rev-parse --verify --quiet "$1" 2> /dev/null || true; }
# no_token_logged: neither token in any log of the fakes (command lines of az, git, gh, curl and platform).
no_token_logged() { ! grep -q 'gho_fake-gh' "$fake/platform.log" "$fake/az.log" "$fake/git.log" "$fake/gh.log" "$fake/curl.log" "$fake/github.log"; }
# gh_pushes_after_apply: exactly two pushes, after the one apply of phase core, and no phase after them.
gh_pushes_after_apply() {
  awk '/^platform github bootstrap apply --phase core$/ { applied++ } /^git .* push / { if (!applied) bad = 1; n++ } /^platform github bootstrap / { if (n) bad = 1 }
    END { exit (bad || n != 2 || applied != 1) }' "$fake/git.log"
}

gh_reset
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-all github all
check "github all: the five phases planned in order, with ./instance.yaml; exit 0" \
  test "$(gh_phases)|$(grep -c -- '--instance ./instance.yaml ' "$fake/github.log")|$(cat "$tmp/gh-all.rc")" = "plan organization,plan teams,plan core,plan config,plan environments|5|0"
check "github all: says it needs an owner with repo, workflow and admin:org, the plan hint, then the bootstraps" \
  test "$(out_has gh-all 'Needs: an owner of the GitHub organisation contoso, with your own token (gh auth token; scopes repo, workflow and admin:org: gh auth refresh -h github.com -s workflow,admin:org).' \
    && out_has gh-all 'That was the plan. Read it, then run the same command with --apply.' && out_has gh-all 'Next: instance.sh bootstrap <env> --apply in every environment' && echo y)" = y
check "github all: GITHUB_TOKEN only in the CLI's environment; az only to read the bootstraps, no gh, no git" \
  test "$(gh_from)|$(no_token_logged && echo clean)|$(az_lacks '^(role|lock|keyvault|account)|what-if|create|delete' && echo reads)$(grep -c . "$fake/gh.log")$(grep -c '^git ' "$fake/git.log")" = "env|clean|reads00"
check "github all: no bootstrap yet: the environments phase gets no --identities, the others never" \
  test "$(grep -c -- '--identities' "$fake/github.log")" = 0
gh_reset bootstrap-contoso-prod bootstrap-contoso-nonprod
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-all-ids github all
check "github all: the environments phase gets each bootstrapped environment's outputs, no other phase any" \
  test "$(grep -cE -- '--phase environments .*--identities prod=[^ ]+/bootstrap-prod\.json --identities nonprod=[^ ]+/bootstrap-nonprod\.json|--phase environments .*--identities nonprod=[^ ]+/bootstrap-nonprod\.json --identities prod=[^ ]+/bootstrap-prod\.json' "$fake/github.log")|$(grep -v -- '--phase environments' "$fake/github.log" | grep -c -- '--identities')|$(cat "$tmp/gh-all-ids.rc")" = "1|0|0"
gh_reset bootstrap-contoso-prod
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-env-one --apply github environments
check "github environments: only the bootstrapped environment's outputs (none for nonprod, with a note); applied" \
  test "$(gh_phases)|$(grep -cE -- '--identities prod=[^ ]+/bootstrap-prod\.json' "$fake/github.log")|$(grep -c -- '--identities nonprod' "$fake/github.log")|$(out_has gh-env-one 'Note: no bootstrap of nonprod yet (bootstrap-contoso-nonprod): not passed on.' && echo y)|$(cat "$tmp/gh-env-one.rc")" = "apply environments|1|0|y|0"
gh_reset
TEST_GH_TOKEN=$GH_TOKEN_ENV SAF_FAKE_GH_RC_TEAMS=1 run gh-apply --apply github all
check "github all --apply: the five phases applied; a blocked phase (exit 1) doesn't stop the others and is the result" \
  test "$(gh_phases)|$(cat "$tmp/gh-apply.rc")" = "apply organization,apply teams,apply core,apply config,apply environments|1"
check "github all --apply: no plan hint" test "$(grep -c 'That was the plan' "$tmp/gh-apply.out")" = 0
gh_reset
TEST_GH_TOKEN=$GH_TOKEN_ENV SAF_FAKE_GH_RC_CORE=2 run gh-stop github all
check "github all: a phase failing with exit 2 stops the rest (exit 1)" \
  test "$(gh_phases)|$(out_has gh-stop 'platform github bootstrap plan --phase core failed (exit 2).' && echo y)|$(cat "$tmp/gh-stop.rc")" = "plan organization,plan teams,plan core|y|1"
gh_reset
SAF_FAKE_GH_LOGGED_IN=1 run gh-cli github organization
check "github without GITHUB_TOKEN: the token of gh auth token for the instance's host, never on a command line; one phase" \
  test "$(cat "$fake/gh.log")|$(gh_from)|$(gh_phases)|$(no_token_logged && echo clean)|$(cat "$tmp/gh-cli.rc")" = "gh auth token --hostname github.com|cli|plan organization|clean|0"
check "github organization: the next-step hint only after all and config" test "$(grep -c 'Next: instance.sh bootstrap <env>' "$tmp/gh-cli.out")" = 0
gh_reset
run gh-none github teams
check "github without any token: exit 1, how to log in; nothing run" \
  test "$(out_has gh-none 'no GitHub token: gh auth login --hostname github.com (scopes repo, workflow and admin:org), or export GITHUB_TOKEN.' && echo y)|$(grep -c . "$fake/github.log")|$(cat "$tmp/gh-none.rc")" = "y|0|1"
gh_reset
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-bad github everything
check "github with an unknown phase: exit 2" test "$(grep -c . "$fake/github.log")|$(cat "$tmp/gh-bad.rc")" = "0|2"
TEST_GH_TOKEN=$GH_TOKEN_ENV run ado-on-gh ado all
check "ado on a GitHub instance: exit 1, run instance.sh github; no Azure DevOps or az call" \
  test "$(out_has ado-on-gh 'not azureDevOps: instance.sh ado is for instances on Azure DevOps; on GitHub run instance.sh github' && echo y)|$(grep -c '^ado bootstrap' "$fake/platform.log")|$(grep -c . "$fake/az.log")|$(cat "$tmp/ado-on-gh.rc")" = "y|0|0|1"
reset
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-on-ado github all
check "github on an Azure DevOps instance: exit 1, run instance.sh ado; nothing run" \
  test "$(out_has gh-on-ado 'not github: instance.sh'"'"'s GitHub steps are for instances on GitHub' && echo y)|$(grep -c . "$fake/github.log")|$(cat "$tmp/gh-on-ado.rc")" = "y|0|1"

# status on GitHub (ADR-0072 with ADR-0081): the five phases read with platform github bootstrap plan, its own steps.
gh_reset bootstrap-contoso-prod
TEST_GH_TOKEN=$GH_TOKEN_ENV STDOUT_ONLY=1 run gh-status status --format json
check "status on GitHub: platform github bootstrap plan of the five phases, nothing applied, no Azure DevOps; exit 0" \
  test "$(gh_phases)|$(gh_from)|$(grep -c '^ado bootstrap' "$fake/platform.log")|$(no_token_logged && echo clean)|$(cat "$tmp/gh-status.rc")" = "plan organization,plan teams,plan core,plan config,plan environments|env|0|clean|0"
check "status on GitHub: the environments phase gets the bootstrapped environment's outputs, the other phases none" \
  test "$(grep -cE -- '^github bootstrap plan --phase environments .*--identities prod=[^ ]+ ' "$fake/github.log")|$(grep -v -- '--phase environments' "$fake/github.log" | grep -c -- '--identities')|$(grep -c -- '--identities nonprod' "$fake/github.log")" = "1|0|0"
check "status on GitHub: the plan of a GitHub instance (B33 to B39 in it, B09 and B18 not)" \
  test "$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const ids = j.steps.map((s) => s.id);
console.log(["B33", "B34", "B35", "B36", "B37", "B38", "B39"].every((i) => ids.includes(i)) && !ids.includes("B09") && !ids.includes("B18") ? "y" : ids.join(","))' "$tmp/gh-status.out")" = y

# bootstrap on GitHub (ADR-0081 section 6): the organisation's and platform-config's IDs for the federation of core's
# platform workflow.
gh_reset bootstrap-contoso-prod bootstrap-contoso-nonprod
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-boot bootstrap nonprod
check "bootstrap on GitHub: platform github bootstrap plan --phase config reads the IDs, --github passed to the inputs; exit 0" \
  test "$(gh_phases)|$(grep -cE '^instance inputs bootstrap --instance \./instance\.yaml --env nonprod --pass 1 --outputs prod=[^ ]+ --github [^ ]+/github-ids\.json token=$' "$fake/platform.log")|$(out_has gh-boot "The provisioning identity gets the federated credentials of core's platform workflow from contoso-platform-config (ADR-0081 section 6)." && echo y)|$(cat "$tmp/gh-boot.rc")" = "plan config|1|y|0"
check "bootstrap on GitHub: SAF_INSTANCE_JSON's githubFederation names the organisation's and platform-config's IDs" \
  test "$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const f = j.githubFederation || {};
console.log([f.issuer, f.organization, f.ownerId, f.platformConfig, f.platformConfigId].join(" "))' "$fake/inputs-bootstrap-contoso-nonprod-what-if.json")" = "https://token.actions.githubusercontent.com contoso 100000001 contoso-platform-config 200000002"
check "bootstrap on GitHub: the GitHub token only in the CLI's environment" \
  test "$(gh_from)|$(no_token_logged && echo clean)" = "env|clean"
gh_reset bootstrap-contoso-prod bootstrap-contoso-nonprod
TEST_GH_TOKEN=$GH_TOKEN_ENV SAF_FAKE_GH_NO_CONFIG=1 run gh-boot-noconfig bootstrap nonprod
check "bootstrap on GitHub before platform-config: no --github, a note, the preview runs; exit 0" \
  test "$(grep -c -- '--github' "$fake/platform.log")|$(out_has gh-boot-noconfig "Note: contoso-platform-config doesn't exist yet: this bootstrap runs without the federated credentials of core's platform workflow; a run after instance.sh github config --apply adds them." && echo y)|$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).githubFederation)' "$fake/inputs-bootstrap-contoso-nonprod-what-if.json")|$(cat "$tmp/gh-boot-noconfig.rc")" = "0|y|null|0"
gh_reset bootstrap-contoso-prod bootstrap-contoso-nonprod
run gh-boot-notoken bootstrap nonprod
check "bootstrap on GitHub without a GitHub token: no GitHub call, a note, the preview runs; exit 0" \
  test "$(grep -c . "$fake/github.log")|$(out_has gh-boot-notoken 'Note: no GitHub token (gh auth login --hostname github.com, or export GITHUB_TOKEN): this bootstrap runs without the federated credentials' && echo y)|$(cat "$tmp/gh-boot-notoken.rc")" = "0|y|0"
reset bootstrap-contoso-prod bootstrap-contoso-nonprod
TEST_GH_TOKEN=$GH_TOKEN_ENV run ado-boot bootstrap nonprod
check "bootstrap on Azure DevOps: no GitHub call, no --github" \
  test "$(grep -c . "$fake/github.log")|$(grep -c -- '--github' "$fake/platform.log")|$(cat "$tmp/ado-boot.rc")" = "0|0|0"

# core on GitHub: <prefix>-core in the organisation.
gh_reset
make_release v0.1.0
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-plan core
check "core on GitHub: needs an owner; the release's checks, then the plan of phase core and what would be pushed; exit 0" \
  test "$(out_has gh-core-plan 'Needs: an owner of the GitHub organisation contoso, with your own token (gh auth token; scopes repo, workflow and admin:org): only an owner creates a release tag in contoso-core (the ruleset contoso-core-tag-creation)' \
    && out_has gh-core-plan "ok     the mirror commit's 4 files are exactly the pipelines list" \
    && out_has gh-core-plan "Plan: create the repository contoso-core, then its Actions access, the platform team's read and the rulesets contoso-core-tags (every tag: no deletion, update or force push, no bypass) and contoso-core-tag-creation (only an organisation owner creates a tag), then push $RELEASES's main as refs/heads/main (fast-forward only) and the mirror commit $release_commit as refs/tags/v0.1.0, never forced." \
    && echo y)|$(cat "$tmp/gh-core-plan.rc")" = "y|0"
check "core plan on GitHub: platform github bootstrap plan --phase core only, nothing created or pushed, no Azure DevOps" \
  test "$(gh_phases)|$(git_pushes)|$([ -d "$fake/github/contoso/contoso-core.git" ] || echo none)|$(grep -c '^ado ' "$fake/platform.log")|$(grep -c 'get-access-token' "$fake/az.log")" = "plan core||none|0|0"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-apply --apply core
check "core --apply on GitHub: phase core applied once, before the pushes of main and the tag, none after; exit 0" \
  test "$(gh_phases)|$(gh_pushes_after_apply && echo ordered)|$(cat "$tmp/gh-core-apply.rc")" = "plan core,plan core,apply core|ordered|0"
check "core --apply on GitHub: contoso-core's tag is the mirror commit, its main the releases repository's main" \
  test "$(gh_core_ref refs/tags/v0.1.0) $(gh_core_ref refs/heads/main)" = "$release_commit $release_main"
check "core --apply on GitHub: main fast-forward only and the tag, never forced" \
  test "$(git_pushes | sed -E 's/ header=.*//; s#^git -C [^ ]+ push --quiet ##' | paste -sd '|' -)" = "$GH_CORE refs/heads/main:refs/heads/main|$GH_CORE $release_commit:refs/tags/v0.1.0"
check "core --apply on GitHub: the token as x-access-token's password in a header for https://github.com/ only (two pushes, one ls-remote), never on a command line" \
  test "$(grep -c "$GH_CORE.* header=basic-x-access-token key=http.https://github.com/.extraheader$" "$fake/git.log")|$(no_token_logged && echo clean)" = "3|clean"
check "core --apply on GitHub: the releases repository never gets the token" \
  test -z "$(grep "$RELEASES" "$fake/git.log" | grep -v 'header=no key=$' || true)"
check "core --apply on GitHub: says the rulesets protect the tag, never a deny" \
  test "$(out_has gh-core-apply "contoso-core has refs/tags/v0.1.0 at $release_commit; the ruleset contoso-core-tags keeps it from being moved or deleted, and contoso-core-tag-creation keeps anyone but an owner from creating another tag." && echo y)|$(grep -ci 'force push denied\|deny' "$tmp/gh-core-apply.out")" = "y|0"
: > "$fake/git.log"
: > "$fake/github.log"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-again --apply core
check "core again on GitHub: the repository read (ls-remote with the header), the tag at the release's commit, nothing to push; phase core applied; exit 0" \
  test "$(out_has gh-core-again 'contoso-core has the tag v0.1.0 at the release'"'"'s mirror commit: nothing to push.' && echo y)|$(git_pushes)|$(grep -c "^git ls-remote $GH_CORE header=basic-x-access-token" "$fake/git.log")|$(gh_phases)|$(cat "$tmp/gh-core-again.rc")" = "y||1|plan core,apply core|0"

gh_reset
make_release v0.1.0
fgit init --quiet --bare "$fake/github/contoso/contoso-core.git"
fgit -C "$tmp/release-src" push --quiet "$fake/github/contoso/contoso-core.git" "main:refs/tags/v0.1.0"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-moved --apply core
check "core on GitHub: the tag at another commit is an incident: exit 2, nothing pushed or applied" \
  test "$(out_has gh-core-moved "contoso-core has the tag v0.1.0 at $release_main, not at the release's mirror commit $release_commit." && out_has gh-core-moved 'A moved or foreign tag is an incident' && echo y)|$(git_pushes)|$(gh_phases)|$(cat "$tmp/gh-core-moved.rc")" = "y||plan core|2"
check "core on GitHub: the foreign tag stays as it is" test "$(gh_core_ref refs/tags/v0.1.0)" = "$release_main"
# core's other tags against the releases repository's (ADR-0081): a tag planted before the ruleset
# <prefix>-core-tag-creation existed, or the next release's tag created in advance, is a warning that names the tag and
# both commits; nothing is changed or stopped.
gh_stray_setup() {
  gh_reset
  make_release v0.1.0
  fgit init --quiet --bare "$fake/github/contoso/contoso-core.git"
  # The releases repository has v0.0.9 at its own main; core has it at the mirror commit, and v0.9.0 the releases repository lacks.
  fgit -C "$fake/github/contoso/simple-apps-foundry-releases.git" tag v0.0.9 "$release_main"
  fgit -C "$tmp/release-src" push --quiet "$fake/github/contoso/contoso-core.git" \
    "HEAD:refs/tags/v0.1.0" "HEAD:refs/tags/v0.9.0" "HEAD:refs/tags/v0.0.9"
}
gh_stray_setup
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-stray core
check "core plan on GitHub: a tag of core the releases repository lacks, and one at another commit, are warnings naming the tag and both commits; exit 0, nothing pushed" \
  test "$(out_has gh-core-stray "warn   contoso-core has the tag v0.9.0 at $release_commit, which $RELEASES doesn't have: it is not a release of this core." \
    && out_has gh-core-stray "warn   contoso-core has the tag v0.0.9 at $release_commit, but $RELEASES has it at $release_main: it is not that release." \
    && out_has gh-core-stray 'run no workflow on it. Nothing was changed.' && echo y)|$(grep -c '^warn   contoso-core has the tag' "$tmp/gh-core-stray.out")|$(git_pushes)|$(gh_phases)|$(cat "$tmp/gh-core-stray.rc")" = "y|2||plan core|0"
check "core plan on GitHub: the coreVersion tag is the exit 2 check, never a warning of its own; the releases repository's tags are read anonymously" \
  test "$(grep -c '^warn .*the tag v0.1.0 ' "$tmp/gh-core-stray.out" || true)|$(grep -c "^git -c credential.helper= ls-remote $RELEASES.git refs/tags/\\* header=no key=$" "$fake/git.log")" = "0|1"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-stray-apply --apply core
check "core --apply on GitHub: the same warnings, phase core applied, the tags untouched; exit 0" \
  test "$(grep -c '^warn   contoso-core has the tag' "$tmp/gh-core-stray-apply.out")|$(gh_phases)|$(git_pushes)|$(gh_core_ref refs/tags/v0.9.0) $(gh_core_ref refs/tags/v0.0.9)|$(cat "$tmp/gh-core-stray-apply.rc")" = "2|plan core,plan core,apply core||$release_commit $release_commit|0"
# An annotated tag is compared by the commit it peels to: the same release, no warning.
gh_reset
make_release v0.1.0
fgit init --quiet --bare "$fake/github/contoso/contoso-core.git"
fgit -C "$fake/github/contoso/simple-apps-foundry-releases.git" tag -a -m annotated v0.0.8 "$release_commit"
fgit -C "$tmp/release-src" push --quiet "$fake/github/contoso/contoso-core.git" "HEAD:refs/tags/v0.1.0" "HEAD:refs/tags/v0.0.8"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-annotated core
check "core on GitHub: an annotated tag of the releases repository and the same commit in core is no warning" \
  test "$(grep -c '^warn   contoso-core has the tag' "$tmp/gh-core-annotated.out")|$(cat "$tmp/gh-core-annotated.rc")" = "0|0"
# A repository without a tag but v0.1.0 (the usual state): no warning either.
gh_reset
make_release v0.1.0
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-clean --apply core
check "core --apply on GitHub: a new core has no stray tag to warn about" \
  test "$(grep -c '^warn   contoso-core has the tag' "$tmp/gh-core-clean.out")|$(cat "$tmp/gh-core-clean.rc")" = "0|0"

# A tag push that the organisation's rules refuse (a token that isn't an owner's, or an owner's bypass that doesn't work) is
# said as such, next to the race: the repository here refuses every new tag, as <prefix>-core-tag-creation does.
gh_reset
make_release v0.1.0
fgit init --quiet --bare "$fake/github/contoso/contoso-core.git"
# shellcheck disable=SC2016 # the hook is a script of its own: $ref is for the hook's shell, not this one
printf '#!/bin/sh\nwhile read -r old new ref; do case "$ref" in refs/tags/*) echo "remote: error: GH013: Repository rule violations found" >&2; exit 1 ;; esac; done\n' > "$fake/github/contoso/contoso-core.git/hooks/pre-receive"
chmod +x "$fake/github/contoso/contoso-core.git/hooks/pre-receive"
TEST_GH_TOKEN=$GH_TOKEN_ENV run gh-core-refused --apply core
check "core --apply on GitHub: a refused tag push names the creation ruleset, a token that isn't an owner's and GH-33, besides a race; exit 1" \
  test "$(out_has gh-core-refused "could not push the tag v0.1.0 to $GH_CORE" && out_has gh-core-refused 'If someone pushed it meanwhile, run instance.sh core again' \
    && out_has gh-core-refused "If contoso-core-tag-creation refused it, the token isn't an organisation owner's" && out_has gh-core-refused 'GH-33' && echo y)|$(gh_core_ref refs/tags/v0.1.0)|$(cat "$tmp/gh-core-refused.rc")" = "y||1"
gh_reset
make_release v0.1.0
TEST_GH_TOKEN=$GH_TOKEN_ENV SAF_FAKE_GH_RC_CORE=1 run gh-core-blocked --apply core
# A failed row, such as a write of <prefix>-core-tag-creation that GitHub refuses, is exit 1 of the phase: no tag is created while creation isn't restricted.
check "core --apply on GitHub: a blocked or failed phase core (its rulesets included) pushes nothing (exit 1)" \
  test "$(out_has gh-core-blocked 'platform github bootstrap apply --phase core failed (exit 1): nothing pushed.' && echo y)|$(git_pushes)|$(cat "$tmp/gh-core-blocked.rc")" = "y||1"

# --- 15. the GitHub Apps' keys (ADR-0081 section 6) ---------------------------------------------------
GA_SCOPE=/subscriptions/$PROD
GA_ID=$GA_SCOPE/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-0000000000f1
# ga_reset: a GitHub instance whose host bootstrap has the App keys' vault (the ADO fixture plus githubAppKeys).
ga_reset() {
  gh_reset bootstrap-contoso-prod
  node -e 'const fs = require("fs"), f = process.argv[1], o = JSON.parse(fs.readFileSync(f, "utf8"));
o.githubAppKeys = { type: "Object", value: { vaultName: "kvcontosoghaauvvxs", vaultUri: "https://kvcontosoghaauvvxs.vault.azure.net/", signers: false } };
fs.writeFileSync(f, JSON.stringify(o, null, 2));' "$fake/deployments/bootstrap-contoso-prod.json"
  : > "$fake/kv-officer.log"
  : > "$fake/sleep.log"
}
# no_vault_token_logged: the vault token in no log of the fakes (command lines of az, platform and git).
no_vault_token_logged() { ! grep -q 'fake-vault-token' "$fake/az.log" "$fake/platform.log" "$fake/git.log" "$fake/github.log"; }
# ga_order: the az calls (and the platform ones the fake writes there) of github-apps in this order.
ga_order() {
  order '^role assignment list --assignee 00000000-0000-0000-0000-0000000000aa --role Key Vault Crypto Officer' "^role assignment create .*--scope $GA_SCOPE " \
    '^keyvault key list --vault-name kvcontosoghaauvvxs' '^account get-access-token --resource https://vault.azure.net' \
    '^platform github apps create --organization contoso --prefix contoso --vault-uri https://kvcontosoghaauvvxs.vault.azure.net/ --host github.com ' \
    '^platform instance sync --github-apps$' "^role assignment delete --ids $GA_ID "
}

ga_reset
run ga-plan github-apps
check "github-apps: the plan names the temporary role at the subscription, the clicks, the sync and the next step; exit 0" \
  test "$(out_has ga-plan 'Needs: Owner of the portal host'"'"'s subscription '"$PROD"' (Key Vault Crypto Officer for you there while the Apps are created, removed at the end) and an owner of the GitHub organisation contoso' \
    && out_has ga-plan "  1. Key Vault Crypto Officer for you at $GA_SCOPE, for this run only: the vault kvcontosoghaauvvxs is in the identities group under its ReadOnly lock" \
    && out_has ga-plan 'click Create, then Install, for contoso-contoso-automation and contoso-contoso-portal' \
    && out_has ga-plan 'run instance.sh bootstrap prod --remove-lock --apply: it gives each key its one signer.' \
    && out_has ga-plan 'That was the plan.' && echo y)|$(cat "$tmp/ga-plan.rc")" = "y|0"
check "github-apps plan: only the host's bootstrap read; no role, no key, no token, no App, instance.yaml unchanged" \
  test "$(grep -vcxF "$show_host" "$fake/az.log")|$(grep -c . "$fake/kv-officer.log")|$(cmp -s "$tmp/cwd/instance.yaml" "$repo/config/examples/instance.github.example.yaml" && echo same)" = "0|0|same"

ga_reset
SAF_FAKE_KV_DENIED=2 run ga-apply --apply github-apps
check "github-apps --apply: role list, the role at the host's subscription, the key list, the vault token, apps create, sync, the role removed; exit 0" \
  test "$(ga_order && echo ordered)|$(cat "$tmp/ga-apply.rc")" = "ordered|0"
check "github-apps --apply: Key Vault Crypto Officer created for the person at /subscriptions/<host> (never the vault) and deleted" \
  test "$(paste -sd '|' "$fake/kv-officer.log")" = "create 00000000-0000-0000-0000-0000000000aa $GA_SCOPE|delete $GA_ID"
check "github-apps --apply: the key list retried until the role arrives (two refusals, two waits)" \
  test "$(cat "$fake/kv-list-tries")|$(grep -c '^sleep 10$' "$fake/sleep.log")" = "3|2"
check "github-apps --apply: the vault token only in the CLI's environment, never on a command line" \
  test "$(grep -c 'vault_token=set$' "$fake/az.log")|$(no_vault_token_logged && echo clean)" = "1|clean"
check "github-apps --apply: instance.yaml has both Apps' new IDs, the rest of the file as it was" \
  test "$(node -e 'const y = require(process.argv[1]).parse(require("fs").readFileSync(process.argv[2], "utf8")); const a = y.scm.github.apps; console.log([a.automation.appId, a.automation.clientId, a.portal.appId, a.portal.clientId].join(","))' "$repo/tools/platform-cli/node_modules/yaml/dist/index.js" "$tmp/cwd/instance.yaml")|$(diff "$repo/config/examples/instance.github.example.yaml" "$tmp/cwd/instance.yaml" | grep -c '^[<>]')" = "3000001,Iv23liCCCCCCCCCCCCCC,3000002,Iv23liDDDDDDDDDDDDDD|8"
check "github-apps --apply: says to commit instance.yaml, then the bootstrap gives the signers" \
  out_has ga-apply 'Next: commit ./instance.yaml through a pull request into contoso-platform-config, then instance.sh bootstrap prod --remove-lock --apply: it gives each key its one signer'

ga_reset
SAF_FAKE_APPS_RC=2 run ga-fail --apply github-apps
check "github-apps --apply: apps create failing: exit 1, nothing written, no sync, the temporary role still removed" \
  test "$(out_has ga-fail 'platform github apps create finished without both Apps (exit 2): nothing written to ./instance.yaml.' && echo y)|$(grep -c '^platform instance sync' "$fake/az.log")|$(paste -sd '|' "$fake/kv-officer.log")|$(cmp -s "$tmp/cwd/instance.yaml" "$repo/config/examples/instance.github.example.yaml" && echo same)|$(cat "$tmp/ga-fail.rc")" = "y|0|create 00000000-0000-0000-0000-0000000000aa $GA_SCOPE|delete $GA_ID|same|1"

ga_reset
SAF_FAKE_APPS_RC=1 run ga-partly --apply github-apps
check "github-apps --apply: an App not installed yet is said, both IDs still synced; exit 0" \
  test "$(out_has ga-partly 'Not every App is installed yet' && echo y)|$(grep -c '^platform instance sync --github-apps$' "$fake/az.log")|$(cat "$tmp/ga-partly.rc")" = "y|1|0"

ga_reset
echo "$GA_SCOPE/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-0000000000e9" > "$fake/kv-officer-existing"
run ga-held --apply github-apps
check "github-apps --apply: a Key Vault Crypto Officer the person holds already is used and never removed" \
  test "$(out_has ga-held 'You hold Key Vault Crypto Officer at '"$GA_SCOPE"' already: used, and kept.' && echo y)|$(grep -c . "$fake/kv-officer.log")|$(cat "$tmp/ga-held.rc")" = "y|0|0"

gh_reset bootstrap-contoso-prod
run ga-nokeys --apply github-apps
check "github-apps: a host bootstrap without the App keys' vault: exit 1, run the bootstrap first; no role" \
  test "$(out_has ga-nokeys 'the bootstrap of prod has no githubAppKeys (the App keys'"'"' vault): run instance.sh bootstrap prod --apply first, with this core version.' && echo y)|$(grep -c . "$fake/kv-officer.log" 2> /dev/null || echo 0)|$(cat "$tmp/ga-nokeys.rc")" = "y|0|1"
reset bootstrap-contoso-prod
run ga-ado --apply github-apps
check "github-apps on an Azure DevOps instance: exit 1, before any Azure call" \
  test "$(out_has ga-ado 'not github: instance.sh'"'"'s GitHub steps are for instances on GitHub' && echo y)|$(grep -c . "$fake/az.log")|$(cat "$tmp/ga-ado.rc")" = "y|0|1"
gh_reset bootstrap-contoso-prod lock
run ga-lock --apply bootstrap prod
check "bootstrap on a GitHub instance, locked: a re-run takes --remove-lock, never --pass 2" \
  test "$(out_has ga-lock 'a re-run takes --remove-lock (a GitHub instance'"'"'s bootstrap has no pass 2).' && echo y)|$(grep -c 'pass 2' "$tmp/ga-lock.out")|$(cat "$tmp/ga-lock.rc")" = "y|1|1"

# --- 16. the role convention and the platform environment (ADR-0084) ---------------------------------
# config/examples/instance.platform.example.yaml: the platform environment (subscription A001) and the app environments
# nonprod and prod (B001), each with azureNames role. A new environment takes the role convention; one that has no
# bootstrap record is refused without it, and one with a legacy record is refused with it; the Entra records groups that
# exist in the host's subscription are kept in the bootstrap's list.
PLATFORM_SUB=$NONPROD
APPS_SUB=$PROD
role_reset() {
  reset "$@"
  cp "$repo/config/examples/instance.platform.example.yaml" "$tmp/cwd/instance.yaml"
}
# json_field <file> <js expression of j>: the value, as JSON
json_field() { node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(JSON.stringify(eval(process.argv[2])))' "$1" "$2"; }

role_reset
run role-host bootstrap platform
check "role convention: bootstrap platform prints the names the environment gets" \
  out_has role-host "Azure names of platform: convention role, role platform, token prod: group rg-contoso-platform-prod, identities group rg-contoso-identities-platform-prod, bootstrap record bootstrap-contoso-platform-prod."
# The platform environment is never legacy (ADR-0084 section 2), so it has no legacy record to look for.
check "role convention: bootstrap platform: what-if in the platform environment's subscription under the role record, no legacy record read" \
  test "$(az_lacks 'deployment sub show .*--name bootstrap-contoso-platform --query' \
    && az_has "deployment sub what-if --subscription $PLATFORM_SUB --name bootstrap-contoso-platform-prod --location westeurope --parameters $params/bootstrap.bicepparam" && echo y)$(cat "$tmp/role-host.rc")" = y0
check "role convention: bootstrap platform: SAF_INSTANCE_JSON has the naming input, no apps there, a records group per app environment" \
  test "$(json_field "$fake/inputs-bootstrap-contoso-platform-prod-what-if.json" '[j.environmentName, j.environmentNaming, j.hostsApps, j.instanceIdentities, j.entraEnvironments]')" = '["platform",{"convention":"role","role":"platform","token":"prod"},false,true,["nonprod","prod"]]'
check "role convention: bootstrap platform: SAF_INSTANCE_JSON is examples/contoso-platform.bootstrap.json" \
  json_equal "$fake/inputs-bootstrap-contoso-platform-prod-what-if.json" "$examples/contoso-platform.bootstrap.json"

# The host's subscription has records groups already: rg-contoso-entra-prod (an app environment's), -qa (an environment that
# is gone), and two names that are none (too long, the group of the instance's registrations).
role_reset
mkdir -p "$fake/groups"
printf 'rg-contoso-entra-prod\nrg-contoso-entra-qa\nrg-contoso-entra-toolongname9\nrg-contoso-entra\n' > "$fake/groups/$PLATFORM_SUB"
run role-groups bootstrap platform
check "bootstrap of the host: the Entra records groups that exist are listed and passed on (--existing-records-group), the list never shrinks" \
  test "$(az_has "group list --subscription $PLATFORM_SUB --query [?starts_with(name, 'rg-contoso-entra-')].name --output tsv" \
    && grep -qE '^instance inputs bootstrap --instance \./instance\.yaml --env platform --pass 1 --existing-records-group prod --existing-records-group qa token=$' "$fake/platform.log" \
    && out_has role-groups "Entra records groups that exist in $PLATFORM_SUB, kept in the bootstrap's list: prod qa." && echo y)$(cat "$tmp/role-groups.rc")" = y0
check "bootstrap of the host: the app environments first, then the group of an environment that is gone; never the platform environment" \
  test "$(json_field "$fake/inputs-bootstrap-contoso-platform-prod-what-if.json" 'j.entraEnvironments')" = '["nonprod","prod","qa"]'

role_reset bootstrap-contoso-platform-prod
run role-np bootstrap nonprod
check "role convention: a new app environment: the host's outputs read, what-if under bootstrap-<prefix>-apps-<token> in its own subscription" \
  test "$(az_has "deployment sub what-if --subscription $APPS_SUB --name bootstrap-contoso-apps-nonprod --location westeurope --parameters $params/bootstrap.bicepparam" \
    && out_has role-np "Azure names of nonprod: convention role, role apps, token nonprod: group rg-contoso-apps-nonprod, identities group rg-contoso-identities-apps-nonprod, bootstrap record bootstrap-contoso-apps-nonprod." \
    && echo y)$(cat "$tmp/role-np.rc")" = y0
check "role convention: a new app environment: hosts apps, no instance identities, no records groups, and no group listed" \
  test "$(json_field "$fake/inputs-bootstrap-contoso-apps-nonprod-what-if.json" '[j.environmentNaming, j.hostsApps, j.instanceIdentities, j.entraEnvironments]')|$(az_lacks 'group list' && echo y)" = '[{"convention":"role","role":"apps","token":"nonprod"},true,false,[]]|y'

# A role-convention environment whose legacy bootstrap record exists: refused, nothing deployed (section 2).
role_reset bootstrap-contoso-platform-prod bootstrap-contoso-nonprod
run role-legacy bootstrap nonprod
check "role convention with a legacy bootstrap record bootstrap-contoso-nonprod: exit 1, nothing deployed" \
  test "$(out_has role-legacy 'environment nonprod has the role convention, but subscription '"$APPS_SUB"' holds the bootstrap record bootstrap-contoso-nonprod' \
    && az_lacks 'what-if|create' && echo y)$(cat "$tmp/role-legacy.rc")" = y1
run role-legacy-apply --apply bootstrap nonprod
check "role convention with a legacy bootstrap record, --apply: refused the same way, no lock read, nothing deployed" \
  test "$(az_lacks 'what-if|create|^lock ' && echo y)$(cat "$tmp/role-legacy-apply.rc")" = y1

# A legacy environment (no azureNames) that isn't bootstrapped: refused, the role convention named; one that is, re-run.
reset
run legacy-new bootstrap nonprod
check "a new environment without azureNames: exit 1, says to add the role convention, nothing deployed" \
  test "$(out_has legacy-new 'environment nonprod has no azureNames (the legacy convention) and is not bootstrapped yet (no record bootstrap-contoso-nonprod in subscription '"$NONPROD"')' \
    && out_has legacy-new 'A new environment takes the role convention (ADR-0084 section 2)' && az_lacks 'what-if|create' && echo y)$(cat "$tmp/legacy-new.rc")" = y1
reset bootstrap-contoso-prod bootstrap-contoso-nonprod
run legacy-rerun bootstrap nonprod
check "an environment without azureNames that is bootstrapped: re-run as before, its legacy names printed" \
  test "$(out_has legacy-rerun 'Azure names of nonprod: convention legacy, role apps, token nonprod: group rg-contoso-platform-nonprod, identities group rg-contoso-identities-nonprod, bootstrap record bootstrap-contoso-nonprod.' \
    && az_has "deployment sub what-if --subscription $NONPROD --name bootstrap-contoso-nonprod --location westeurope --parameters $params/bootstrap.bicepparam" && echo y)$(cat "$tmp/legacy-rerun.rc")" = y0
check "bootstrap of a legacy environment that isn't the host: no resource group listed" \
  test "$(az_lacks 'group list' && echo y)" = y
run legacy-host bootstrap prod
check "bootstrap of a legacy host: the groups listed in its subscription, none kept: its list is its environments" \
  test "$(az_has "group list --subscription $PROD --query [?starts_with(name, 'rg-contoso-entra-')].name --output tsv" && json_field "$fake/inputs-bootstrap-contoso-prod-what-if.json" 'j.entraEnvironments')" = '["nonprod","prod"]'

# A refused naming.prefix (ADR-0084 section 4): refused before the first bootstrap of the instance; once an environment is
# bootstrapped (the host's record exists) it is only a warning of validation, and the bootstrap runs.
role_reset
sed -i 's/^  prefix: contoso /  prefix: portal  /' "$tmp/cwd/instance.yaml"
# A CLI that rejects the refused prefix outright (before W2 of ADR-0084: its validation warns only, instance.sh refuses) never
# reaches instance.sh's own check: the cases are skipped there, and run in full once that validation is in.
if (cd "$tmp/cwd" && node "$cli" instance facts --instance ./instance.yaml > /dev/null 2>&1); then
  run prefix-new bootstrap platform
  check "a refused prefix before the first bootstrap: exit 1, the word and the way out named, nothing deployed" \
    test "$(out_has prefix-new 'naming.prefix portal is one of the words the platform' && out_has prefix-new 'choose another prefix in instance.yaml now' \
      && az_lacks 'what-if|create' && echo y)$(cat "$tmp/prefix-new.rc")" = y1
  role_reset bootstrap-portal-platform-prod
  sed -i 's/^  prefix: contoso /  prefix: portal  /' "$tmp/cwd/instance.yaml"
  run prefix-running bootstrap platform
  check "a refused prefix of an instance whose host is bootstrapped: not refused, the bootstrap runs" \
    test "$(! out_has prefix-running 'is one of the words the platform' && az_has "deployment sub what-if --subscription $PLATFORM_SUB --name bootstrap-portal-platform-prod --location westeurope --parameters $params/bootstrap.bicepparam" && echo y)$(cat "$tmp/prefix-running.rc")" = y0
else
  printf 'skip  a refused prefix: this CLI rejects it in validation (the cases need the validation of ADR-0084 W2)\n'
fi

# dns: the platform's default group rg-<prefix>-dns, nothing said when that is the group.
role_reset
run role-dns dns
check "dns: a missing group named as the platform proposes (rg-contoso-dns): no note" \
  test "$(out_has role-dns 'plan   create the resource group rg-contoso-dns in subscription '"$DNS_SUB"' (westeurope' && ! out_has role-dns 'the platform proposes' && echo y)$(cat "$tmp/role-dns.rc")" = y0

reset
check "no az call outside the fake's list, in any case" test ! -s "$tmp/unexpected.all"

if [ "$failures" -gt 0 ]; then
  printf 'check-instance-sh: %s failure(s)\n' "$failures"
  exit 1
fi
printf 'check-instance-sh: all checks passed\n'
