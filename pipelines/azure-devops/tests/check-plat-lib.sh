#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2317,SC2329 # the case code is passed as text, expanded by the case's own shell; helpers are check's arguments
# check-plat-lib.sh — offline tests of the platform pipeline's shared functions (scripts/platform/plat-lib.sh,
# ADR-0043, ADR-0084). No Azure, no CI system: a throwaway workspace, the built platform CLI on the example
# instances and a fake az.
#
#   1. the sign-in names (ADR-0084 section 7): plat_env_values takes them from `platform pipeline platform-names`,
#      and plat_login_check accepts only the environment's own, on Azure DevOps (the service connection) and on GitHub
#      (the federated credentials). The platform environment's drop the doubled word: sc-platform-provisioning,
#      github-platform, github-platform-plan; an app environment's carry its name. A name of the other shape is
#      refused (the doubled word for the platform environment, the bare word for an app environment), as is another
#      environment's;
#   2. the DNS guard of the portal's records (plat_dns_guard, ADR-0084 section 10): a record set is the platform's
#      when saf-app and saf-env match and saf-instance is absent (from before the mark) or this instance's prefix; any
#      other saf-instance, an empty one included, stops the run, and the message never prints the other prefix;
#   3. plat_legacy_bootstrap_guard (ADR-0084 section 2): a role-convention app environment whose subscription holds
#      the legacy bootstrap record bootstrap-{prefix}-{env} stops the run; without the record, for a legacy
#      environment and for the platform environment nothing is read.
# Needs the platform CLI built (cd tools/platform-cli && npm ci && npm run build).
# Usage: bash pipelines/azure-devops/tests/check-plat-lib.sh (exit 0 = every check passed). SAF_TEST_CI=github reruns
# it under the GitHub shim (tests/ci-env.sh).

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
lib="$repo/pipelines/azure-devops/scripts/platform/plat-lib.sh"
# shellcheck source=ci-env.sh
source "$repo/pipelines/azure-devops/tests/ci-env.sh"
cli_dir="$repo/tools/platform-cli"
[ -f "$cli_dir/dist/src/cli.js" ] || { echo "check-plat-lib: build the platform CLI first (cd tools/platform-cli && npm ci && npm run build)" >&2; exit 2; }
tmp="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$tmp"' EXIT
failures=0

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

# run_case <name> <instance file> <code>: a fresh workspace with the instance as platform-config's instance.yaml and
# the built CLI under core's tools/, plat-lib.sh sourced, then the code; its output in $tmp/<name>/out.log, its exit
# code in $tmp/<name>/rc.
run_case() {
  local ws="$tmp/$1"
  mkdir -p "$ws/ws/s/config" "$ws/ws/s/core/tools" "$ws/tools"
  cp "$2" "$ws/ws/s/config/instance.yaml"
  ln -s "$cli_dir" "$ws/ws/s/core/tools/platform-cli"
  local -a ce
  mapfile -t ce < <(ci_env "$ws/ws" "$ws/tools" 42 "$ws/github-output")
  : > "$ws/github-output"
  set +e
  env -i PATH="$PATH" HOME="$HOME" "${ce[@]}" bash -c "source '$lib'; $3" > "$ws/out.log" 2>&1
  printf '%s' "$?" > "$ws/rc"
  set -e
}
rc_of() { cat "$tmp/$1/rc"; }
log_of() { echo "$tmp/$1/out.log"; }

platform_example="$repo/config/examples/instance.platform.example.yaml"
legacy_example="$repo/config/examples/instance.example.yaml"

# --- 1. the sign-in names ---------------------------------------------------------------------------------------
# What each provider signs in with, per environment: the service connection (Azure DevOps), the plan and the deploy
# credential (GitHub). SAF_SERVICE_CONNECTION is what the workflow or the template passes to the script.
if [ "$SAF_TEST_CI" = github ]; then
  plat_ok=(github-platform github-platform-plan)
  plat_bad=(github-platform-platform github-platform-platform-plan sc-platform-provisioning)
  app_ok=(github-platform-nonprod github-platform-nonprod-plan)
  app_bad=(github-platform github-platform-plan github-platform-prod sc-platform-provisioning-nonprod)
else
  plat_ok=(sc-platform-provisioning)
  plat_bad=(sc-platform-provisioning-platform sc-platform-provisioning-nonprod github-platform)
  app_ok=(sc-platform-provisioning-nonprod)
  app_bad=(sc-platform-provisioning sc-platform-provisioning-prod sc-platform-provisioning-platform)
fi
# The az of a signed-in job: the environment's subscription, any tenant.
login_az='az() { case "$*" in "account show --query id"*) echo "$SUBSCRIPTION" ;; "account show --query tenantId"*) echo 00000000-0000-0000-0000-0000000000aa ;; *) return 1 ;; esac; }'

login_case() { # login_case <label> <env> <subscription> <connection>
  run_case "login-$1" "$platform_example" "$login_az
SAF_ENV_NAME=$2 SUBSCRIPTION=$3 SAF_SERVICE_CONNECTION=$4
plat_env_values
plat_login_check
echo \"LOGIN OK \$plat_connection \$plat_deploy_credential \$plat_plan_credential\""
}
n=0
for c in "${plat_ok[@]}"; do n=$((n + 1)); login_case "platform-ok$n" platform 00000000-0000-0000-0000-00000000a001 "$c"; done
for c in "${plat_bad[@]}"; do n=$((n + 1)); login_case "platform-bad$n" platform 00000000-0000-0000-0000-00000000a001 "$c"; done
for c in "${app_ok[@]}"; do n=$((n + 1)); login_case "app-ok$n" nonprod 00000000-0000-0000-0000-00000000b001 "$c"; done
for c in "${app_bad[@]}"; do n=$((n + 1)); login_case "app-bad$n" nonprod 00000000-0000-0000-0000-00000000b001 "$c"; done
# The login is to another subscription than instance.yaml names.
login_case wrong-subscription platform 00000000-0000-0000-0000-00000000b001 "${plat_ok[0]}"

all_ok() { # all_ok <prefix> <count of names> <first number>: every case of the group ended with the login accepted
  local i
  for ((i = $3; i < $3 + $2; i++)); do
    if [ "$(rc_of "login-$1$i")" != 0 ] || ! grep -q '^LOGIN OK ' "$(log_of "login-$1$i")"; then return 1; fi
  done
}
none_ok() { # none_ok <prefix> <count> <first number>: every case was refused with the template-bug message
  local i
  for ((i = $3; i < $3 + $2; i++)); do
    if [ "$(rc_of "login-$1$i")" != 1 ] || ! grep -q "SAF_SERVICE_CONNECTION is not this environment's sign-in" "$(log_of "login-$1$i")"; then return 1; fi
  done
}
n_pok=${#plat_ok[@]}
n_pbad=${#plat_bad[@]}
n_aok=${#app_ok[@]}
n_abad=${#app_bad[@]}
check "sign-in: the platform environment's own name is accepted (${plat_ok[*]})" all_ok platform-ok "$n_pok" 1
check "sign-in: the platform environment refuses the doubled word, an app environment's name and the other provider's (${plat_bad[*]})" \
  none_ok platform-bad "$n_pbad" "$((n_pok + 1))"
check "sign-in: an app environment's own name is accepted (${app_ok[*]})" all_ok app-ok "$n_aok" "$((n_pok + n_pbad + 1))"
check "sign-in: an app environment refuses the platform environment's name and another environment's (${app_bad[*]})" \
  none_ok app-bad "$n_abad" "$((n_pok + n_pbad + n_aok + 1))"
check "sign-in: the names are the CLI's, and the login to another subscription than instance.yaml names is refused" \
  test "$(rc_of login-wrong-subscription)" = 1 \
  -a "$(grep -c 'logged in to a different subscription than instance.yaml names for platform' "$(log_of login-wrong-subscription)")" = 1
if [ "$SAF_TEST_CI" = github ]; then
  check "sign-in: the platform environment's credentials are github-platform and github-platform-plan" \
    grep -qxF 'LOGIN OK sc-platform-provisioning github-platform github-platform-plan' "$(log_of login-platform-ok1)"
else
  check "sign-in: the platform environment's connection is sc-platform-provisioning, an app environment's sc-platform-provisioning-<env>" \
    test "$(grep -c -x -e 'LOGIN OK sc-platform-provisioning github-platform github-platform-plan' "$(log_of login-platform-ok1)")" = 1 \
    -a "$(grep -c -x 'LOGIN OK sc-platform-provisioning-nonprod github-platform-nonprod github-platform-nonprod-plan' "$(log_of "login-app-ok$((n_pok + n_pbad + 1))")")" = 1
fi

# --- 2. the DNS guard (ADR-0084 section 10) ----------------------------------------------------------------------
# A fake az that returns the record sets of $DNS_DIR (cname.json, txt.json; a missing file is NotFound).
dns_az='az() {
  case "$*" in
    "network dns record-set cname show"*) f="$DNS_DIR/cname.json" ;;
    "network dns record-set txt show"*) f="$DNS_DIR/txt.json" ;;
    *) echo "unexpected az call: $*" >&2; return 1 ;;
  esac
  [ -f "$f" ] || { echo "ERROR: (NotFound) The record set was not found." >&2; return 1; }
  cat "$f"
}'
dns_case() { # dns_case <label> <cname metadata|-> <txt metadata|->: `-` is an absent record set
  local ws="$tmp/dns-$1-files"
  mkdir -p "$ws"
  [ "$2" = - ] || printf '{"name": "portal", "metadata": %s}\n' "$2" > "$ws/cname.json"
  [ "$3" = - ] || printf '{"name": "_dnsauth.portal", "metadata": %s}\n' "$3" > "$ws/txt.json"
  run_case "dns-$1" "$platform_example" "$dns_az
DNS_DIR='$ws'
SAF_ENV_NAME=platform
plat_env_values
printf '%s\n' '{\"frontDoor\": {\"hostName\": \"portal.contoso.com\", \"dnsZoneId\": \"/subscriptions/00000000-0000-0000-0000-00000000d001/resourceGroups/rg-contoso-dns/providers/Microsoft.Network/dnszones/contoso.com\"}}' > \"\$SAF_WORK/inputs.json\"
plat_portal_dns_guard \"\$SAF_WORK/inputs.json\"
echo 'GUARD PASSED'"
}
mine='{"saf-app": "portal", "saf-env": "platform"}'
stamped='{"saf-app": "portal", "SAF-ENV": "platform", "SAF-Instance": "contoso"}'
foreign='{"saf-app": "portal", "saf-env": "platform", "saf-instance": "fabrikam"}'
dns_case absent - -
dns_case stamped "$stamped" "$stamped"
dns_case pre-mark "$mine" "$mine"
dns_case mixed "$stamped" "$mine"
dns_case other-cname "$foreign" "$stamped"
dns_case other-txt "$stamped" "$foreign"
dns_case empty-instance '{"saf-app": "portal", "saf-env": "platform", "saf-instance": ""}' "$stamped"
dns_case lone-foreign '{"saf-instance": "fabrikam"}' "$stamped"
dns_case lone-own '{"saf-instance": "contoso"}' "$stamped"
dns_case other-app '{"saf-app": "other", "saf-env": "platform", "saf-instance": "contoso"}' "$stamped"
dns_case other-env '{"saf-app": "portal", "saf-env": "prod", "saf-instance": "contoso"}' "$stamped"
dns_case unmarked '{}' "$stamped"
dns_case case-twins '{"saf-app": "portal", "saf-env": "platform", "saf-instance": "fabrikam", "SAF-Instance": "contoso"}' "$stamped"
passes() {
  local c
  for c in "$@"; do
    if [ "$(rc_of "dns-$c")" != 0 ] || ! grep -qx 'GUARD PASSED' "$(log_of "dns-$c")"; then return 1; fi
  done
}
refuses() {
  local c
  for c in "$@"; do
    if [ "$(rc_of "dns-$c")" != 1 ] || grep -q 'GUARD PASSED' "$(log_of "dns-$c")" \
        || ! grep -q 'exists without its mark, or with another instance' "$(log_of "dns-$c")"; then return 1; fi
  done
}
check "dns guard: absent record sets, this instance's mark (keys in any case) and a record from before saf-instance pass" passes absent stamped pre-mark mixed
check "dns guard: another instance's CNAME or TXT, an empty saf-instance, a lone foreign mark, another app or environment, no mark: refused" \
  refuses other-cname other-txt empty-instance lone-foreign other-app other-env unmarked
check "dns guard: a lone mark of this instance, without saf-app and saf-env, is no mark of the portal: refused" refuses lone-own
check "dns guard: two keys that differ only in case (saf-instance, SAF-Instance) make the record set foreign: refused" refuses case-twins
names_third_mark() { grep -q 'saf-instance=contoso' "$(log_of dns-other-cname)" && ! grep -q fabrikam "$(log_of dns-other-cname)"; }
check "dns guard: the refusal names the third mark and never prints the other instance's prefix" names_third_mark

# --- 3. the legacy bootstrap record (ADR-0084 section 2) ---------------------------------------------------------
# A fake az for plat_record: `az deployment sub show --name <n>` returns a record when LEGACY holds that name.
legacy_az='az() {
  printf "AZ %s\n" "$*" >> "$SAF_WORK/az.log"
  case "$*" in
    "deployment sub show --name $LEGACY "*) echo "{\"name\": \"$LEGACY\"}" ;;
    "deployment sub show --name "*) echo "ERROR: (DeploymentNotFound) Deployment not found." >&2; return 1 ;;
    *) echo "unexpected az call: $*" >&2; return 1 ;;
  esac
}'
legacy_case() { # legacy_case <label> <instance> <env> <the record that exists, or none>
  run_case "legacy-$1" "$2" "$legacy_az
SAF_ENV_NAME=$3 LEGACY=$4
: > \"\$SAF_WORK/az.log\"
plat_env_values
plat_legacy_bootstrap_guard
echo 'GUARD PASSED'
printf 'AZ CALLS %s\n' \"\$(grep -c '^AZ ' \"\$SAF_WORK/az.log\" || true)\""
}
legacy_case role-record "$platform_example" nonprod bootstrap-contoso-nonprod
legacy_case role-clean "$platform_example" nonprod none
legacy_case platform-env "$platform_example" platform bootstrap-contoso-platform
legacy_case legacy-env "$legacy_example" nonprod bootstrap-contoso-nonprod
check "legacy bootstrap: a role-convention app environment whose subscription holds bootstrap-{prefix}-{env} is refused, naming the fix" \
  test "$(rc_of legacy-role-record)" = 1 \
  -a "$(grep -c 'has the role convention, but subscription 00000000-0000-0000-0000-00000000b001 holds the bootstrap record bootstrap-contoso-nonprod' "$(log_of legacy-role-record)")" = 1 \
  -a "$(grep -c 'take azureNames out of its entry in instance.yaml' "$(log_of legacy-role-record)")" = 1
clean_goes_on() { [ "$(rc_of legacy-role-clean)" = 0 ] && grep -qx 'GUARD PASSED' "$(log_of legacy-role-clean)" && grep -qx 'AZ CALLS 1' "$(log_of legacy-role-clean)"; }
check "legacy bootstrap: without the record the plan goes on (the one read)" clean_goes_on
check "legacy bootstrap: the platform environment and a legacy environment are never read" \
  test "$(rc_of legacy-platform-env)" = 0 -a "$(rc_of legacy-legacy-env)" = 0 \
  -a "$(grep -c -x 'AZ CALLS 0' "$(log_of legacy-platform-env)")" = 1 -a "$(grep -c -x 'AZ CALLS 0' "$(log_of legacy-legacy-env)")" = 1

if [ "$failures" -gt 0 ]; then
  printf 'check-plat-lib: %d failure(s)\n' "$failures"
  exit 1
fi
printf 'check-plat-lib: all checks passed\n'
