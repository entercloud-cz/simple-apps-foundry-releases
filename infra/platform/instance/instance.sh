#!/usr/bin/env bash
# instance.sh — the human-run steps of onboarding an instance, from instance.yaml (ADR-0066). HUMAN-RUN
# with the person's own `az` login (and, for Azure DevOps or GitHub, their token), never by a pipeline: these
# steps create the platform identities and grant their rights (ADR-0031).
#
# Every Azure step previews by default (what-if; validate for Microsoft Graph, which has no what-if) and
# deploys only with --apply (core, ado, github and upgrade: a plan, then apply); plan and status only read (ADR-0072:
# the onboarding plan, and where the instance stands). Each subcommand first says which right it needs. Nothing is kept
# in files: the instance's state is read from Azure (deployment outputs) and Azure DevOps (the service connections'
# issuer and subject) into a temporary directory, `platform instance inputs` turns instance.yaml and
# that state into the parameters, and the deployment uses core's parameter file
# infra/platform/instance/<template>.bicepparam (SAF_INSTANCE_JSON).
#
# Usage: instance.sh [--instance <instance.yaml>] [--apply] <subcommand> [arguments]
#   preflight                      read-only checks before anything is deployed; exit 1 on a blocking finding
#   providers                      the resource providers each environment subscription lacks; --apply registers
#                                  them (az provider register --wait); exit 1 if a registration fails
#   dns                            each Azure DNS zone of dns.zones: its name servers for the delegation, and whether
#                                  each allowed environment's provisioning identity may write records (read only);
#                                  --apply creates a missing zone (and its resource group), never changes one; exit 1
#                                  if a zone can't be read or created. The group is the one in azureDnsZoneId; the
#                                  platform proposes rg-<prefix>-dns for it (ADR-0084) and says so when a missing group
#                                  has another name
#   bootstrap <env> [--pass 1|2]
#                                  infra/platform/bootstrap.bicep in <env>'s subscription (the portal host first). It
#                                  picks its pass and says which and why (platform instance bootstrap-pass, US17.38):
#                                  the pass of <env>'s last bootstrap deployment (none yet: 1), and 2 after a pass 1
#                                  once every service connection <env>'s federation needs exists. Azure DevOps is read
#                                  (a plan of platform ado bootstrap --phase connections) only after a deployment that
#                                  succeeded: after a pass 1 a read that fails stays on 1; after a pass 2 the record's
#                                  own federation is deployed again when the read fails. A deployment that failed is
#                                  retried with its pass, without Azure DevOps (pass 2: the record's federation).
#                                  --pass 2 forces pass 2; --pass 1 after a pass 2 that succeeded is refused. On
#                                  GitHub with the organisation's and <prefix>-platform-config's IDs read from GitHub
#                                  (your GitHub token): the provisioning identity's federated credentials for core's
#                                  platform workflow (ADR-0081 section 6), none while platform-config doesn't exist.
#                                  Prints the environment's Azure names first (its convention, role and token,
#                                  ADR-0084). A new environment takes the role convention: an environment without
#                                  azureNames whose bootstrap record doesn't exist yet is refused, and so is a
#                                  role-convention environment whose legacy record bootstrap-<prefix>-<env> exists. In
#                                  the portal host's subscription the Entra records groups that exist already
#                                  (rg-<prefix>-entra-<env>) are read and passed on: the bootstrap's list never shrinks.
#                                  The identities group gets no lock (ADR-0089): --apply removes the ReadOnly lock
#                                  lock-<prefix>-identities-readonly of a bootstrap before ADR-0089, and nothing puts it
#                                  back (--remove-lock, from before, is accepted and changes nothing).
#                                  A removed environment on GitHub (ADR-0092 section 6), with your GitHub token: for an
#                                  <env> instance.yaml no longer names it deploys nothing. It reads platform-config's
#                                  history of instance.yaml through GitHub (each subscription and naming input <env>
#                                  held), plans, and with --apply deletes, github-platform-<env>[-plan] and
#                                  github-provisioning-<env> on <env>'s provisioning identity there, each only when its
#                                  issuer and expression name this instance's platform-config; refused while the
#                                  default branch's instance.yaml still names <env>. The portal host's bootstrap plans
#                                  every github-entra-<env> of the Entra provisioning identity outside the environments
#                                  that host apps, and with --apply deletes each, one at a time and before it deploys,
#                                  once rg-<prefix>-entra-<env> holds no entra-<slug>-<env> record. The plan needs
#                                  Reader on those identities groups and on the records group; --apply your Owner.
#                                  When it can't check them, it says so, removes nothing and goes on; instance.sh
#                                  status (B49) shows what remains. A subscription that history names and that can't
#                                  be read stops the plan; --gone-subscription <id> (repeatable; also on github
#                                  environments and status) acknowledges one that no longer exists: only a
#                                  subscription the history names for a removed environment, never one of
#                                  instance.yaml; it only skips reading it, and the plan prints it
#   roles                         infra/platform/roles.bicep, from the portal host's subscription
#   entra-permissions              infra/platform/entra-permissions.bicep (Microsoft Graph)
#   portal-registration [--dev-redirect-uri <uri>]...
#                                  infra/entra/portal-registration.bicep (Microsoft Graph), after portal pass 1
#   demo-registration              infra/entra/demo-registration.bicep (Microsoft Graph): the hosted demo's sign-in,
#                                  only with demo.enabled (ADR-0079)
#   demo-secret                    the hosted demo's Easy Auth secret: a new password of its registration, written by
#                                  the kvset job of its environment (demo.environment, else the host) to that
#                                  environment's public vault (ADR-0079, as ADR-0035 for apps); the preview shows the
#                                  current one's expiry; --apply writes it and restarts the demo's revision
#   audit-alert [--workspace <id>] [--action-group <id>]...
#                                  infra/platform/entra-audit-alert.bicep, after the host's platform pipeline; its record
#                                  is entra-audit-<prefix>, and --apply deletes the one from before ADR-0084 (entra-audit-
#                                  alert) when it exists: the alerts stay
#   core [<version>]               the release <version> (default coreVersion) from coreReleases.repository:
#                                  checked (SHA256SUMS, release.json, the mirror tag's commit and files), then the
#                                  plan for the instance's core (Azure DevOps: the platform project's core; GitHub:
#                                  <prefix>-core); --apply creates it, pushes the tag (never forced) and protects it
#                                  (ADR-0067; on GitHub the rulesets <prefix>-core-tags and <prefix>-core-tag-creation,
#                                  made before the push, ADR-0081);
#                                  exit 2 when core has the tag elsewhere
#   ado <projects|core|config|connections|pipeline|grants|policies|all>
#                                  platform ado bootstrap plan (apply with --apply); all starts with projects, core, config
#   github <organization|teams|core|config|environments|all>
#                                  an instance on GitHub (ADR-0081): platform github bootstrap plan (apply with --apply)
#                                  with the person's GitHub token (GITHUB_TOKEN, GH_TOKEN, else gh auth token); all
#                                  runs the five phases in that order; environments gets every bootstrapped
#                                  environment's outputs (the variables of the identities its environments sign in as)
#                                  and, when platform-config's history holds an environment instance.yaml no longer
#                                  names, its credentials read in Azure (Reader on its identities group and the host's):
#                                  then it plans, and with --apply deletes, that environment's GitHub environments
#                                  platform-<env>, platform-<env>-plan, provisioning-<env> and platform-entra-<env>, each
#                                  once no credential names it (ADR-0092 section 6: instance.sh bootstrap <env> and
#                                  bootstrap <host> remove those first)
#   github repository <slug>       an instance on GitHub (ADR-0090 section 6): the first app's or website's repository
#                                  (apps/<slug>/app.yaml), made by an organisation owner while the automation App is
#                                  installed nowhere: the plan; --apply creates it in one call (gh api, with its marks
#                                  saf-instance and saf-delivery, and a website's saf-website, ADR-0091) and prints
#                                  the App's installation page, where you select it; exit 1 when a repository of its
#                                  name isn't the instance's, or a website's saf-website isn't defined yet (B33)
#   github-apps                    an instance on GitHub (ADR-0081 section 6): the instance's two GitHub Apps, their
#                                  private keys straight into the App keys' vault of the host's bootstrap: the plan;
#                                  --apply gives you Key Vault Crypto Officer on the host's identities group unless you
#                                  hold it there or above, and leaves it: the platform administrator's standing role,
#                                  which rotates the keys too (ADR-0089); runs platform github apps create (a local
#                                  page: Create each App on GitHub, Install the portal App on platform-config only; the
#                                  automation App never on platform-config or core, ADR-0086) and writes
#                                  scm.github.apps into instance.yaml (platform instance sync --github-apps)
#   sync                           instance.yaml's principal and client IDs from the state (written with --apply)
#   plan [--format text|markdown|json] [--lang en|cs]
#                                  every phase and step of onboarding: who does it, its command, its runbook section
#                                  (ADR-0072); reads nothing (a valid instance file fills in its environments, and with it
#                                  each environment's Azure names, ADR-0084)
#   status [--format text|json] [--lang en|cs] [--workspace <id>]
#                                  where onboarding stands, read only: each step done, next (its exact command),
#                                  waiting (on whom), blocked (by which step) or unknown (why); the current phase and
#                                  step and the next one. --workspace: where audit-alert deployed, if not the default
#   upgrade <version>              the release <version> into the instance in one go, run in a clean clone of
#                                  platform-config on its default branch, up to date, with the instance.sh and the
#                                  CLI of <version>: instance.sh core <version>; a branch core/<version> that changes
#                                  only coreVersion (its comment kept) and what platform generate renders, built in a
#                                  temporary worktree and pushed; on Azure DevOps instance.sh ado connections with that
#                                  branch's instance.yaml, before any merge (GitHub needs nothing there); then the pull
#                                  request "Core <version>" (Azure DevOps: its build validation re-queued once if it has
#                                  no build after 30 s; GitHub: platform github pull-request, its check validation
#                                  awaited 30 s). The plan; --apply does it. A second run continues where the first
#                                  stopped. Never approves, completes or merges the pull request
# The instance file defaults to ./instance.yaml. The platform CLI is `platform` on PATH, else the one of
# this core checkout (node tools/platform-cli/dist/src/cli.js, built with npm ci && npm run build).
# Runbook: docs/runbooks/onboard-instance.md (upgrade: docs/runbooks/upgrade-instance-core.md).

set -euo pipefail
shopt -s inherit_errexit

core="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
params="$core/infra/platform/instance"
# Azure DevOps' application ID: the resource of a person's Azure DevOps token.
ado_resource=499b84ac-1321-427f-aa17-267ca6975798
# The resource providers every environment subscription needs (infra/README.md, subscription prerequisites).
providers=(Microsoft.App Microsoft.ContainerRegistry Microsoft.KeyVault Microsoft.OperationalInsights
  Microsoft.Insights Microsoft.AlertsManagement Microsoft.DBforPostgreSQL Microsoft.Sql
  Microsoft.Storage Microsoft.Network Microsoft.Cdn Microsoft.ManagedIdentity
  Microsoft.Consumption Microsoft.CostManagement Microsoft.DataProtection)

usage() {
  sed -n '/^# Usage:/,/^# Runbook:/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"
}
die() { # usage error
  printf 'instance.sh: %s\n' "$*" >&2
  exit 2
}
fail() {
  printf 'instance.sh: %s\n' "$*" >&2
  exit 1
}
say() { printf '%s\n' "$*"; }
needs() { printf 'Needs: %s\n' "$*"; }

# --- arguments -----------------------------------------------------------------------------------
instance=./instance.yaml
apply=false
pass=1
pass_given=false
remove_lock=false
workspace=""
format=""
lang=""
action_groups=()
dev_uris=()
gone_subs=()
positional=()
while [ $# -gt 0 ]; do
  case "$1" in
    --instance)
      [ $# -ge 2 ] || die "--instance needs a file."
      instance="$2"
      shift 2
      ;;
    --apply) apply=true; shift ;;
    --pass)
      [ $# -ge 2 ] || die "--pass needs 1 or 2."
      pass="$2"
      pass_given=true
      shift 2
      ;;
    --remove-lock) remove_lock=true; shift ;;
    --workspace)
      [ $# -ge 2 ] || die "--workspace needs a Log Analytics workspace's resource ID."
      workspace="$2"
      shift 2
      ;;
    --action-group)
      [ $# -ge 2 ] || die "--action-group needs an action group's resource ID."
      action_groups+=("$2")
      shift 2
      ;;
    --dev-redirect-uri)
      [ $# -ge 2 ] || die "--dev-redirect-uri needs a URI."
      dev_uris+=("$2")
      shift 2
      ;;
    --gone-subscription)
      [ $# -ge 2 ] || die "--gone-subscription needs a subscription ID."
      [[ ${2,,} =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "--gone-subscription $2 is not a subscription ID."
      gone_subs+=("${2,,}")
      shift 2
      ;;
    --format)
      [ $# -ge 2 ] || die "--format needs text, markdown or json."
      format="$2"
      shift 2
      ;;
    --lang)
      [ $# -ge 2 ] || die "--lang needs en or cs."
      lang="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option $1 (instance.sh --help)." ;;
    *)
      positional+=("$1")
      shift
      ;;
  esac
done

cmd="${positional[0]:-}"
args_wanted=0
case "$cmd" in
  preflight | providers | dns | roles | entra-permissions | portal-registration | demo-registration | demo-secret | audit-alert | github-apps | sync | plan | status) ;;
  bootstrap | ado | upgrade) args_wanted=1 ;;
  # github <phase>, or github repository <slug> (ADR-0090 section 6).
  github) if [ "${positional[1]:-}" = repository ]; then args_wanted=2; else args_wanted=1; fi ;;
  core) args_wanted=optional ;;
  "")
    usage >&2
    exit 2
    ;;
  *) die "unknown subcommand \"$cmd\" (instance.sh --help)." ;;
esac
if [ "$args_wanted" = optional ]; then
  [ "${#positional[@]}" -le 2 ] || die "$cmd takes at most one argument (instance.sh --help)."
else
  [ "${#positional[@]}" -eq $((args_wanted + 1)) ] || die "$cmd takes $args_wanted argument(s) (instance.sh --help)."
fi
if [ "$cmd" != bootstrap ] && { [ "$pass_given" = true ] || [ "$remove_lock" = true ]; }; then die "--pass and --remove-lock apply to bootstrap only."; fi
if [ "$cmd" != audit-alert ] && { { [ -n "$workspace" ] && [ "$cmd" != status ]; } || [ "${#action_groups[@]}" -gt 0 ]; }; then die "--workspace and --action-group apply to audit-alert only (--workspace to status too)."; fi
if [ "$cmd" != portal-registration ] && [ "${#dev_uris[@]}" -gt 0 ]; then die "--dev-redirect-uri applies to portal-registration only."; fi
if [ "${#gone_subs[@]}" -gt 0 ] && [ "$cmd" != bootstrap ] && [ "$cmd" != status ] && [ "${positional[1]:-}:$cmd" != environments:github ] && [ "${positional[1]:-}:$cmd" != all:github ]; then
  die "--gone-subscription applies to bootstrap, github environments (or all) and status only."
fi
if [ "$cmd" = preflight ] && [ "$apply" = true ]; then die "preflight only reads: it takes no --apply."; fi
if [ "$cmd" != plan ] && [ "$cmd" != status ] && { [ -n "$format" ] || [ -n "$lang" ]; }; then die "--format and --lang apply to plan and status only."; fi
if { [ "$cmd" = plan ] || [ "$cmd" = status ]; } && [ "$apply" = true ]; then die "$cmd only reads: it takes no --apply."; fi
case "$lang" in "" | en | cs) ;; *) die "--lang must be en or cs." ;; esac
case "$cmd:$format" in *: | plan:text | plan:markdown | plan:json | status:text | status:json) ;; *) die "--format must be text, markdown or json (status: text or json)." ;; esac
case "$pass" in 1 | 2) ;; *) die "--pass must be 1 or 2." ;; esac

# --- the CLI and the facts of instance.yaml --------------------------------------------------------
if command -v platform > /dev/null 2>&1; then
  cli=(platform)
else
  cli=(node "$core/tools/platform-cli/dist/src/cli.js")
  [ -f "${cli[1]}" ] || fail "the platform CLI is not built: ( cd $core/tools/platform-cli && npm ci && npm run build ), or put platform on PATH."
fi
platform_cli() { "${cli[@]}" "$@"; }
# report_args: --format and --lang for plan and status.
report_args=()
if [ -n "$format" ]; then report_args+=(--format "$format"); fi
if [ -n "$lang" ]; then report_args+=(--lang "$lang"); fi

# plan (ADR-0072) reads nothing; a valid instance file fills in the host and the environments.
if [ "$cmd" = plan ]; then
  plan_args=()
  if [ -f "$instance" ] && platform_cli validate instance "$instance" > /dev/null 2>&1; then plan_args+=(--instance "$instance"); fi
  platform_cli instance plan ${plan_args[@]+"${plan_args[@]}"} ${report_args[@]+"${report_args[@]}"}
  exit
fi
[ -f "$instance" ] || fail "no instance file $instance (--instance <file>; the default is ./instance.yaml)."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

declare -A fact=()
facts_rc=0
facts_text="$(platform_cli instance facts --instance "$instance" 2> "$work/facts.err")" || facts_rc=$?
if [ "$facts_rc" -ne 0 ]; then
  # status: an invalid instance.yaml is step B01, every other step waits for it.
  if [ "$cmd" = status ]; then
    platform_cli instance status --instance "$instance" ${report_args[@]+"${report_args[@]}"}
    exit
  fi
  cat "$work/facts.err" >&2
  exit "$facts_rc"
fi
while IFS= read -r line; do
  if [ -n "$line" ]; then fact["${line%%=*}"]="${line#*=}"; fi
done <<< "$facts_text"
fact_of() {
  [ -n "${fact[$1]+set}" ] || fail "internal: platform instance facts has no $1."
  printf '%s' "${fact[$1]}"
}
prefix="$(fact_of prefix)"
tenant="$(fact_of tenantId)"
host="$(fact_of hostEnvironment)"
read -r -a environments <<< "$(fact_of environments)"
host_sub="$(fact_of "env.$host.subscriptionId")"
host_loc="$(fact_of "env.$host.location")"
entra_rg="$(fact_of entraResourceGroup)"

# --- reading the state ----------------------------------------------------------------------------
# A deployment that hasn't succeeded (failed, running, canceled) has no outputs to trust: it counts as absent.
succeeded_outputs="properties.provisioningState=='Succeeded' && properties.outputs"
# outputs_read <deployment> <file> <az exit code>: 0 when <file> holds the outputs; else 1, the file gone.
outputs_read() {
  if [ "$3" -eq 0 ] && grep -q '^{' "$2"; then return 0; fi
  if [ "$3" -eq 0 ]; then printf 'deployment %s has not succeeded, so its outputs are not read\n' "$1" > "$work/az.err"; fi
  rm -f "$2"
  return 1
}
# sub_outputs <subscription> <deployment> <file>: 0 and the outputs in <file> when the deployment succeeded.
sub_outputs() {
  local rc=0
  az deployment sub show --subscription "$1" --name "$2" --query "$succeeded_outputs" --output json > "$3" 2> "$work/az.err" || rc=$?
  outputs_read "$2" "$3" "$rc"
}
# group_outputs <subscription> <resource group> <deployment> <file>
group_outputs() {
  local rc=0
  az deployment group show --subscription "$1" --resource-group "$2" --name "$3" --query "$succeeded_outputs" --output json > "$4" 2> "$work/az.err" || rc=$?
  outputs_read "$3" "$4" "$rc"
}
az_error() { tr -s '\n' ' ' < "$work/az.err" | cut -c1-300; }
# bootstrap_outputs <env>: the file with <env>'s bootstrap outputs (read once), or 1 when there is no bootstrap yet.
bootstrap_outputs() {
  local file="$work/bootstrap-$1.json"
  [ -s "$file" ] || sub_outputs "$(fact_of "env.$1.subscriptionId")" "$(fact_of "env.$1.bootstrapDeployment")" "$file" || return 1
  printf '%s' "$file"
}
host_outputs() {
  bootstrap_outputs "$host" || fail "no bootstrap of the portal host environment $host yet (deployment $(fact_of "env.$host.bootstrapDeployment"), subscription $host_sub: $(az_error)): run instance.sh bootstrap $host --apply first."
}
# identity_args: --identities <env>=<file> for every environment with a bootstrap.
identity_args=()
read_identities() {
  local e file
  identity_args=()
  for e in "${environments[@]}"; do
    if file="$(bootstrap_outputs "$e")"; then
      identity_args+=(--identities "$e=$file")
    else
      say "Note: no bootstrap of $e yet ($(fact_of "env.$e.bootstrapDeployment")): not passed on."
    fi
  done
}
# ado_prepare: the organisation (instance.yaml) and the person's Azure DevOps token (AZURE_DEVOPS_TOKEN, else
# from their az login); the token goes only into the CLI's environment, never onto a command line.
org=""
token=""
ado_prepare() {
  [ "$(fact_of scmProvider)" = azureDevOps ] || fail "instance.yaml scm.provider is not azureDevOps: instance.sh's Azure DevOps steps are for instances on Azure DevOps (ADR-0066)."
  org="$(fact_of organizationUrl)"
  [ -n "$org" ] || fail "instance.yaml has no scm.azureDevOps.organizationUrl."
  if [ -n "${AZURE_DEVOPS_TOKEN:-}" ]; then
    token="$AZURE_DEVOPS_TOKEN"
  else
    token="$(az account get-access-token --resource "$ado_resource" --query accessToken --output tsv)"
  fi
  [ -n "$token" ] || fail "no Azure DevOps token: az login, or export AZURE_DEVOPS_TOKEN."
}
# ado_bootstrap <plan|apply> <phase> [args]: platform ado bootstrap (after ado_prepare); its exit code.
ado_bootstrap() {
  local action="$1" phase="$2"
  shift 2
  AZURE_DEVOPS_TOKEN="$token" platform_cli ado bootstrap "$action" --instance "$instance" --org-url "$org" --phase "$phase" \
    ${identity_args[@]+"${identity_args[@]}"} "$@"
}

# gh_prepare: the GitHub host and organisation (instance.yaml) and the person's GitHub token (GITHUB_TOKEN, else
# GH_TOKEN, else `gh auth token` of the GitHub CLI); the token goes only into the CLI's and git's environment, never
# onto a command line.
gh_host=""
gh_org=""
gh_basic=""
# gh_target: the GitHub host and organisation of a GitHub instance (else exit 1); no token (github-apps needs none).
gh_target() {
  [ "$(fact_of scmProvider)" = github ] || fail "instance.yaml scm.provider is $(fact_of scmProvider), not github: instance.sh's GitHub steps are for instances on GitHub (ADR-0081); on Azure DevOps run instance.sh ado."
  gh_host="$(fact_of githubHost)"
  gh_org="$(fact_of githubOrganization)"
  if [ -z "$gh_host" ] || [ -z "$gh_org" ]; then fail "instance.yaml has no scm.github.organization."; fi
}
# gh_token: the person's GitHub token into $token (GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`), or empty.
gh_token() {
  token=""
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    token="$GITHUB_TOKEN"
  elif [ -n "${GH_TOKEN:-}" ]; then
    token="$GH_TOKEN"
  elif command -v gh > /dev/null 2>&1; then
    token="$(gh auth token --hostname "$gh_host" 2> /dev/null || true)"
  fi
}
gh_prepare() {
  gh_target
  gh_token
  [ -n "$token" ] || fail "no GitHub token: gh auth login --hostname $gh_host (scopes repo, workflow and admin:org), or export GITHUB_TOKEN."
  # git over HTTPS: the token as the password of x-access-token, in one header for https://<host>/ only (git_gh).
  gh_basic="$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')"
}
# gh_bootstrap <plan|apply> <phase> [args]: platform github bootstrap (after gh_prepare); its exit code.
gh_bootstrap() {
  local action="$1" phase="$2"
  shift 2
  GITHUB_TOKEN="$token" platform_cli github bootstrap "$action" --instance "$instance" --phase "$phase" "$@"
}

# --- deploying ------------------------------------------------------------------------------------
show_inputs() {
  say "Parameters (SAF_INSTANCE_JSON, from platform instance inputs $1):"
  say "$2"
}
# deploy_sub <template> <json> <subscription> <deployment> <location>: what-if, or create with --apply.
deploy_sub() {
  local mode=what-if out=()
  if [ "$apply" = true ]; then
    mode=create
    out=(--query properties.provisioningState --output tsv)
  fi
  show_inputs "$1" "$2"
  say "== az deployment sub $mode --name $4 (subscription $3, $5)"
  SAF_INSTANCE_JSON="$2" az deployment sub "$mode" --subscription "$3" --name "$4" --location "$5" \
    --parameters "$params/$1.bicepparam" ${out[@]+"${out[@]}"}
}
# deploy_group <template> <json> <subscription> <resource group> <deployment> <what-if|validate>
deploy_group() {
  local mode="$6" out=()
  if [ "$apply" = true ]; then mode=create; fi
  if [ "$mode" != what-if ]; then out=(--query properties.provisioningState --output tsv); fi
  show_inputs "$1" "$2"
  say "== az deployment group $mode --name $5 (subscription $3, resource group $4)"
  SAF_INSTANCE_JSON="$2" az deployment group "$mode" --subscription "$3" --resource-group "$4" --name "$5" \
    --parameters "$params/$1.bicepparam" ${out[@]+"${out[@]}"}
}
preview_note() {
  if [ "$apply" != true ]; then say "That was the preview. Read it, then run the same command with --apply."; fi
}

# --- findings (preflight, providers, dns) ---------------------------------------------------------
blocking=0
warnings=0
planned=0
ok() { printf 'ok     %s\n' "$*"; }
info() { printf 'info   %s\n' "$*"; }
warn() {
  printf 'warn   %s\n' "$*"
  warnings=$((warnings + 1))
}
block() {
  printf 'BLOCK  %s\n' "$*"
  blocking=$((blocking + 1))
}
# plan: what --apply would do (a preview's line).
plan() {
  printf 'plan   %s\n' "$*"
  planned=$((planned + 1))
}
preflight_summary() {
  say "preflight: $blocking blocking, $warnings warning(s)."
  [ "$blocking" -eq 0 ] || exit 1
}
# fix_summary <subcommand>: exit 1 on a blocking finding. A preview with work to do exits 0, as the what-if and the
# ado plans do.
fix_summary() {
  if [ "$apply" = true ]; then
    say "$1: $blocking blocking, $warnings warning(s)."
  else
    say "$1: $planned to do with --apply, $blocking blocking, $warnings warning(s)."
  fi
  if [ "$planned" -gt 0 ]; then preview_note; fi
  [ "$blocking" -eq 0 ] || exit 1
}
# envs_of <subscription>: the environments in <subscription>, each after a space.
envs_of() {
  local e in_sub=""
  for e in "${environments[@]}"; do
    if [ "$(fact_of "env.$e.subscriptionId")" = "$1" ]; then in_sub="$in_sub $e"; fi
  done
  printf '%s' "$in_sub"
}
# registered_providers <subscription>: the namespaces registered there, one per line (az's error in az.err).
registered_providers() {
  az provider list --subscription "$1" --query "[?registrationState=='Registered'].namespace" --output tsv 2> "$work/az.err"
}
# caa_check <zone>: the CAA set that applies to hosts in <zone> (the zone's own, else the closest parent's).
caa_check() {
  local name="$1" records
  while [[ $name == *.* ]]; do
    records="$(dig +short CAA "$name" 2> /dev/null || true)"
    if [ -n "$records" ]; then
      if grep -Eiq '^[0-9]+ issue "digicert\.com[";]' <<< "$records"; then
        ok "CAA of $1 (at $name) allows digicert.com."
      else
        warn "CAA of $1 (at $name) doesn't allow digicert.com, which issued Front Door's managed certificates in the sandbox: the DNS team adds 0 issue \"digicert.com\" to that set (docs/runbooks/custom-domain-certificates.md, CAA records)."
      fi
      return 0
    fi
    name="${name#*.}"
  done
  ok "no CAA record for $1 or above: nothing to do."
}
# db_region_check <postgres|azureSql> <subscription> <region>: whether the subscription may create that database engine
# in the region. A subscription can be restricted from one (the test instance's Azure Sponsorship subscription: no
# PostgreSQL Flexible Server, "Provisioning is restricted in this region", ONB-1); the portal's own database is
# Azure SQL (ADR-0070). Rows, not a flat list, so --output tsv prints one line (null as None).
db_region_check() {
  local engine="$1" sub="$2" loc="$3" out reason n status
  case "$engine" in
    postgres)
      out="$(az rest --method get --url "https://management.azure.com/subscriptions/$sub/providers/Microsoft.DBforPostgreSQL/locations/$loc/capabilities?api-version=2024-08-01" \
        --query "value[0:1].[reason, length(supportedServerVersions || \`[]\`)]" --output tsv 2> /dev/null || true)"
      IFS=$'\t' read -r reason n <<< "$out" || true
      if [[ ${n:-} =~ ^[0-9]+$ ]] && [ "$n" -gt 0 ] && [ "${reason:-None}" = None ]; then
        ok "PostgreSQL Flexible Server can be created in $loc ($sub)."
      elif [[ ${n:-} =~ ^[0-9]+$ ]]; then
        block "PostgreSQL Flexible Server can't be created in $loc ($sub): ${reason:-no server version offered}. Ask for region access: a support request of type Service and subscription limits (quotas), PostgreSQL Flexible Server, region $loc (docs/runbooks/onboard-instance.md, step 2)."
      else
        warn "could not read the PostgreSQL capabilities in $loc ($sub)."
      fi
      ;;
    azureSql)
      # Verify in sandbox: ONB-1 (the answer of a subscription restricted from Azure SQL in a region).
      out="$(az rest --method get --url "https://management.azure.com/subscriptions/$sub/providers/Microsoft.Sql/locations/$loc/capabilities?api-version=2023-08-01" \
        --query '[[status, reason]]' --output tsv 2> /dev/null || true)"
      IFS=$'\t' read -r status reason <<< "$out" || true
      [ "${reason:-}" != None ] || reason=""
      if [ "${status:-}" = Available ] || [ "${status:-}" = Default ]; then
        ok "Azure SQL can be created in $loc ($sub)."
      elif [ -n "${status:-}" ]; then
        block "Azure SQL can't be created in $loc ($sub): status $status${reason:+, $reason}. Ask for region access: a support request of type Service and subscription limits (quotas), SQL Database, region $loc (docs/runbooks/onboard-instance.md, step 2)."
      else
        warn "could not read the Azure SQL capabilities in $loc ($sub)."
      fi
      ;;
  esac
}
cmd_preflight() {
  needs "read access only (Reader on each environment subscription); nothing is changed."
  local login caller sub subs=() zones=() envs roles registered p missing policies key rest n usage current limit zone mode scope unreachable=" "
  login="$(az account show --query tenantId --output tsv 2> /dev/null || true)"
  if [ -z "$login" ]; then
    block "not logged in to Azure: az login --tenant $tenant"
    preflight_summary
  fi
  if [ "${login,,}" != "$tenant" ]; then
    block "logged in to tenant $login, but instance.yaml tenantId is $tenant: az login --tenant $tenant"
    preflight_summary
  fi
  ok "logged in to the instance's tenant $tenant."
  caller="$(az ad signed-in-user show --query id --output tsv 2> /dev/null || true)"
  [ -n "$caller" ] || warn "the login is not a user (or Microsoft Graph can't be read): your roles are not checked."
  read -r -a subs <<< "$(fact_of subscriptions)"
  read -r -a zones <<< "$(fact_of dnsZones)"
  for sub in "${subs[@]}"; do
    envs="$(envs_of "$sub")"
    if ! az account show --subscription "$sub" --query id --output tsv > /dev/null 2>&1; then
      block "subscription $sub (environments:$envs) is not reachable with this login."
      unreachable="$unreachable$sub "
      continue
    fi
    ok "subscription $sub (environments:$envs) is reachable."
    if [ -n "$caller" ]; then
      # At the subscription and above, also through groups (an eligible PIM role shows only once active).
      # Verify in sandbox: ONB-1 (--include-groups with --assignee and --all).
      if roles="$(az role assignment list --subscription "$sub" --assignee "$caller" --all --include-inherited --include-groups \
        --query "[?scope=='/subscriptions/$sub' || scope=='/' || starts_with(scope, '/providers/Microsoft.Management')].roleDefinitionName" --output tsv 2> /dev/null)"; then
        info "your roles on $sub: $(sort -u <<< "$roles" | paste -sd, - | sed 's/,/, /g')"
        if grep -qx Owner <<< "$roles"; then
          ok "Owner on $sub: the bootstrap and the roles can be deployed."
        else
          warn "no active Owner on $sub: the bootstrap and roles.bicep need it (activate an eligible role first, or ask the subscription owners)."
        fi
      else
        warn "could not list your role assignments on $sub."
      fi
    fi
    registered="$(registered_providers "$sub" || true)"
    missing=0
    for p in "${providers[@]}"; do
      if ! grep -qixF -- "$p" <<< "$registered"; then
        block "resource provider $p is not registered in $sub: instance.sh providers --apply (or az provider register --subscription $sub --namespace $p)"
        missing=$((missing + 1))
      fi
    done
    [ "$missing" -gt 0 ] || ok "the ${#providers[@]} resource providers are registered in $sub."
    policies="$(az policy assignment list --subscription "$sub" --disable-scope-strict-match \
      --query "[].[displayName, enforcementMode, scope]" --output tsv 2> /dev/null || true)"
    if [ -n "$policies" ]; then
      info "policy assignments on $sub (read them: a Deny on public network access, regions or resource types blocks a deployment):"
      while IFS=$'\t' read -r p mode scope; do info "  $p ($mode, $scope)"; done <<< "$policies"
    else
      info "no policy assignments on $sub."
    fi
  done
  for key in "${!fact[@]}"; do
    [[ $key == managedEnvironments.* ]] || continue
    n="${fact[$key]}"
    key="${key#managedEnvironments.}"
    sub="${key%%.*}"
    rest="${key#*.}"
    [[ $unreachable != *" $sub "* ]] || continue
    # The usages API (ManagedEnvironmentCount per subscription and region; read on the test instance,
    # ONB-1). A list of rows, not `| [0]`: --output tsv prints a flat list one value per line, a row
    # tab-separated on one line, which `read` needs.
    usage="$(az rest --method get --url "https://management.azure.com/subscriptions/$sub/providers/Microsoft.App/locations/$rest/usages?api-version=2025-01-01" \
      --query "value[?name.value=='ManagedEnvironmentCount'].[currentValue, limit]" --output tsv 2> /dev/null || true)"
    read -r current limit <<< "$usage" || true
    if [[ ${current:-} =~ ^[0-9]+$ ]] && [[ ${limit:-} =~ ^[0-9]+$ ]]; then
      if [ $((limit - current)) -ge "$n" ]; then
        ok "Container Apps environments in $rest ($sub): $current of $limit used; this instance needs up to $n."
      else
        warn "Container Apps environments in $rest ($sub): $current of $limit used, and this instance needs up to $n (fewer if some are its own already): ask for a quota increase."
      fi
    else
      warn "could not read the Container Apps quota (ManagedEnvironmentCount) in $rest ($sub)."
    fi
    current=""
    limit=""
  done
  for key in "${!fact[@]}"; do
    [[ $key == databases.* ]] || continue
    n="${fact[$key]}"
    key="${key#databases.}"
    sub="${key%%.*}"
    rest="${key#*.}"
    [[ $unreachable != *" $sub "* ]] || continue
    for p in $n; do db_region_check "$p" "$sub" "$rest"; done
  done
  if [ "${#zones[@]}" -eq 0 ]; then
    info "no dns.zones: no CAA record to check."
  elif command -v dig > /dev/null 2>&1; then
    for zone in "${zones[@]}"; do caa_check "$zone"; done
  else
    warn "dig is not installed: check the CAA records of ${zones[*]} by hand (dig +short CAA <zone>)."
  fi
  preflight_summary
}

# --- resource providers ---------------------------------------------------------------------------
cmd_providers() {
  local sub subs=() envs registered p state missing=()
  read -r -a subs <<< "$(fact_of subscriptions)"
  needs "the preview reads (Reader); --apply needs a role with */register/action (Contributor or Owner) on each environment subscription: ${subs[*]}."
  for sub in "${subs[@]}"; do
    envs="$(envs_of "$sub")"
    if ! registered="$(registered_providers "$sub")"; then
      block "could not read the resource providers of $sub (environments:$envs): $(az_error)"
      continue
    fi
    missing=()
    for p in "${providers[@]}"; do
      grep -qixF -- "$p" <<< "$registered" || missing+=("$p")
    done
    if [ "${#missing[@]}" -eq 0 ]; then
      ok "the ${#providers[@]} resource providers are registered in $sub (environments:$envs)."
      continue
    fi
    for p in ${missing[@]+"${missing[@]}"}; do
      if [ "$apply" != true ]; then
        plan "register the resource provider $p in $sub (environments:$envs)."
        continue
      fi
      say "== az provider register --subscription $sub --namespace $p --wait"
      if ! az provider register --subscription "$sub" --namespace "$p" --wait 2> "$work/az.err"; then
        block "could not register $p in $sub: $(az_error)"
        continue
      fi
      state="$(az provider show --subscription "$sub" --namespace "$p" --query registrationState --output tsv 2> "$work/az.err")" ||
        state="unreadable ($(az_error))"
      if [ "$state" = Registered ]; then
        ok "$p is Registered in $sub."
      else
        block "$p is $state in $sub after az provider register --wait: run instance.sh providers --apply again in a few minutes."
      fi
    done
  done
  fix_summary providers
}

# --- DNS zones ------------------------------------------------------------------------------------
# zone_read <subscription> <resource group> <zone>: 0 and the zone's name servers in zone_ns when it exists; else 1
# and zone_state: "group" (no such resource group), "zone" (no such zone in the group) or "error" (az.err). Only
# ARM's not-found codes count as missing: any other error creates nothing. Verify in sandbox: ONB-1 (the codes).
zone_ns=()
zone_state=""
zone_read() {
  local servers rc=0
  zone_ns=()
  servers="$(az network dns zone show --subscription "$1" --resource-group "$2" --name "$3" --query nameServers --output tsv 2> "$work/az.err")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    read -r -d '' -a zone_ns <<< "$servers" || true
    zone_state=ok
    return 0
  fi
  if grep -q '(ResourceGroupNotFound)' "$work/az.err"; then
    zone_state=group
  elif grep -q '(ResourceNotFound)' "$work/az.err"; then
    zone_state=zone
  else
    zone_state=error
  fi
  return 1
}
# delegation <zone>: the NS record set the parent zone's owner adds for <zone> (from zone_ns).
delegation() {
  if [ "${#zone_ns[@]}" -eq 0 ]; then
    warn "Azure returned no name servers for $1: read them in the portal (the zone's overview) before asking for the delegation."
    return 0
  fi
  info "the delegation of $1: the owner of its parent zone ${1#*.} adds this NS record set (for a registered domain, its registrar takes these name servers):"
  say "         ${1%%.*} NS ${zone_ns[*]}"
  say "         $1. NS ${zone_ns[*]}"
}
# zone_role_of <zone id> <zone subscription> <principal ID>: "<role> on <scope>" of the principal's first DNS Zone
# Contributor, Contributor or Owner on the zone or above (nothing when it holds none); 1 when its role assignments
# can't be listed (the error in az.err).
zone_role_of() {
  local id="$1" rows role scope s
  rows="$(az role assignment list --subscription "$2" --assignee-object-id "$3" --all --include-inherited --fill-principal-name false \
    --query "[].[roleDefinitionName, scope]" --output tsv 2> "$work/az.err")" || return 1
  # The zone or above: its own ID, a path prefix of it (group, subscription), a management group, or the root
  # (the subscription's list returns assignments at, above or below it). Verify in sandbox: ONB-1.
  while IFS=$'\t' read -r role scope; do
    case "$role" in "DNS Zone Contributor" | Contributor | Owner) ;; *) continue ;; esac
    s="${scope,,}"
    s="${s%/}"
    if [ -z "$s" ] || [ "$s" = "${id,,}" ] || [[ ${id,,} == "$s"/* ]] || [[ $s == /providers/microsoft.management/managementgroups/* ]]; then
      printf '%s on %s' "$role" "$scope"
      return 0
    fi
  done <<< "$rows"
}
# zone_roles <zone> <zone id> <zone subscription> <env>...: whether each environment's provisioning identity holds
# DNS Zone Contributor, Contributor or Owner on the zone or above (it writes the app records). Read only: the grant is
# the DNS team's step (onboarding step 2).
zone_roles() {
  local zone="$1" id="$2" zsub="$3" e file pid name found
  shift 3
  for e in "$@"; do
    if ! file="$(bootstrap_outputs "$e")"; then
      info "no bootstrap of $e yet ($(fact_of "env.$e.bootstrapDeployment")): its provisioning identity's role on $zone is checked once it exists."
      continue
    fi
    read -r pid name <<< "$(node -e '
const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).provisioningIdentity;
const s = (x) => (typeof x === "string" && /^[0-9A-Za-z.-]+$/.test(x) ? x : "-");
process.stdout.write(s(v && v.value && v.value.principalId) + " " + s(v && v.value && v.value.name) + "\n");' "$file")"
    if ! [[ $pid =~ ^[0-9a-fA-F-]{36}$ ]]; then
      warn "the bootstrap of $e has no provisioning identity's principal ID: its role on $zone is not checked."
      continue
    fi
    if ! found="$(zone_role_of "$id" "$zsub" "$pid")"; then
      warn "could not list the role assignments of $name ($e) for $zone: $(az_error)"
      continue
    fi
    if [ -n "$found" ]; then
      ok "$name ($e) holds $found: it may write records in $zone."
    else
      warn "$name ($e) holds no DNS Zone Contributor, Contributor or Owner on $zone or above; the DNS team grants it (onboarding step 2): az role assignment create --role \"DNS Zone Contributor\" --assignee-object-id $pid --assignee-principal-type ServicePrincipal --scope $id"
    fi
  done
}
# group_note <resource group>: where the zone's group has to be created, the name the platform proposes for it (ADR-0084
# section 14, Q9: rg-{prefix}-dns); the one in azureDnsZoneId of instance.yaml is the one that is created.
group_note() {
  local default
  default="$(fact_of dnsZoneDefaultResourceGroup)"
  if [ "${1,,}" != "${default,,}" ]; then
    info "the platform proposes $default for a DNS zone's resource group (ADR-0084); this one is $1, the name in azureDnsZoneId, and stays."
  fi
}
cmd_dns() {
  local zones=() zone id zsub zrg envs=()
  read -r -a zones <<< "$(fact_of azureDnsZones)"
  needs "read access to each Azure DNS zone of dns.zones and to its role assignments; --apply needs Contributor on the zone's resource group (on its subscription when the group is created too). It grants no role: DNS Zone Contributor on a zone is the DNS team's step."
  if [ "${#zones[@]}" -eq 0 ]; then
    ok "dns.zones has no Azure DNS zone (provider: azureDns): nothing to do."
  fi
  for zone in ${zones[@]+"${zones[@]}"}; do
    id="$(fact_of "dnsZone.$zone.id")"
    zsub="$(fact_of "dnsZone.$zone.subscriptionId")"
    zrg="$(fact_of "dnsZone.$zone.resourceGroup")"
    read -r -a envs <<< "$(fact_of "dnsZone.$zone.allowedEnvironments")"
    say "== $zone ($id)"
    if [ -z "$zsub" ] || [ -z "$zrg" ]; then
      block "the azureDnsZoneId of $zone is not the resource ID of a DNS zone named $zone (/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Network/dnszones/$zone): correct instance.yaml."
      continue
    fi
    if zone_read "$zsub" "$zrg" "$zone"; then
      ok "the zone $zone exists (resource group $zrg, subscription $zsub)."
    elif [ "$zone_state" = error ]; then
      block "could not read the zone $zone: $(az_error)"
      continue
    elif [ "$apply" != true ]; then
      if [ "$zone_state" = group ]; then
        plan "create the resource group $zrg in subscription $zsub ($host_loc, the portal host's region), then the DNS zone $zone in it (DNS zones are global)."
        group_note "$zrg"
      else
        plan "create the DNS zone $zone in the resource group $zrg (subscription $zsub; DNS zones are global)."
      fi
      info "the name servers for the delegation and the provisioning identities' roles on $zone follow once it exists."
      continue
    else
      if [ "$zone_state" = group ]; then
        group_note "$zrg"
        say "== az group create --subscription $zsub --name $zrg --location $host_loc"
        if ! az group create --subscription "$zsub" --name "$zrg" --location "$host_loc" --output none 2> "$work/az.err"; then
          block "could not create the resource group $zrg in $zsub: $(az_error)"
          continue
        fi
      fi
      # --if-none-match: never overwrite a zone created meanwhile.
      say "== az network dns zone create --subscription $zsub --resource-group $zrg --name $zone --if-none-match"
      if ! az network dns zone create --subscription "$zsub" --resource-group "$zrg" --name "$zone" --if-none-match --output none 2> "$work/az.err"; then
        block "could not create the zone $zone in $zrg: $(az_error)"
        continue
      fi
      if ! zone_read "$zsub" "$zrg" "$zone"; then
        block "the zone $zone can't be read after its creation: $(az_error)"
        continue
      fi
      ok "created the zone $zone (resource group $zrg, subscription $zsub)."
    fi
    delegation "$zone"
    zone_roles "$zone" "$id" "$zsub" ${envs[@]+"${envs[@]}"}
  done
  fix_summary dns
}

# --- bootstrap ------------------------------------------------------------------------------------
# record_exists <subscription> <deployment> [<resource group>]: 0 when the deployment record exists, in any state (a
# subscription's, or a group's with the third argument); 1 when it doesn't (its group missing counts as absent); any
# other answer stops (a record that can't be read is no answer).
record_exists() {
  local rc=0 scope=sub args=()
  if [ -n "${3:-}" ]; then
    scope=group
    args=(--resource-group "$3")
  fi
  az deployment "$scope" show --subscription "$1" ${args[@]+"${args[@]}"} --name "$2" --query name --output tsv > /dev/null 2> "$work/az.err" || rc=$?
  if [ "$rc" -eq 0 ]; then return 0; fi
  if grep -Eq 'DeploymentNotFound|ResourceGroupNotFound' "$work/az.err"; then return 1; fi
  fail "could not read the deployment record $2 in subscription $1: $(az_error)"
}
# records_groups <subscription>: --existing-records-group <env> onto args (cmd_bootstrap's), once for every Entra
# records group rg-<prefix>-entra-<env> that exists in the portal host's subscription (ADR-0084 section 8). The
# bootstrap's list of those groups never shrinks: a group that fell out of it would lose its assignable scope while the
# Entra Deployment Operator role is still assigned there. The group of an environment that is gone stays, empty.
records_groups() {
  local names n e
  names="$(az group list --subscription "$1" --query "[?starts_with(name, '$entra_rg-')].name" --output tsv 2> "$work/az.err")" ||
    fail "could not list the resource groups of subscription $1, so the Entra records groups that exist can't be kept in the bootstrap's list: $(az_error)"
  while IFS= read -r n; do
    e="${n,,}"
    e="${e#"$entra_rg"-}"
    if [ -n "$n" ] && [[ $e =~ ^[a-z][a-z0-9]{1,7}$ ]]; then
      args+=(--existing-records-group "$e")
      kept+=("$e")
    fi
  done <<< "$names"
}
# bootstrap_record <subscription> <deployment> <file>: the bootstrap record's state, outputs and parameter federation (the
# read of status, $status_query) in <file>; 1 when there is no record; any other answer stops.
bootstrap_record() {
  local rc=0
  az deployment sub show --subscription "$1" --name "$2" --query "$status_query" --output json > "$3" 2> "$work/az.err" || rc=$?
  if [ "$rc" -eq 0 ] && grep -q '^{' "$3"; then return 0; fi
  rm -f "$3"
  if [ "$rc" -ne 0 ] && grep -Eq 'DeploymentNotFound|ResourceGroupNotFound' "$work/az.err"; then return 1; fi
  fail "could not read the deployment record $2 in subscription $1: $(az_error)"
}
# read_connections: the service connections' issuer and subject (the federation of pass 2) in $work/connections.json,
# from a plan of platform ado bootstrap --phase connections (it changes nothing; it needs every environment's bootstrap
# outputs). 1 when none could be read (no Azure DevOps token, a bootstrap without outputs, or the plan wrote nothing):
# what it printed is in $work/connections.log.
read_connections() {
  say "Reading the service connections' federation from Azure DevOps (platform ado bootstrap plan --phase connections) ..."
  read_identities
  (ado_prepare && ado_bootstrap plan connections --output "$work/connections.json") > "$work/connections.log" 2>&1 || true
  [ -s "$work/connections.json" ]
}
# bootstrap_pass <env> [--record <file>]: the pass into $pass and, for pass 2, the federation to deploy in
# $work/federation.json (the read connections' or the record's), decided by platform instance bootstrap-pass (US17.38),
# which prints why. When it answers connections (after a bootstrap that succeeded, or with --pass 2) the service
# connections are read here, the only Azure DevOps read, and it is asked again.
bootstrap_pass() {
  local env="$1" decision ask=()
  shift
  ask=(--instance "$instance" --env "$env" --output "$work/federation.json" "$@")
  if [ "$pass_given" = true ]; then ask+=(--pass "$pass"); fi
  decision="$(platform_cli instance bootstrap-pass "${ask[@]}")"
  if [ "$decision" = connections ]; then
    if read_connections; then
      sed -n '/^Federation for/,$p' "$work/connections.log"
      decision="$(platform_cli instance bootstrap-pass "${ask[@]}" --federation "$work/connections.json")"
    else
      cat "$work/connections.log" >&2
      decision="$(platform_cli instance bootstrap-pass "${ask[@]}" --federation-unread)"
    fi
  fi
  case "$decision" in
    1) pass=1 ;;
    2)
      pass=2
      [ -s "$work/federation.json" ] || fail "internal: platform instance bootstrap-pass answered 2 without the federation."
      ;;
    *) fail "internal: platform instance bootstrap-pass answered \"$decision\"." ;;
  esac
}
cmd_bootstrap() {
  local env="${positional[1]}" sub loc dep rg lock json locked=false file args=() kept=() conv role token legacy_dep record=()
  if [ -z "${fact[env.$env.subscriptionId]+set}" ]; then
    # On GitHub an environment instance.yaml no longer names leaves federated credentials behind (ADR-0092 section 6).
    [ "$(fact_of scmProvider)" = github ] || fail "instance.yaml has no environment $env (environments: ${environments[*]})."
    bootstrap_removed "$env"
  fi
  sub="$(fact_of "env.$env.subscriptionId")"
  loc="$(fact_of "env.$env.location")"
  dep="$(fact_of "env.$env.bootstrapDeployment")"
  rg="$(fact_of "env.$env.identitiesResourceGroup")"
  lock="$(fact_of identitiesLock)"
  conv="$(fact_of "env.$env.namingConvention")"
  role="$(fact_of "env.$env.namingRole")"
  token="$(fact_of "env.$env.namingToken")"
  legacy_dep="$(fact_of "env.$env.legacyBootstrapDeployment")"
  needs "Owner of subscription $sub (environment $env): the bootstrap creates the platform identities and grants their roles (ADR-0031)."
  # The names this environment gets (ADR-0084 sections 2 and 12), before anything is read or deployed.
  say "Azure names of $env: convention $conv, role $role, token $token: group $(fact_of "env.$env.resourceGroup"), identities group $rg, bootstrap record $dep."
  if bootstrap_record "$sub" "$dep" "$work/record.json"; then record=(--record "$work/record.json"); fi
  # The convention never switches on an environment that exists (ADR-0084 section 2): a new environment takes the role
  # convention, and a role-convention environment has no bootstrap record under the legacy name (the platform environment is
  # never legacy: it has no legacy record to look for).
  if [ "$conv" = role ]; then
    if [ "$role" = apps ] && [ -n "$legacy_dep" ] && record_exists "$sub" "$legacy_dep"; then
      fail "environment $env has the role convention, but subscription $sub holds the bootstrap record $legacy_dep: it was bootstrapped with the legacy names. A convention never switches on an environment that exists (ADR-0084 section 2): take azureNames out of its entry in instance.yaml, or rebuild the environment (section 13)."
    fi
  elif [ "${#record[@]}" -eq 0 ]; then
    fail "environment $env has no azureNames (the legacy convention) and is not bootstrapped yet (no record $dep in subscription $sub). A new environment takes the role convention (ADR-0084 section 2): add azureNames: {convention: role, token: <its name>} to its entry in instance.yaml (instance.sh plan shows the names it gives), then run this again."
  fi
  # The pass (US17.38): the CLI decides it from the last bootstrap deployment, and after a pass 1 from the connections.
  bootstrap_pass "$env" ${record[@]+"${record[@]}"}
  # A refused naming.prefix (ADR-0084 section 4) is only a warning for an instance that runs: its names exist and a prefix
  # never changes. Before the first bootstrap it is refused, because it would make names of different resources collide.
  if [ "$pass" = 1 ] && [ "$(fact_of prefixRefused)" = true ] && [ "${#record[@]}" -eq 0 ] &&
    ! record_exists "$host_sub" "$(fact_of "env.$host.bootstrapDeployment")"; then
    fail "naming.prefix $prefix is one of the words the platform's own names are made of (ADR-0084 section 4): with it two resources' names can become one. Nothing is bootstrapped yet, so choose another prefix in instance.yaml now (it can't change afterwards); platform validate instance names the words."
  fi
  # The identities group has no lock (ADR-0089). A bootstrap before ADR-0089 left the ReadOnly lock there, which refuses
  # every write in the group: --apply removes it right before the deployment, and nothing puts it back. A what-if runs
  # with it in place.
  if [ "$remove_lock" = true ]; then say "Note: --remove-lock is no longer needed and changes nothing: the identities group has no lock (ADR-0089)."; fi
  if az lock show --subscription "$sub" --resource-group "$rg" --name "$lock" --output none > /dev/null 2>&1; then
    locked=true
    if [ "$apply" != true ]; then say "Note: $rg still has the ReadOnly lock $lock from a bootstrap before ADR-0089: --apply removes it, for good."; fi
  fi
  if [ "$env" != "$host" ]; then
    file="$(host_outputs)"
    args+=(--outputs "$host=$file")
  else
    # The host keeps a records group for every app environment and for each one that exists already (never fewer).
    records_groups "$sub"
    if [ "${#kept[@]}" -gt 0 ]; then say "Entra records groups that exist in $sub, kept in the bootstrap's list: ${kept[*]}."; fi
    if [ "$pass" = 1 ]; then say "The portal host $host goes first: the other environments' bootstraps take its identities' principals."; fi
  fi
  # Pass 2: the service connections' issuer and subject, as bootstrap_pass chose them (read back from Azure DevOps by a
  # plan, which changes nothing, or the record's own).
  if [ "$pass" = 2 ]; then args+=(--federation "$work/federation.json"); fi
  if [ "$(fact_of scmProvider)" = github ]; then github_ids; fi
  # The host on GitHub: the Entra provisioning identity's credentials of environments that host no app any more
  # (ADR-0092 section 6), planned now and deleted with --apply before the deployment.
  if [ "$env" = "$host" ] && [ "$(fact_of scmProvider)" = github ]; then prune_entra_plan; fi
  json="$(platform_cli instance inputs bootstrap --instance "$instance" --env "$env" --pass "$pass" ${args[@]+"${args[@]}"})"
  if [ "$locked" = true ] && [ "$apply" = true ]; then
    say "Removing the ReadOnly lock $lock from $rg: the identities group has no lock any more (ADR-0089), and nothing puts it back."
    az lock delete --subscription "$sub" --resource-group "$rg" --name "$lock" 2> "$work/az.err" ||
      fail "could not remove the lock $lock from $rg ($(az_error)): it needs Owner (or User Access Administrator) on $sub, as the bootstrap does."
  fi
  if [ "$apply" = true ] && [ -s "$work/prune/deletes.tsv" ]; then
    prune_delete "$work/prune" || fail "a federated credential above could not be deleted, so nothing was deployed: run the same command again (ADR-0092 section 6)."
  fi
  deploy_sub bootstrap "$json" "$sub" "$dep" "$loc" || exit 1
  preview_note
  if [ "$apply" = true ] && [ "$pass" = 1 ] && [ "$(fact_of scmProvider)" = github ]; then
    say "Next: the other environments' bootstraps, instance.sh sync, instance.sh github environments (the variables of each provisioning identity), then instance.sh github-apps (the App keys go into the host's vault)."
  elif [ "$apply" = true ] && [ "$pass" = 1 ]; then
    say "Next: the other environments' bootstraps, instance.sh sync, then instance.sh ado connections; once they exist, the same instance.sh bootstrap <env> --apply in each environment deploys pass 2 (their federated credentials)."
  fi
}

# github_ids: on a GitHub instance, the organisation's and <prefix>-platform-config's IDs (the --output of platform
# github bootstrap plan --phase config, with the person's GitHub token), which the bootstrap's federated credentials
# for core's platform and provisioning workflows name (ADR-0081 section 6, ADR-0090 section 4): --github onto cmd_bootstrap's args. Without a token, or
# before platform-config exists, the bootstrap runs without them and says how to add them; it never fails on it.
github_ids() {
  local rc=0 ids
  gh_target
  gh_token
  if [ -z "$token" ]; then
    say "Note: no GitHub token (gh auth login --hostname $gh_host, or export GITHUB_TOKEN): this bootstrap runs without the federated credentials of core's platform and provisioning workflows; run it again with a token to add them."
    return 0
  fi
  say "Reading the organisation's and $prefix-platform-config's IDs on GitHub (platform github bootstrap plan --phase config) ..."
  gh_bootstrap plan config --output "$work/github-ids.json" > "$work/github-ids.log" 2>&1 || rc=$?
  ids="$(node -e '
let j = {};
try { j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
const ok = (n) => Number.isSafeInteger(n) && n > 0;
const repo = j.config && j.config.repository;
process.stdout.write(!ok(j.organizationId) ? "org" : repo && ok(repo.id) ? "yes" : "no");' "$work/github-ids.json" 2> /dev/null || true)"
  case "$ids" in
    yes)
      args+=(--github "$work/github-ids.json")
      say "The identities get the federated credentials of core's platform and provisioning workflows from $prefix-platform-config (ADR-0081 section 6, ADR-0090 section 4)."
      ;;
    no)
      say "Note: $prefix-platform-config doesn't exist yet: this bootstrap runs without the federated credentials of core's platform and provisioning workflows; a run after instance.sh github config --apply adds them."
      ;;
    *)
      grep -E '^(blocked|warn) ' "$work/github-ids.log" >&2 || true
      say "Note: the organisation's ID could not be read on GitHub (exit $rc; the rows above say why): this bootstrap runs without the federated credentials of core's platform and provisioning workflows; run it again once instance.sh github config passes."
      ;;
  esac
}

# --- a removed environment on GitHub (ADR-0092 section 6) -----------------------------------------
# An environment instance.yaml no longer names leaves its federated credentials and its GitHub environments behind. The
# owner's commands remove them, credentials first: bootstrap <env> (its own), bootstrap <host> (the Entra provisioning
# identity's), then github environments. platform-config's history of instance.yaml, read through GitHub, says which
# subscriptions and names the environment held; `platform instance prune` decides from what is read here, and each
# credential goes only when its issuer and expression name this instance's platform-config.
# The credentials are read and deleted at the API version the bootstrap writes them with (bootstrap-identities.bicep).
# Verify in sandbox: GH-50 (the list's answer shape and its nextLink, the not-found codes, a gone subscription's error).
arm=https://management.azure.com
fic_api=2025-01-31-preview
# fic_url <subscription> <group> <identity> [<credential>]: the identity's federated credentials (or one of them).
fic_url() {
  printf '%s/subscriptions/%s/resourceGroups/%s/providers/Microsoft.ManagedIdentity/userAssignedIdentities/%s/federatedIdentityCredentials%s?api-version=%s' \
    "$arm" "$1" "$2" "$3" "${4:+/$4}" "$fic_api"
}
# prune_history <dir>: platform-config's history of instance.yaml through GitHub, with $token, into <dir>/history.json
# (platform github removed-environments prints what it read), and the subscriptions acknowledged as gone
# (--gone-subscription) into <dir>/gone.txt, which platform instance prune checks against that history; its exit code.
prune_history() {
  mkdir -p "$1/credentials" "$1/records/deployments"
  rm -f "$1/gone.txt"
  if [ "${#gone_subs[@]}" -gt 0 ]; then printf '%s\n' "${gone_subs[@]}" > "$1/gone.txt"; fi
  GITHUB_TOKEN="$token" platform_cli github removed-environments --instance "$instance" --output "$1/history.json"
}
# prune_credentials <dir> --env <env>|--entra|--all: the federated credentials of each identity platform instance prune
# names, into <dir>/credentials/<stem>.json; an identity or group that doesn't exist .absent, any other answer .error
# (the plan blocks on it). 1 when the CLI refused (its reason on stderr).
prune_credentials() {
  local dir="$1" kind sub rg name stem reads rc
  shift
  reads="$(platform_cli instance prune reads --instance "$instance" --state "$dir" "$@")" || return 1
  while read -r kind sub rg name stem; do
    [ "$kind" = credentials ] || continue
    rc=0
    az rest --method get --url "$(fic_url "$sub" "$rg" "$name")" --output json < /dev/null > "$dir/credentials/$stem.json" 2> "$work/az.err" || rc=$?
    [ "$rc" -ne 0 ] || continue
    rm -f "$dir/credentials/$stem.json"
    if grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$work/az.err"; then
      : > "$dir/credentials/$stem.absent"
    else
      az_error > "$dir/credentials/$stem.error"
    fi
  done <<< "$reads"
}
# prune_records <dir>: the Entra records groups rg-<prefix>-entra-<env> of the host's subscription (<dir>/records/groups.txt,
# one environment a line) and the deployments of each one whose environment hosts no app any more
# (<dir>/records/deployments/<env>.txt, a directory of their own: an environment may be named groups); a read that fails
# leaves .error, and the credential waits for it.
prune_records() {
  local dir="$1" names n e
  if ! names="$(az group list --subscription "$host_sub" --query "[?starts_with(name, '$entra_rg-')].name" --output tsv 2> "$work/az.err")"; then
    az_error > "$dir/records/groups.error"
    return 0
  fi
  : > "$dir/records/groups.txt"
  while IFS= read -r n; do
    e="${n,,}"
    e="${e#"$entra_rg"-}"
    if [ -z "$n" ] || ! [[ $e =~ ^[a-z][a-z0-9]{1,7}$ ]]; then continue; fi
    printf '%s\n' "$e" >> "$dir/records/groups.txt"
    if [ "${fact[env.$e.hostsApps]:-}" = true ]; then continue; fi
    if ! az deployment group list --subscription "$host_sub" --resource-group "$n" --query "[].name" --output tsv < /dev/null > "$dir/records/deployments/$e.txt" 2> "$work/az.err"; then
      rm -f "$dir/records/deployments/$e.txt"
      az_error > "$dir/records/deployments/$e.error"
    fi
  done <<< "$names"
}
# prune_plan <dir> --env <env>|--entra: platform instance prune plan (its rows printed), the deletes in <dir>/deletes.tsv;
# its exit code (1: a credential couldn't be read).
prune_plan() {
  local dir="$1"
  shift
  rm -f "$dir/deletes.tsv"
  platform_cli instance prune plan --instance "$instance" --state "$dir" "$@" --deletes "$dir/deletes.tsv"
}
# prune_delete <dir>: each credential of <dir>/deletes.tsv deleted, one at a time; a group that still has the ReadOnly
# lock of a bootstrap before ADR-0089 loses it first, as the bootstrap does. 1 when one failed.
prune_delete() {
  local dir="$1" sub rg name cred failed=0 lock done_groups=" "
  lock="$(fact_of identitiesLock)"
  while IFS=$'\t' read -r sub rg name cred; do
    [ -n "$cred" ] || continue
    if [[ $done_groups != *" $sub/$rg "* ]]; then
      done_groups="$done_groups$sub/$rg "
      if az lock show --subscription "$sub" --resource-group "$rg" --name "$lock" --output none < /dev/null > /dev/null 2>&1; then
        say "Removing the ReadOnly lock $lock from $rg: the identities group has no lock any more (ADR-0089), and nothing puts it back."
        if ! az lock delete --subscription "$sub" --resource-group "$rg" --name "$lock" < /dev/null 2> "$work/az.err"; then
          say "FAILED   the lock $lock of $rg: $(az_error)"
          failed=1
          continue
        fi
      fi
    fi
    if az rest --method delete --url "$(fic_url "$sub" "$rg" "$name" "$cred")" --output none < /dev/null 2> "$work/az.err"; then
      say "deleted  $name: $cred (subscription $sub)"
    else
      say "FAILED   $name: $cred (subscription $sub): $(az_error)"
      failed=1
    fi
  done < "$dir/deletes.tsv"
  return "$failed"
}
# bootstrap_removed <env>: bootstrap of an environment instance.yaml no longer names, on GitHub: nothing is deployed. Its
# own credentials (github-platform-<env>[-plan], github-provisioning-<env>) on its provisioning identity in every
# subscription and naming platform-config's history gives it: the plan, and with --apply the deletes.
bootstrap_removed() {
  local env="$1" dir="$work/prune" rc=0
  [[ $env =~ ^[a-z][a-z0-9]{1,7}$ ]] || die "bootstrap takes an environment's name (environments: ${environments[*]})."
  gh_prepare
  needs "read access to $prefix-platform-config on GitHub (your token: its history of instance.yaml); Reader on $env's identities group in each subscription that history names for the plan, and Owner there for --apply, as its bootstrap needed (ADR-0092 section 6)."
  say "instance.yaml has no environment $env: nothing is deployed. Its federated credentials are removed instead, in the subscriptions and names $prefix-platform-config's history of instance.yaml gives it (ADR-0092 section 6)."
  prune_history "$dir" || fail "could not read $prefix-platform-config's history of instance.yaml on GitHub (above)."
  prune_credentials "$dir" --env "$env" || exit 1
  prune_plan "$dir" --env "$env" || rc=$?
  [ "$rc" -le 1 ] || exit "$rc"
  if [ "$apply" = true ] && [ -s "$dir/deletes.tsv" ]; then
    prune_delete "$dir" || rc=1
  elif [ -s "$dir/deletes.tsv" ]; then
    preview_note
  fi
  if [ "$rc" -eq 0 ]; then
    say "Next: instance.sh bootstrap $host (the Entra provisioning identity's github-entra-$env, if $env hosted apps), then instance.sh github environments ($env's GitHub environments in $prefix-platform-config): each a plan, then with --apply."
  fi
  exit "$rc"
}
# prune_entra_plan: the host's bootstrap on GitHub: the Entra provisioning identity's github-entra-<env> of environments
# that host no app any more, planned, the deletes in $work/prune/deletes.tsv (cmd_bootstrap deletes them with --apply,
# before it deploys). Without a GitHub token, or when the history or the identity can't be read, a note: nothing is
# removed, the bootstrap goes on, and instance.sh status (B49) shows what remains.
prune_entra_plan() {
  local dir="$work/prune" rc=0 left="nothing was removed; instance.sh status (step B49) shows what remains"
  if [ -z "$token" ]; then
    say "Note: without a GitHub token the Entra provisioning identity's credentials of removed environments are not checked (ADR-0092 section 6): $left."
    return 0
  fi
  say "Checking the Entra provisioning identity's credentials github-entra-<env> of environments that host no app any more (ADR-0092 section 6) ..."
  if ! prune_history "$dir" > "$work/prune-history.log" 2>&1; then
    say "Note: $prefix-platform-config's history of instance.yaml could not be read, so they are not checked ($left): $(tr -s '\n' ' ' < "$work/prune-history.log" | cut -c1-300)"
    return 0
  fi
  if ! prune_credentials "$dir" --entra 2> "$work/prune.err"; then
    say "Note: they are not checked ($left): $(tr -s '\n' ' ' < "$work/prune.err" | cut -c1-300)"
    return 0
  fi
  prune_records "$dir"
  prune_plan "$dir" --entra || rc=$?
  [ "$rc" -le 1 ] || fail "platform instance prune plan failed (exit $rc)."
  if [ "$rc" -ne 0 ]; then say "Note: what couldn't be read above is neither deleted nor kept for good: this bootstrap goes on, and runs it again; instance.sh status (step B49) shows what remains."; fi
  if [ "$apply" != true ] && [ -s "$dir/deletes.tsv" ]; then say "--apply deletes the credentials marked extra above, one at a time, before it deploys."; fi
}
# github_prune: before the phase environments: platform-config's history and, when it holds an environment instance.yaml
# no longer names, the credentials of every identity that may name its GitHub environments, into $work/prune; 1 (a note
# says why) when the history can't be read: the phase then lists those environments as not checked.
github_prune() {
  local dir="$work/prune"
  rm -rf "$dir"
  say "Reading $prefix-platform-config's history of instance.yaml for environments it no longer names (ADR-0092 section 6) ..."
  if ! prune_history "$dir" > "$work/prune-history.log" 2>&1; then
    say "Note: it could not be read, so their GitHub environments are not checked: $(tr -s '\n' ' ' < "$work/prune-history.log" | cut -c1-300)"
    return 1
  fi
  grep -E '^(removed|pending|note) ' "$work/prune-history.log" || true
  if grep -q '^removed ' "$work/prune-history.log"; then
    say "Reading the federated credentials that may still name their GitHub environments (Reader on the identities groups) ..."
    prune_credentials "$dir" --all || return 1
  fi
}

# --- roles, Graph permissions, portal registration, audit alert -----------------------------------
cmd_roles() {
  local json
  needs "Owner or User Access Administrator on every environment subscription ($(fact_of subscriptions)); deployed from the portal host's subscription $host_sub."
  json="$(platform_cli instance inputs roles --instance "$instance")"
  deploy_sub roles "$json" "$host_sub" "$(fact_of rolesDeployment)" "$host_loc"
  preview_note
}
cmd_entra_permissions() {
  local json file
  needs "Privileged Role Administrator or Global Administrator in tenant $tenant (Microsoft Graph application permissions, the identity team), and the right to deploy into $entra_rg."
  file="$(host_outputs)"
  json="$(platform_cli instance inputs entra-permissions --instance "$instance" --outputs "$host=$file")"
  deploy_group entra-permissions "$json" "$host_sub" "$entra_rg" "$(fact_of entraPermissionsDeployment)" validate
  preview_note
}
cmd_portal_registration() {
  local json file dep args=() uri
  dep="$(fact_of portalDeployment)"
  needs "Cloud Application Administrator or Application Administrator in tenant $tenant, and the right to deploy into $entra_rg. Running it is the tenant's admin consent for the portal's delegated permissions and the platform CLI's (apps.read, ADR-0075): review them first (infra/entra/portal-registration.bicep)."
  file="$(host_outputs)"
  # The redirect URI is the portal's own host name (ADR-0071), known from instance.yaml; only a portal without
  # one needs pass 1's Container App address, and the CLI says so when the deployment is missing.
  if sub_outputs "$host_sub" "$dep" "$work/portal.json"; then
    args+=(--portal-outputs "$work/portal.json")
  else
    say "Note: no portal deployment $dep yet: the redirect URI comes from the portal's own host name in $instance."
  fi
  for uri in ${dev_uris[@]+"${dev_uris[@]}"}; do args+=(--dev-redirect-uri "$uri"); done
  json="$(platform_cli instance inputs portal-registration --instance "$instance" --outputs "$host=$file" ${args[@]+"${args[@]}"})"
  deploy_group portal-registration "$json" "$host_sub" "$entra_rg" "$(fact_of registrationDeployment)" validate
  preview_note
  if [ "$apply" = true ]; then say "Next: instance.sh sync --apply (portal.clientId), in a pull request to platform-config."; fi
}
# The hosted portal demo (ADR-0079): its registration and its Easy Auth secret, only when instance.yaml turns it on.
demo_on() {
  [ "$(fact_of demoEnabled)" = true ] \
    || fail "instance.yaml doesn't turn the hosted demo on (demo.enabled true, ADR-0079): set it first, with its access group and host name (docs/runbooks/hosted-demo.md)."
}
cmd_demo_registration() {
  local json
  demo_on
  needs "Cloud Application Administrator or Application Administrator in tenant $tenant, and the right to deploy into $entra_rg. Running it is the tenant's consent for the demo's sign-in scopes (openid profile email User.Read) and assigns its access group: review infra/entra/demo-registration.bicep first."
  json="$(platform_cli instance inputs demo-registration --instance "$instance")"
  deploy_group demo-registration "$json" "$host_sub" "$entra_rg" "$(fact_of demoRegistrationDeployment)" validate
  preview_note
  if [ "$apply" = true ]; then say "Next: instance.sh demo-secret --apply (its Easy Auth secret), then instance.sh sync --apply (demo.clientId), in a pull request to platform-config."; fi
}
# demo-secret: as the provisioning pipeline's entra stage does for an app (ADR-0035), with the person's own tokens:
# platform provisioning easyauth-secret adds a password to the demo registration (Graph, 180 days) and hands it to the
# kvset job of the managed-network External-only CAE of the demo's environment (demo.environment, else the host),
# which writes the demo's secret (easyauth-portal, the reserved slug's) to that environment's public vault. The value lives only in the CLI's memory. Re-run it before the
# secret expires (the platform pipeline's plan reads nothing of the value; this preview shows the expiry); each run
# adds a password, and the earlier ones expire on their own.
cmd_demo_secret() {
  local dep_reg dep_plat client prg vault job secret id exp rc rg app rev arm graph demo_env demo_sub
  demo_on
  demo_env="$(fact_of demoEnvironment)"
  demo_sub="$(fact_of "env.$demo_env.subscriptionId")"
  dep_reg="$(fact_of demoRegistrationDeployment)"
  dep_plat="$(fact_of "env.$demo_env.platformDeployment")"
  needs "Cloud Application Administrator or Application Administrator in tenant $tenant (or owner of the demo registration), and Contributor on the kvset job of the External-only CAE in the platform resource group of $demo_env, the demo's environment (it writes the vault, ADR-0035); with --apply also on rg of the demo, for the restart."
  group_outputs "$host_sub" "$entra_rg" "$dep_reg" "$work/demo-registration.json" \
    || fail "no hosted demo registration yet ($dep_reg in $entra_rg: $(az_error)): run instance.sh demo-registration --apply first."
  sub_outputs "$demo_sub" "$dep_plat" "$work/platform.json" \
    || fail "no platform deployment $dep_plat yet (subscription $demo_sub: $(az_error)): run the platform pipeline of $demo_env first."
  client="$(output_value "$work/demo-registration.json" clientId)"
  prg="$(output_value "$work/platform.json" platformResourceGroupName)"
  vault="$(output_value "$work/platform.json" environmentKeyVaults.public)"
  job="$(output_value "$work/platform.json" kvsetJobs.externalOnly)"
  [ -n "$client" ] || fail "the deployment $dep_reg has no clientId output."
  if [ -z "$prg" ] || [ -z "$vault" ] || [ -z "$job" ]; then
    fail "the platform deployment $dep_plat has no public environment vault or no kvset job of the External-only CAE: the hosted demo needs the External-only mode on the Azure-managed network in $demo_env (ADR-0079), and the platform pipeline's pass 2."
  fi
  secret="$(fact_of demoSecretName)"
  id="/subscriptions/$demo_sub/resourceGroups/$prg/providers/Microsoft.KeyVault/vaults/$vault/secrets/$secret"
  rc=0
  exp="$(az resource show --ids "$id" --query properties.attributes.exp --output tsv 2> "$work/az.err")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    info "the secret $secret exists in $vault, expires $(date -u -d "@${exp%%.*}" +%Y-%m-%d 2> /dev/null || printf '%s' "$exp")"
  elif grep -Eq 'NotFound' "$work/az.err"; then
    info "the secret $secret is not in $vault yet"
  else
    fail "could not read the secret $secret in $vault: $(az_error)"
  fi
  if [ "$apply" != true ]; then
    plan "a new password of the demo registration $client (180 days), written as $secret in $vault by the kvset job ${job##*/}; then the demo's revision restarted, if it runs"
    preview_note
    return 0
  fi
  # The person's tokens, only in the CLI's environment (never on a command line or in a file).
  arm="$(az account get-access-token --resource https://management.azure.com/ --query accessToken --output tsv)"
  graph="$(az account get-access-token --resource-type ms-graph --query accessToken --output tsv)"
  SAF_ARM_TOKEN="$arm" SAF_GRAPH_TOKEN="$graph" platform_cli provisioning easyauth-secret --client-id "$client" --job "$job" \
    --secret-name "$secret" --vault "$vault" --display-name "easyauth-$demo_env" --output "$work/demo-secret.json"
  say "Written: $secret in $vault (expires $(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).endDateTime))' "$work/demo-secret.json"))."
  # Easy Auth reads the new version when the revision restarts (ADR-0041); a demo not deployed yet reads it at its start.
  rg="$(fact_of demoResourceGroup)"
  app="$(fact_of demoContainerApp)"
  rc=0
  rev="$(az containerapp show --subscription "$demo_sub" --resource-group "$rg" --name "$app" --query properties.latestRevisionName --output tsv 2> "$work/az.err")" || rc=$?
  if [ "$rc" -eq 0 ] && [ -n "$rev" ]; then
    az containerapp revision restart --subscription "$demo_sub" --resource-group "$rg" --name "$app" --revision "$rev" --output none
    say "Restarted $app ($rev): the demo's sign-in uses the new secret."
  else
    say "The demo's Container App $app is not deployed yet: the platform pipeline of $demo_env deploys it once demo.clientId is in instance.yaml (instance.sh sync --apply)."
  fi
}

cmd_audit_alert() {
  local json file dep old ws ws_loc ws_sub ws_rg args=() group
  dep="$(fact_of platformDeployment)"
  needs "the tenant's identity team with the platform team: Contributor (or Monitoring Contributor and deployment rights, which includes deleting the deployment record from before ADR-0084) on the workspace's resource group, read on the workspace; an Entra diagnostic setting that sends AuditLogs to the workspace (Security Administrator)."
  file="$(host_outputs)"
  sub_outputs "$host_sub" "$dep" "$work/platform.json" ||
    fail "no platform deployment $dep yet (subscription $host_sub: $(az_error)): run the platform pipeline of $host first (onboarding step 7)."
  if [ -n "$workspace" ]; then
    ws="$workspace"
    ws_loc="$(az resource show --ids "$ws" --query location --output tsv)"
    args+=(--workspace "$ws" --workspace-location "$ws_loc")
  else
    ws="$(az deployment sub show --subscription "$host_sub" --name "$dep" --query properties.outputs.logAnalyticsWorkspaceId.value --output tsv)"
  fi
  [[ $ws =~ ^/subscriptions/([^/]+)/resource[Gg]roups/([^/]+)/ ]] || fail "the workspace $ws is not a resource ID."
  ws_sub="${BASH_REMATCH[1]}"
  ws_rg="${BASH_REMATCH[2]}"
  for group in ${action_groups[@]+"${action_groups[@]}"}; do args+=(--action-group "$group"); done
  if [ "${#action_groups[@]}" -eq 0 ]; then
    say "Note: the alerts notify only the platform team's action group; add the identity team's with --action-group <id> (they own the alert, ADR-0023)."
  fi
  json="$(platform_cli instance inputs entra-audit-alert --instance "$instance" --outputs "$host=$file" --platform-outputs "$work/platform.json" ${args[@]+"${args[@]}"})"
  deploy_group entra-audit-alert "$json" "$ws_sub" "$ws_rg" "$(fact_of entraAuditDeployment)" what-if
  # The record from before ADR-0084 (entra-audit-alert, no prefix) goes away once the new one is deployed; deleting a
  # deployment record changes none of the resources, so the alerts stay (ADR-0084 section 14, Q7).
  old="$(fact_of auditAlertDeployment)"
  if record_exists "$ws_sub" "$old" "$ws_rg"; then
    if [ "$apply" = true ]; then
      say "== az deployment group delete --name $old (subscription $ws_sub, resource group $ws_rg): the record from before ADR-0084; the alerts stay"
      az deployment group delete --subscription "$ws_sub" --resource-group "$ws_rg" --name "$old" --output none
    else
      say "The record $old (before ADR-0084) is removed by --apply, once $(fact_of entraAuditDeployment) has deployed: the alerts stay."
    fi
  fi
  preview_note
}

# --- Azure DevOps ---------------------------------------------------------------------------------
cmd_ado() {
  local phase="${positional[1]}" action=plan phases=() p rc worst=0
  declare -A last=()
  [ "$(fact_of scmProvider)" = azureDevOps ] || fail "instance.yaml scm.provider is $(fact_of scmProvider), not azureDevOps: instance.sh ado is for instances on Azure DevOps; on GitHub run instance.sh github (ADR-0081)."
  case "$phase" in
    projects | core | config | connections | pipeline | grants | policies) phases=("$phase") ;;
    all)
      # projects first: the platform and apps projects every other phase reads (ADR-0069). Then core: its
      # repository and the tag protection (ADR-0067); it never pushes (instance.sh core does). Then config:
      # platform-config, seeded only while it has no commit (ADR-0069).
      phases=(projects core config connections pipeline grants policies)
      # ADR-0051: with pullRequest the connections run again once the policies exist (the Approval check goes).
      if [ "$(fact_of entraChanges)" = pullRequest ]; then phases+=(connections); fi
      # ADR-0049: grants again once the policies exist. The portal's Edit queue build configuration on \platform\provisioning
      # is granted only while the project limits queue-time variables (the policies phase sets that), so the first run withholds it.
      phases+=(grants)
      ;;
    *) die "ado takes a phase: projects, core, config, connections, pipeline, grants, policies or all." ;;
  esac
  if [ "$apply" = true ]; then action=apply; fi
  local creator="Create new projects in the Azure DevOps organisation (Project Collection Administrators have it), with your own token"
  local admin="Azure DevOps Project Administrator of the platform project, with your own token (Edit policies for policies; before grants an organisation administrator adds id-$prefix-portal to the organisation, and id-$prefix-ado-automation too unless you may add users there)"
  case "$phase" in
    projects) needs "$creator." ;;
    all) needs "$creator; then $admin." ;;
    *) needs "$admin." ;;
  esac
  # The phases projects and config run before any bootstrap (onboarding step 3) and read no identity.
  if [ "$phase" = projects ] || [ "$phase" = config ]; then identity_args=(); else read_identities; fi
  ado_prepare
  for p in "${phases[@]}"; do
    say "== platform ado bootstrap $action --phase $p"
    rc=0
    ado_bootstrap "$action" "$p" || rc=$?
    [ "$rc" -lt 2 ] || fail "platform ado bootstrap $action --phase $p failed (exit $rc)."
    last[$p]=$rc
  done
  for p in "${!last[@]}"; do [ "${last[$p]}" -le "$worst" ] || worst="${last[$p]}"; done
  if [ "$action" = plan ]; then say "That was the plan. Read it, then run the same command with --apply."; fi
  exit "$worst"
}

# --- GitHub (ADR-0081) ----------------------------------------------------------------------------
cmd_github() {
  local phase="${positional[1]}" action=plan phases=() p rc worst=0 prune_args=()
  if [ "$phase" = repository ]; then
    github_repository "${positional[2]}"
    exit 0
  fi
  case "$phase" in
    organization | teams | core | config | environments) phases=("$phase") ;;
    # The organisation first (its property saf-instance marks every repository the later phases create), then the
    # platform team (core's and platform-config's access, platform-config's code owners, the environments' reviewers).
    all) phases=(organization teams core config environments) ;;
    *) die "github takes a phase (organization, teams, core, config, environments or all), or repository <slug>." ;;
  esac
  if [ "$apply" = true ]; then action=apply; fi
  gh_prepare
  needs "an owner of the GitHub organisation $gh_org, with your own token (gh auth token; scopes repo, workflow and admin:org: gh auth refresh -h $gh_host -s workflow,admin:org)."
  if [ "$phase" = environments ] || [ "$phase" = all ]; then
    needs "an Azure sign-in (az login) with Reader: on each environment subscription (its bootstrap's outputs), and on the identities group in each subscription platform-config's history names for a removed environment (its federated credentials, ADR-0092 section 6)."
  fi
  # The environments' variables name each environment's provisioning identity: the bootstraps' outputs (ADR-0081
  # section 6). An environment without a bootstrap gets none, and the phase says which bootstrap to run.
  identity_args=()
  if [ "$phase" = environments ] || [ "$phase" = all ]; then read_identities; fi
  for p in "${phases[@]}"; do
    say "== platform github bootstrap $action --phase $p"
    rc=0
    if [ "$p" = environments ]; then
      # A removed environment's GitHub environments go once no credential names them (ADR-0092 section 6).
      prune_args=()
      if github_prune; then prune_args=(--prune "$work/prune"); fi
      gh_bootstrap "$action" "$p" ${identity_args[@]+"${identity_args[@]}"} ${prune_args[@]+"${prune_args[@]}"} || rc=$?
    else
      gh_bootstrap "$action" "$p" || rc=$?
    fi
    [ "$rc" -lt 2 ] || fail "platform github bootstrap $action --phase $p failed (exit $rc)."
    [ "$rc" -le "$worst" ] || worst="$rc"
  done
  if [ "$action" = plan ]; then say "That was the plan. Read it, then run the same command with --apply."; fi
  if [ "$phase" = all ] || [ "$phase" = config ]; then
    say "Next: instance.sh bootstrap <env> --apply in every environment (it reads $prefix-platform-config's IDs for the federated credentials of core's platform and provisioning workflows), instance.sh github environments, then instance.sh github-apps (docs/runbooks/onboard-instance.md)."
  fi
  exit "$worst"
}

# --- the first app repository on GitHub (ADR-0090 section 6) ---------------------------------------
# While the automation App is installed nowhere, an organisation owner creates the first app's or website's repository
# and selects it on the App's installation page; the App creates every later one itself. platform github repository plan
# decides and builds the create call's body (src/github/repository.ts, the App's call too); this script makes the one
# gh call with it (ADR-0088).
gh_error() { tr -s '\n' ' ' < "$work/gh.err" | cut -c1-300; }
declare -A repo_plan=()
# github_repository_plan <slug>: the CLI's fixed fields (action, repository, path, installPage) into repo_plan, the
# create call's body into $work/repository.json; its refusal (exit 1) stops here, its own lines already on stderr.
github_repository_plan() {
  local out line rc=0
  out="$(GITHUB_TOKEN="$token" platform_cli github repository plan --instance "$instance" --slug "$1" --body "$work/repository.json")" || rc=$?
  [ "$rc" -eq 0 ] || fail "platform github repository plan stopped (exit $rc): the lines above say why."
  repo_plan=()
  while IFS= read -r line; do
    if [ -n "$line" ]; then repo_plan["${line%%=*}"]="${line#*=}"; fi
  done <<< "$out"
}
# github_repository <slug>: the plan; with --apply the create call (gh api, the person's token in its environment
# only: GH_TOKEN, which gh uses for github.com and the subdomains of ghe.com), the repository read back, then the
# installation page.
github_repository() {
  local slug="$1"
  [[ "$slug" =~ ^[a-z](-?[a-z0-9])+$ ]] || die "github repository takes an app's slug (apps/<slug>/app.yaml next to $instance)."
  gh_prepare
  needs "an owner of the GitHub organisation $gh_org, with your own token (gh auth token; scopes repo and admin:org) and the GitHub CLI (gh): the repository gets the organisation's properties saf-instance and saf-delivery as it is created (a website's also saf-website, ADR-0091), and an owner installs the automation App on it (ADR-0090 section 6)."
  github_repository_plan "$slug"
  case "${repo_plan[action]:-}" in
    exists) say "${repo_plan[repository]} exists, marked as the instance's: nothing to create." ;;
    create)
      if [ "$apply" != true ]; then
        say "Plan: create ${repo_plan[repository]} in one call (POST ${repo_plan[path]}, this body), then select it on the automation App's installation page:"
        cat "$work/repository.json"
        say "That was the plan. Read it, then run the same command with --apply."
        return
      fi
      command -v gh > /dev/null 2>&1 || fail "the GitHub CLI (gh) is not installed: it makes the create call."
      say "== gh api --method POST ${repo_plan[path]}"
      GH_TOKEN="$token" gh api --hostname "$gh_host" --method POST "${repo_plan[path]}" --input "$work/repository.json" > /dev/null 2> "$work/gh.err" ||
        fail "could not create ${repo_plan[repository]} ($(gh_error)). Run instance.sh github repository $slug --apply again: it reads the repository first."
      github_repository_plan "$slug"
      [ "${repo_plan[action]:-}" = exists ] || fail "${repo_plan[repository]} isn't there after the create call: look at it on GitHub, then run this again."
      ok "created ${repo_plan[repository]}, marked as the instance's."
      ;;
    *) fail "internal: platform github repository plan answered an action this script doesn't know (${repo_plan[action]:-none})." ;;
  esac
  # The organisation ruleset {prefix}-checks only for private app repositories, and only once core's release has its
  # check workflow (src/github/bootstrap.ts checksRulesetRow).
  local rulesets visibility
  visibility="$(fact_of githubRepositoryVisibility)"
  if [ "$visibility" = private ]; then
    rulesets="the organisation ruleset $prefix-workflows (B46), and $prefix-checks (B48) once $prefix-core has a release with core's check workflow"
  else
    rulesets="the organisation ruleset $prefix-workflows (B46); it makes no $prefix-checks (B48) for $visibility app repositories"
  fi
  say "Next: open ${repo_plan[installPage]} in a browser signed in to $gh_host as an owner of $gh_org, choose $gh_org, Only select repositories, and select ${repo_plan[repository]} (never $prefix-platform-config or $prefix-core, ADR-0086). Then instance.sh status: step B47 is done once the App is installed there, and instance.sh github organization --apply makes $rulesets."
}

# --- the GitHub Apps (ADR-0081 sections 6 and 10) --------------------------------------------------
# The App keys' vault sits in the host's identities group. The person who creates the Apps imports their keys with Key
# Vault Crypto Officer on that group: the platform administrator's standing role, which rotates the keys later too
# (ADR-0089). It is given there when the person holds it neither there nor above, and stays.
# The Key Vault token is not this script's business: platform github apps create asks az for it itself, whenever it needs
# one (it waits up to an hour for the person's clicks, and a token from az may live only minutes), so no token is fetched,
# kept in a file or put into the CLI's environment here, and one the person's shell holds (AZURE_KEYVAULT_TOKEN) is unset.

# github_app <role>: the name proposed for the instance's GitHub App (naming.bicep githubApp): {prefix}-{org}-{role},
# the organisation's login in lower case cut to fit GitHub's 34 characters, without a hyphen at the cut.
github_app() {
  local suffix="-$1" org
  org="$(printf '%s' "$gh_org" | tr '[:upper:]' '[:lower:]')"
  org="${org:0:$((34 - ${#prefix} - 1 - ${#suffix}))}"
  printf '%s-%s%s' "$prefix" "${org%-}" "$suffix"
}

cmd_github_apps() {
  local file keys vault_name vault_uri scope me existing tries=0 rc=0
  gh_target
  scope="/subscriptions/$host_sub/resourceGroups/$(fact_of "env.$host.identitiesResourceGroup")"
  needs "Owner of the portal host's subscription $host_sub, or Key Vault Crypto Officer on $scope already (the App keys' vault is there), and an owner of the GitHub organisation $gh_org (Create both Apps and install the portal App on GitHub)."
  file="$(host_outputs)"
  keys="$(node -e 'const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const k = o.githubAppKeys && Object.hasOwn(o.githubAppKeys, "value") ? o.githubAppKeys.value : o.githubAppKeys;
const ok = (v) => typeof v === "string" && /^[A-Za-z0-9:\/._-]+$/.test(v);
if (k && ok(k.vaultName) && ok(k.vaultUri)) process.stdout.write(k.vaultName + " " + k.vaultUri);' "$file")"
  [ -n "$keys" ] || fail "the bootstrap of $host has no githubAppKeys (the App keys' vault): run instance.sh bootstrap $host --apply first, with this core version."
  read -r vault_name vault_uri <<< "$keys"
  if [ "$apply" != true ]; then
    say "Plan:"
    say "  1. Key Vault Crypto Officer for you on $scope, where the vault $vault_name is, unless you hold it there or above. It stays: it is the platform administrator's standing role, which rotates the keys too (ADR-0089)."
    say "  2. Wait until you can list the keys of $vault_name (a new role takes a few minutes to reach Key Vault)."
    say "  3. platform github apps create: a local page to open in a browser signed in to $gh_host; click Create for $(github_app automation) and $(github_app portal), then Install for $(github_app portal) only, on $prefix-platform-config (Only select repositories; all repositories only with scm.github.repositoryAccess all). Don't install $(github_app automation): nothing uses it before the provisioning workflow, and it is installed later on the app repositories only, never on $prefix-platform-config or $prefix-core (ADR-0086). Each private key goes from GitHub's answer straight into $vault_name, never into a file."
    say "  4. platform instance sync --github-apps: scm.github.apps (both Apps' IDs and slugs) into $instance."
    say "Then commit $instance through a pull request into $prefix-platform-config, and run instance.sh bootstrap $host --apply: it gives each key its one signer."
    say "That was the plan. Read it, then run the same command with --apply."
    exit 0
  fi
  me="$(az ad signed-in-user show --query id --output tsv 2> "$work/az.err")" || fail "could not read who you are (az ad signed-in-user show: $(az_error))."
  existing="$(az role assignment list --assignee "$me" --role "Key Vault Crypto Officer" --scope "$scope" --include-inherited --query "[].id" --output tsv 2> "$work/az.err")" ||
    fail "could not read your roles at $scope ($(az_error))."
  if [ -n "$existing" ]; then
    say "You hold Key Vault Crypto Officer on $scope or above already: used."
  else
    az role assignment create --assignee-object-id "$me" --assignee-principal-type User --role "Key Vault Crypto Officer" --scope "$scope" --output none 2> "$work/az.err" ||
      fail "could not give you Key Vault Crypto Officer on $scope ($(az_error)): you need Owner there."
    ok "Key Vault Crypto Officer for you on $scope: it stays, for the keys' rotation (ADR-0089)."
  fi
  until az keyvault key list --vault-name "$vault_name" --query "[].name" --output tsv > /dev/null 2> "$work/az.err"; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || fail "after about 5 minutes you still can't list the keys of $vault_name ($(az_error))."
    [ "$tries" -gt 1 ] || say "Waiting until the role reaches Key Vault (up to about 5 minutes) ..."
    sleep 10
  done
  ok "you can read the keys of $vault_name."
  # A token left in the person's shell would be used as it is and never renewed, which brings the failure back: the CLI
  # must ask az itself.
  unset AZURE_KEYVAULT_TOKEN
  say "== platform github apps create (open the page it prints)"
  platform_cli github apps create --organization "$gh_org" --prefix "$prefix" --vault-uri "$vault_uri" \
    --host "$gh_host" --output "$work/apps.json" || rc=$?
  if [ ! -s "$work/apps.json" ] || [ "$rc" -gt 1 ]; then
    fail "platform github apps create finished without both Apps (exit $rc): nothing written to $instance. Run instance.sh github-apps --apply again: it resumes, and an App whose key is in $vault_name is not created again."
  fi
  if [ "$rc" -eq 1 ]; then
    say "$(github_app portal) isn't installed yet, or $(github_app automation) is installed on $prefix-platform-config, $prefix-core or all repositories (the lines above say which, and where an organisation owner changes it, ADR-0086): put it right on GitHub. instance.yaml gets both Apps' IDs now; instance.sh github organization reads the installations again."
  fi
  say "== platform instance sync --github-apps"
  platform_cli instance sync --instance "$instance" --github-apps "$work/apps.json" --write
  say "Next: commit $instance through a pull request into $prefix-platform-config, then instance.sh bootstrap $host --apply: it gives each key its one signer (id-$prefix-portal and id-$prefix-github-automation)."
}

# --- core (ADR-0067) ------------------------------------------------------------------------------
# git_ado <args>: git with the person's Azure DevOps token as an HTTP header for the organisation's URLs only, from
# the environment (never on a command line), without prompting.
git_ado() {
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${org%/}/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: bearer $token" git "$@"
}
# git_anon <args>: git without credentials (no helper, no prompt): the releases repository is public.
git_anon() {
  GIT_TERMINAL_PROMPT=0 git -c credential.helper= "$@"
}
git_error() { tr -s '\n' ' ' < "$work/git.err" | cut -c1-300; }
# git_gh <args>: git with the person's GitHub token as an HTTP header for https://<host>/ only (the password of
# x-access-token, gh_prepare), from the environment (never on a command line), without prompting. TODO(verify) GH-17:
# git over HTTPS with an OAuth token of the GitHub CLI in that header.
git_gh() {
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://$gh_host/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $gh_basic" git "$@"
}
# core_plan_print: the rows of the last platform ado|github bootstrap plan --phase core.
core_plan_print() { sed '/^Federation for/,$d' "$work/core-plan.log"; }
cmd_core() {
  local version repository url rel dir list f n fields manifest_version mirror_commit tag_commit outside missing
  local have_repo core_tag core_peeled core_main rc=0 provider
  version="${positional[1]:-$(fact_of coreVersion)}"
  [[ $version =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$ ]] ||
    die "\"$version\" is not a core release (vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-rc.N)."
  provider="$(fact_of scmProvider)"
  if [ "$provider" = github ]; then
    needs "an owner of the GitHub organisation $(fact_of githubOrganization), with your own token (gh auth token; scopes repo, workflow and admin:org): only an owner creates a release tag in $prefix-core (the ruleset $prefix-core-tag-creation), the platform team only reads it (ADR-0067, ADR-0081). The download from the releases repository is anonymous."
  else
    needs "Azure DevOps Project Administrator of the platform project $(fact_of platformProject), with your own token: only Project Administrators may create tags in its repository core (ADR-0067). The download from the releases repository is anonymous."
  fi
  repository="$(fact_of coreReleasesRepository)"
  [ -n "$repository" ] || fail "instance.yaml has no coreReleases.repository: set it to the public releases repository (https://github.com/<owner>/<repository>, ADR-0067), in a pull request to platform-config."
  if [ "$provider" = github ]; then gh_prepare; else ado_prepare; fi
  url="$(fact_of coreRepositoryUrl)"
  rel="$work/release"
  dir="$work/releases.git"
  list="saf-core-$version-pipelines.sha256"
  mkdir -p "$rel"

  # 1. Anonymous download from the GitHub Release; each file must pass SHA256SUMS (its own line, listed once).
  say "== The release $version of $repository (anonymous)"
  for f in release.json SHA256SUMS "$list"; do
    curl --fail --location --proto '=https' --proto-redir '=https' --silent --show-error --max-time 300 \
      --output "$rel/$f" "$repository/releases/download/$version/$f" 2> "$work/curl.err" ||
      fail "could not download $f of $version ($repository/releases/tag/$version: $(tr -s '\n' ' ' < "$work/curl.err" | cut -c1-200)). Is $version released there?"
  done
  : > "$rel/check.sha256"
  for f in release.json "$list"; do
    n="$(awk -v f="$f" 'NF == 2 && $2 == f' "$rel/SHA256SUMS" | wc -l)"
    [ "$n" -eq 1 ] || fail "SHA256SUMS of $version lists $f $n times, not once: do not use this release."
    awk -v f="$f" 'NF == 2 && $2 == f' "$rel/SHA256SUMS" >> "$rel/check.sha256"
  done
  (cd "$rel" && sha256sum --check --strict --quiet check.sha256) > "$work/sum.err" 2>&1 ||
    fail "the download of $version doesn't match its SHA256SUMS ($(tr -s '\n' ' ' < "$work/sum.err" | cut -c1-200)): do not use it."
  ok "release.json and $list match SHA256SUMS."

  # 2. release.json names the version and the mirror commit.
  fields="$(node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const s = (v) => (typeof v === "string" && /^[0-9A-Za-z.-]+$/.test(v) ? v : "-");
process.stdout.write(s(j.version) + " " + s(j.mirror && j.mirror.commit) + "\n");' "$rel/release.json" 2> /dev/null)" ||
    fail "release.json of $version is not JSON: do not use this release."
  read -r manifest_version mirror_commit <<< "$fields"
  [ "$manifest_version" = "$version" ] || fail "release.json names the version $manifest_version, not $version: do not use this release."
  [[ $mirror_commit =~ ^[0-9a-f]{40}$ ]] ||
    fail "release.json of $version has no mirror commit (mirror.commit): a release before ADR-0067 has no mirror tag, so it can't be taken with instance.sh core."
  ok "release.json is $version; its mirror commit is $mirror_commit."

  # 3. The tag from the releases repository (anonymous): at release.json's mirror commit.
  git -c init.defaultBranch=main init --quiet --bare "$dir"
  git_anon -C "$dir" fetch --quiet --no-tags "$repository.git" "+refs/tags/$version:refs/tags/$version" 2> "$work/git.err" ||
    fail "could not fetch the tag $version from $repository.git ($(git_error))."
  tag_commit="$(git -C "$dir" rev-parse --verify --quiet "refs/tags/$version^{commit}")" || fail "the tag $version of $repository is not a commit."
  [ "$tag_commit" = "$mirror_commit" ] ||
    fail "the tag $version of $repository is at $tag_commit, but release.json's mirror.commit is $mirror_commit: do not use this release (tell the core maintainers)."
  ok "the tag $version of $repository is at the mirror commit."

  # 4. The commit's files: regular files only, exactly the pipelines list, each with its SHA-256 (a checkout of it,
  # raw: no attribute of the person's git or of the tree converts or leaves out a file).
  git -C "$dir" ls-tree -r --full-tree "$tag_commit" > "$work/tree.txt"
  if grep -qvE $'^100(644|755) blob [0-9a-f]{40}\t' "$work/tree.txt"; then
    fail "the mirror commit of $version holds something that isn't a regular file (a symlink or a submodule): do not use it."
  fi
  cut -f2- "$work/tree.txt" | LC_ALL=C sort > "$work/paths.commit"
  cut -c67- "$rel/$list" | LC_ALL=C sort > "$work/paths.list"
  outside="$(LC_ALL=C comm -23 "$work/paths.commit" "$work/paths.list" | head -n 5 | paste -sd ' ' -)"
  [ -z "$outside" ] || fail "the mirror commit of $version has files outside the pipelines list ($outside): do not use it."
  missing="$(LC_ALL=C comm -13 "$work/paths.commit" "$work/paths.list" | head -n 5 | paste -sd ' ' -)"
  [ -z "$missing" ] || fail "the mirror commit of $version lacks files of the pipelines list ($missing): do not use it."
  mkdir -p "$work/tree" "$dir/info"
  printf '* -text !eol -filter -ident -export-ignore -export-subst !working-tree-encoding\n' > "$dir/info/attributes"
  git -C "$dir" -c core.autocrlf=false archive --format=tar "$tag_commit" | tar -x -C "$work/tree"
  (cd "$work/tree" && sha256sum --check --strict --quiet "$rel/$list") > "$work/sum.err" 2>&1 ||
    fail "the mirror commit of $version doesn't match its pipelines list ($(tr -s '\n' ' ' < "$work/sum.err" | cut -c1-200)): do not use it."
  ok "the mirror commit's $(wc -l < "$work/paths.list") files are exactly the pipelines list, each with its SHA-256."
  if [ "$provider" = github ]; then core_github; fi

  # 5. The platform project's core: missing, without the tag, with it at the mirror commit, or (an incident) elsewhere.
  say "== The platform project's core ($url)"
  ado_bootstrap plan core --output "$work/core-plan.json" > "$work/core-plan.log" 2>&1 || rc=$?
  if [ ! -s "$work/core-plan.json" ]; then
    cat "$work/core-plan.log" >&2
    fail "platform ado bootstrap plan --phase core read nothing (exit $rc)."
  fi
  have_repo="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(j.core && j.core.repository ? "yes" : "no")' "$work/core-plan.json")"
  core_tag=""
  core_main=""
  if [ "$have_repo" = yes ]; then
    git_ado ls-remote "$url" > "$work/core-refs.txt" 2> "$work/git.err" || fail "could not read $url ($(git_error))."
    core_peeled="$(awk -v r="refs/tags/$version^{}" '$2 == r { print $1 }' "$work/core-refs.txt")"
    core_tag="${core_peeled:-$(awk -v r="refs/tags/$version" '$2 == r { print $1 }' "$work/core-refs.txt")}"
    core_main="$(awk '$2 == "refs/heads/main" { print $1 }' "$work/core-refs.txt")"
  fi
  if [ -n "$core_tag" ] && [ "$core_tag" != "$mirror_commit" ]; then
    say "core has the tag $version at $core_tag, not at the release's mirror commit $mirror_commit."
    say "A moved or foreign tag is an incident: nothing was pushed or changed. Find out who pushed it (the repository's"
    say "pushes and its audit log), and run no pipeline on $version until it is resolved."
    exit 2
  fi
  if [ -n "$core_tag" ]; then
    say "core has the tag $version at the release's mirror commit: nothing to push."
    if [ "$apply" != true ]; then
      core_plan_print
      exit "$rc"
    fi
    say "== platform ado bootstrap apply --phase core (the tag protection)"
    rc=0
    ado_bootstrap apply core || rc=$?
    exit "$rc"
  fi
  say "Plan: $([ "$have_repo" = yes ] || printf 'create the repository core, then ')push $repository's main as refs/heads/main (fast-forward only) and the mirror commit $mirror_commit as refs/tags/$version, never forced, then deny Force push on the tag."
  if [ "$apply" != true ]; then
    core_plan_print
    say "That was the plan. Read it, then run the same command with --apply."
    exit "$rc"
  fi

  # --apply: the repository and Create tag first, then main and the tag, then the tag's own protection.
  say "== platform ado bootstrap apply --phase core (the repository, Create tag)"
  rc=0
  ado_bootstrap apply core || rc=$?
  [ "$rc" -eq 0 ] || fail "platform ado bootstrap apply --phase core failed (exit $rc): nothing pushed. Fix the rows above, then run instance.sh core --apply again."
  # The whole history of main: a shallow one can't be pushed into an empty repository.
  git_anon -C "$dir" fetch --quiet --no-tags "$repository.git" "+refs/heads/main:refs/heads/main" 2> "$work/git.err" ||
    fail "could not fetch main from $repository.git ($(git_error)): nothing pushed."
  if git_ado -C "$dir" push --quiet "$url" "refs/heads/main:refs/heads/main" 2> "$work/git.err"; then
    ok "core's main is $repository's main."
  elif [ -n "$core_main" ]; then
    say "Note: core's main ($core_main) is not an ancestor of $repository's main, so it stays as it is (never forced): the repository has its default branch already."
  else
    fail "could not push main to $url ($(git_error)): nothing else pushed."
  fi
  git_ado -C "$dir" push --quiet "$url" "$mirror_commit:refs/tags/$version" 2> "$work/git.err" ||
    fail "could not push the tag $version to $url ($(git_error)). If someone pushed it meanwhile, run instance.sh core again: it compares the tag."
  ok "pushed the tag $version ($mirror_commit) to core."
  say "== platform ado bootstrap apply --phase core (Force push denied on the new tag)"
  rc=0
  ado_bootstrap apply core || rc=$?
  [ "$rc" -eq 0 ] || fail "the tag $version is pushed but its protection failed (exit $rc): run instance.sh ado core --apply now."
  git_ado ls-remote "$url" "refs/tags/$version" > "$work/core-refs.txt" 2> "$work/git.err" || fail "could not read $url again ($(git_error))."
  [ "$(awk -v r="refs/tags/$version" '$2 == r { print $1 }' "$work/core-refs.txt")" = "$mirror_commit" ] ||
    fail "core's tag $version is not the mirror commit after the push: treat it as an incident."
  say "core has refs/tags/$version at $mirror_commit, protected. Give Azure DevOps a minute before you rely on the deny (ADO-23)."
  say "Next: the coreVersion pull request and the platform pipelines (docs/runbooks/upgrade-instance-core.md)."
}

# tag_commits <ls-remote output>: "<tag> <commit>" per tag, sorted; the peeled commit of an annotated tag.
tag_commits() {
  awk '$2 ~ /^refs\/tags\// {
    n = substr($2, 11)
    if (n ~ /\^\{\}$/) { n = substr(n, 1, length(n) - 3); peeled[n] = $1 } else direct[n] = $1
  } END { for (n in direct) print n, (n in peeled ? peeled[n] : direct[n]) }' "$1" | LC_ALL=C sort
}

# core_tags_compare <core's name> <releases repository> <version>: every tag of the organisation's core against the tags of
# the releases repository (both read now, the second anonymously). core holds release tags only, each the mirror commit of
# a release, so a tag that the releases repository lacks, or has at another commit, is a warning that names the tag and both
# commits: planted before the ruleset <prefix>-core-tag-creation existed, by whoever bypassed it, or the next release's tag
# created in advance, which a routine coreVersion bump would then take (ADR-0081). <version>'s own tag is the exit 2 check
# of core_github. Reads $work/core-refs.txt (core's ls-remote). A warning only: nothing is changed or stopped.
core_tags_compare() {
  local core="$1" releases="$2" skip="$3" tag commit other strays=0
  git_anon ls-remote "$releases.git" 'refs/tags/*' > "$work/releases-refs.txt" 2> "$work/git.err" ||
    fail "could not read the tags of $releases.git ($(git_error))."
  tag_commits "$work/releases-refs.txt" > "$work/releases-tags.txt"
  tag_commits "$work/core-refs.txt" > "$work/core-tags.txt"
  while read -r tag commit; do
    [ "$tag" != "$skip" ] || continue
    other="$(T="$tag" awk '$1 == ENVIRON["T"] { print $2 }' "$work/releases-tags.txt")"
    if [ -z "$other" ]; then
      warn "$core has the tag $tag at $commit, which $releases doesn't have: it is not a release of this core."
      strays=$((strays + 1))
    elif [ "$other" != "$commit" ]; then
      warn "$core has the tag $tag at $commit, but $releases has it at $other: it is not that release."
      strays=$((strays + 1))
    fi
  done < "$work/core-tags.txt"
  [ "$strays" -eq 0 ] || {
    say "A tag like that may be taken by a coreVersion change that looks routine, and the platform identities' credentials accept"
    say "core's workflow at any tag of core: find out who created it (the repository's activity and the organisation's audit"
    say "log) and run no workflow on it. Nothing was changed. $core-tags lets nobody delete it; an owner would lift that ruleset first."
  }
}

# core_github: step 5 of instance.sh core on GitHub (ADR-0081 section 3), with cmd_core's variables: the organisation's
# <prefix>-core missing, without the tag, with it at the mirror commit, or (an incident) elsewhere. Unlike Azure DevOps
# the protection comes first: the phase core makes two rulesets on every tag (~ALL), <prefix>-core-tags (no update, deletion
# or force push, no bypass) and <prefix>-core-tag-creation (only an organisation owner creates a tag), which cover every
# release tag before it is pushed, so after the push only the check runs. Nothing is pushed unless that phase ended
# without a blocked or failed row (its exit code): a creation ruleset that couldn't be written stops the run before any
# push, with core-tags in place. Always exits.
core_github() {
  local name="$prefix-core"
  say "== The organisation's $name ($url)"
  gh_bootstrap plan core --output "$work/core-plan.json" > "$work/core-plan.log" 2>&1 || rc=$?
  if [ ! -s "$work/core-plan.json" ]; then
    cat "$work/core-plan.log" >&2
    fail "platform github bootstrap plan --phase core read nothing (exit $rc)."
  fi
  have_repo="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(j.core && j.core.repository ? "yes" : "no")' "$work/core-plan.json")"
  core_tag=""
  core_main=""
  if [ "$have_repo" = yes ]; then
    git_gh ls-remote "$url" > "$work/core-refs.txt" 2> "$work/git.err" || fail "could not read $url ($(git_error))."
    core_peeled="$(awk -v r="refs/tags/$version^{}" '$2 == r { print $1 }' "$work/core-refs.txt")"
    core_tag="${core_peeled:-$(awk -v r="refs/tags/$version" '$2 == r { print $1 }' "$work/core-refs.txt")}"
    core_main="$(awk '$2 == "refs/heads/main" { print $1 }' "$work/core-refs.txt")"
    core_tags_compare "$name" "$repository" "$version"
  fi
  if [ -n "$core_tag" ] && [ "$core_tag" != "$mirror_commit" ]; then
    say "$name has the tag $version at $core_tag, not at the release's mirror commit $mirror_commit."
    say "A moved or foreign tag is an incident: nothing was pushed or changed. Find out who pushed it (the repository's"
    say "activity and the organisation's audit log), and run no workflow on $version until it is resolved."
    exit 2
  fi
  if [ -n "$core_tag" ]; then
    say "$name has the tag $version at the release's mirror commit: nothing to push."
    if [ "$apply" != true ]; then
      core_plan_print
      exit "$rc"
    fi
    say "== platform github bootstrap apply --phase core (its settings and the rulesets $prefix-core-tags and $prefix-core-tag-creation)"
    rc=0
    gh_bootstrap apply core || rc=$?
    exit "$rc"
  fi
  say "Plan: $([ "$have_repo" = yes ] || printf 'create the repository %s, then ' "$name")its Actions access, the platform team's read and the rulesets $prefix-core-tags (every tag: no deletion, update or force push, no bypass) and $prefix-core-tag-creation (only an organisation owner creates a tag), then push $repository's main as refs/heads/main (fast-forward only) and the mirror commit $mirror_commit as refs/tags/$version, never forced."
  if [ "$apply" != true ]; then
    core_plan_print
    say "That was the plan. Read it, then run the same command with --apply."
    exit "$rc"
  fi

  # --apply: the repository and its rulesets first, then main and the tag. The push waits for the phase's exit code 0: a
  # failed write of $prefix-core-tag-creation is a failed row, so no tag is created while creation isn't restricted.
  say "== platform github bootstrap apply --phase core (the repository, its Actions access, the team's read, the rulesets $prefix-core-tags and $prefix-core-tag-creation)"
  rc=0
  gh_bootstrap apply core || rc=$?
  [ "$rc" -eq 0 ] || fail "platform github bootstrap apply --phase core failed (exit $rc): nothing pushed. Fix the rows above, then run instance.sh core --apply again."
  # The whole history of main: a shallow one can't be pushed into an empty repository.
  git_anon -C "$dir" fetch --quiet --no-tags "$repository.git" "+refs/heads/main:refs/heads/main" 2> "$work/git.err" ||
    fail "could not fetch main from $repository.git ($(git_error)): nothing pushed."
  if git_gh -C "$dir" push --quiet "$url" "refs/heads/main:refs/heads/main" 2> "$work/git.err"; then
    ok "$name's main is $repository's main."
  elif [ -n "$core_main" ]; then
    say "Note: $name's main ($core_main) is not an ancestor of $repository's main, so it stays as it is (never forced): the repository has its default branch already."
  else
    fail "could not push main to $url ($(git_error)): nothing else pushed."
  fi
  git_gh -C "$dir" push --quiet "$url" "$mirror_commit:refs/tags/$version" 2> "$work/git.err" ||
    fail "could not push the tag $version to $url ($(git_error)). If someone pushed it meanwhile, run instance.sh core again: it compares the tag. If $prefix-core-tag-creation refused it, the token isn't an organisation owner's (only owners create a tag: gh auth status, then GITHUB_TOKEN), or GitHub doesn't let an owner bypass that ruleset the way ADR-0081 assumes (check GH-33 in docs/runbooks/sandbox-verification.md)."
  ok "pushed the tag $version ($mirror_commit) to $name."
  git_gh ls-remote "$url" "refs/tags/$version" > "$work/core-refs.txt" 2> "$work/git.err" || fail "could not read $url again ($(git_error))."
  [ "$(awk -v r="refs/tags/$version" '$2 == r { print $1 }' "$work/core-refs.txt")" = "$mirror_commit" ] ||
    fail "$name's tag $version is not the mirror commit after the push: treat it as an incident."
  say "$name has refs/tags/$version at $mirror_commit; the ruleset $prefix-core-tags keeps it from being moved or deleted, and $prefix-core-tag-creation keeps anyone but an owner from creating another tag."
  say "Next: the coreVersion pull request into $prefix-platform-config (ADR-0067)."
  exit 0
}

# --- upgrade (docs/runbooks/upgrade-instance-core.md, steps 1 to 3) --------------------------------
# One command for the coreVersion pull request (product owner, 2026-11-28). Every check runs before anything changes,
# and the branch's files are built and checked first, in a temporary worktree (the clone stays on its default branch,
# untouched). Then: instance.sh core <version>; the branch core/<version>, one commit "Core <version>" on the default
# branch, pushed (no pipeline triggers on it); instance.sh ado connections with that branch's instance.yaml, so the
# Required template checks name the new tag before the merge starts anything (rc.13: run from main they read the old
# version, and every run the merge started failed closed); the pull request. A second run continues: the tag already
# in core is nothing to do, and a branch that holds exactly this upgrade's commit is reused, never replaced.
# On GitHub (US17.17, ADR-0081) the same steps with the organisation's <prefix>-core and <prefix>-platform-config and the
# person's GitHub token, except step 3: the platform identities' credentials take core's saf-platform.yml at any release
# tag of <prefix>-core (ADR-0081 section 6), so nothing changes before the merge, and the pull request is
# `platform github pull-request` (GitHub runs the check validation by itself).
self="$params/instance.sh"
upgrade_top=""
upgrade_wt=""
upgrade_cleanup() {
  if [ -n "$upgrade_wt" ]; then git -C "$upgrade_top" worktree remove --force "$upgrade_wt" > /dev/null 2>&1 || true; fi
  rm -rf "$work"
  if [ -n "$upgrade_wt" ]; then git -C "$upgrade_top" worktree prune > /dev/null 2>&1 || true; fi
}
# version_newer <a> <b>: 0 when the version a is newer than b (semantic versioning: a release is newer than its
# candidates, rc.10 newer than rc.9).
version_newer() {
  node -e '
const parse = (v) => {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  if (!m) process.exit(2);
  return { core: m.slice(1, 4).map(Number), pre: m[4] ? m[4].split(".") : null };
};
const a = parse(process.argv[1]), b = parse(process.argv[2]);
let c = 0;
for (let i = 0; i < 3 && !c; i++) c = Math.sign(a.core[i] - b.core[i]);
if (!c && a.pre === null && b.pre !== null) c = 1;
if (!c && a.pre !== null && b.pre === null) c = -1;
for (let i = 0; !c && a.pre && b.pre && i < Math.max(a.pre.length, b.pre.length); i++) {
  const x = a.pre[i], y = b.pre[i];
  if (x === undefined) c = -1;
  else if (y === undefined) c = 1;
  else if (/^\d+$/.test(x) && /^\d+$/.test(y)) c = Math.sign(Number(x) - Number(y));
  else if (/^\d+$/.test(x)) c = -1;
  else if (/^\d+$/.test(y)) c = 1;
  else c = x < y ? -1 : x > y ? 1 : 0;
}
process.exit(c > 0 ? 0 : 1);' "$1" "$2"
}
# set_core_version <file> <old> <new>: the one top-level `coreVersion:` line gets <new> for <old>; its quotes, spacing
# and trailing comment stay as they are. Anything else (two such lines, another value, a value YAML spells otherwise)
# fails with the reason on stderr.
set_core_version() {
  # shellcheck disable=SC2016 # JavaScript: ${...} and backticks are its template literals
  node -e '
const fs = require("fs");
const [file, oldV, newV] = process.argv.slice(1);
const lines = fs.readFileSync(file, "utf8").split("\n");
const keys = lines.flatMap((l, i) => (/^coreVersion\s*:/.test(l) ? [i] : []));
if (keys.length !== 1) {
  console.error(`it has ${keys.length} top-level coreVersion lines, not one`);
  process.exit(1);
}
const m = /^(coreVersion:[ \t]*)(["\x27]?)([^"\x27\s#]+)\2((?:[ \t]+#.*)?[ \t]*\r?)$/.exec(lines[keys[0]]);
if (!m || m[3] !== oldV) {
  console.error(`its line ${keys[0] + 1} is not "coreVersion: ${oldV}" (with or without quotes and a comment)`);
  process.exit(1);
}
lines[keys[0]] = m[1] + m[2] + newV + m[2] + m[4];
fs.writeFileSync(file, lines.join("\n"));' "$1" "$2" "$3"
}
# ado_remote <url>: the organisation, project and repository of an Azure DevOps git URL (https on dev.azure.com or
# *.visualstudio.com, ssh v3) in remote_org, remote_project and remote_repo, decoded; remote_scope is the organisation's
# https URL the token's header is limited to, empty for ssh. 1 for any other URL.
remote_org=""
remote_project=""
remote_repo=""
remote_scope=""
url_decode() {
  local s="${1//\\/\\\\}"
  printf '%b' "${s//%/\\x}"
}
ado_remote() {
  local url="$1" rc=0
  remote_scope=""
  shopt -s nocasematch
  if [[ $url =~ ^https://([^/@]+@)?dev\.azure\.com/([^/]+)/([^/]+)/_git/([^/?#]+)/?$ ]]; then
    remote_org="${BASH_REMATCH[2]}" remote_project="${BASH_REMATCH[3]}" remote_repo="${BASH_REMATCH[4]}"
    remote_scope="https://dev.azure.com/${BASH_REMATCH[2]}/"
  elif [[ $url =~ ^https://([^/@]+@)?([a-z0-9-]+)\.visualstudio\.com/(defaultcollection/)?([^/]+)/_git/([^/?#]+)/?$ ]]; then
    remote_org="${BASH_REMATCH[2]}" remote_project="${BASH_REMATCH[4]}" remote_repo="${BASH_REMATCH[5]}"
    remote_scope="https://${BASH_REMATCH[2]}.visualstudio.com/"
  elif [[ $url =~ ^(ssh://)?[^@/]+@(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:/]v3/([^/]+)/([^/]+)/([^/]+)$ ]]; then
    remote_org="${BASH_REMATCH[3]}" remote_project="${BASH_REMATCH[4]}" remote_repo="${BASH_REMATCH[5]}"
  else
    rc=1
  fi
  shopt -u nocasematch
  [ "$rc" -eq 0 ] || return 1
  remote_org="$(url_decode "$remote_org")"
  remote_project="$(url_decode "$remote_project")"
  remote_repo="$(url_decode "${remote_repo%.git}")"
}
# gh_remote <url>: the organisation and repository of a git URL on the instance's GitHub host ($gh_host, gh_target):
# https://<host>/<org>/<repo>, or ssh as git@<host>:<org>/<repo> or ssh://git@<host>/<org>/<repo>, each with or without
# .git, in remote_org and remote_repo; remote_scope is https://<host>/, the URL the token's header is limited to, empty
# for ssh. 1 for any other URL.
gh_remote() {
  local url="$1" host="${gh_host//./\\.}" rc=0
  remote_scope=""
  shopt -s nocasematch
  if [[ $url =~ ^https://([^/@]+@)?${host}/([^/]+)/([^/?#]+)/?$ ]]; then
    remote_org="${BASH_REMATCH[2]}" remote_repo="${BASH_REMATCH[3]}"
    remote_scope="https://$gh_host/"
  elif [[ $url =~ ^(git@${host}:|ssh://git@${host}/)([^/]+)/([^/]+)$ ]]; then
    remote_org="${BASH_REMATCH[2]}" remote_repo="${BASH_REMATCH[3]}"
  else
    rc=1
  fi
  shopt -u nocasematch
  [ "$rc" -eq 0 ] || return 1
  remote_repo="${remote_repo%.git}"
}
# remote_git <args>: git in the clone, toward its remote. An https remote of the instance's Azure DevOps organisation
# or GitHub host gets the person's token as an HTTP header ($remote_auth: bearer on Azure DevOps, basic x-access-token
# on GitHub) limited to that URL ($remote_scope), through this one command's environment only (never a git config, a
# file or a command line), without prompting; any other remote uses the person's own git credentials.
remote_auth=""
remote_git() {
  if [ -n "$remote_scope" ]; then
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${remote_scope}.extraheader" \
      GIT_CONFIG_VALUE_0="$remote_auth" git -C "$upgrade_top" "$@"
  else
    git -C "$upgrade_top" "$@"
  fi
}
# upgrade_github_pull_request: steps 4 and 5 of instance.sh upgrade on GitHub, with cmd_upgrade's variables (as core_github
# has cmd_core's): the pull request "Core <version>" from the pushed branch into platform-config's default branch, by
# `platform github pull-request` with the person's token in its environment only. GitHub runs the check validation on
# every pull request by itself, so nothing is re-queued: the CLI waits up to 30 s for its check run. Nobody reviews,
# approves or merges it here. Always exits.
upgrade_github_pull_request() {
  # The organisation ruleset {prefix}-checks (B48): only for private app repositories. An upgrade from a core with the
  # check workflow moves it to $version's; the first upgrade to such a core creates it, and before it no pull request ran
  # core's checks. On internal ones there is none (src/github/bootstrap.ts checksRulesetRow).
  visibility="$(fact_of githubRepositoryVisibility)"
  say "== 4. The pull request \"Core $version\": $branch into $default_branch of $config_where"
  if [ "$apply" != true ]; then
    plan "open the pull request \"Core $version\" from $branch into $default_branch (or reuse an open one of that branch), then wait up to 30 s for its check validation, which GitHub starts by itself. Nobody reviews or merges it here."
    say "That was the plan. Read it, then run the same command with --apply."
    exit "$worst"
  fi
  desc="$work/description.md"
  # shellcheck disable=SC2016 # backticks are Markdown code spans
  {
    printf 'Core %s: `instance.yaml` `coreVersion` %s -> %s, and the files `platform generate` renders from it with the CLI of %s. Nothing else (docs/runbooks/upgrade-instance-core.md, step 2).\n\n' "$version" "$old" "$version" "$version"
    printf 'Changed files (%s):\n\n' "$n"
    head -n 30 "$work/changes.txt" | sed 's/^\([A-Z]\)[0-9]*\t/- \1 `/; s/$/`/'
    if [ "$n" -gt 30 ]; then printf -- '- ... and %s more\n' "$((n - 30))"; fi
    printf '\nDone by `instance.sh upgrade %s --apply` before this pull request:\n\n' "$version"
    printf -- '- `instance.sh core %s --apply`: the release checked against its `SHA256SUMS`, `release.json` and pipelines list, and its tag in `%s`, where the rulesets `%s` and `%s` keep it from being moved or deleted, and anyone but an organisation owner from creating a tag.\n' "$version" "$inst_prefix-core" "$inst_prefix-core-tags" "$inst_prefix-core-tag-creation"
    printf -- '- Nothing else: the platform identities'"'"' credentials take core'"'"'s `saf-platform.yml` at any release tag of `%s` (ADR-0081 section 6). Until this pull request is merged, the workflows on %s keep core %s.\n' "$inst_prefix-core" "$default_branch" "$old"
    printf '\nBefore you merge: read the release notes of %s (its Upgrade notes) and `infra/app/upgrades.yaml`. The merge starts every platform workflow (`.github/workflows/platform*.yml`): read each run'"'"'s plan, then approve its deploy (docs/runbooks/upgrade-instance-core.md, the GitHub steps).\n' "$version"
    if [ "$visibility" = private ]; then
      printf '\nAfter the merge: an owner of the GitHub organisation runs `instance.sh github organization --apply` (onboarding step B48). It moves the organisation ruleset `%s` to the check workflow of %s; until then the app and website repositories'"'"' pull requests run the checks of %s, and merge only once those pass. On the first upgrade to a core with the check workflow it creates the ruleset instead: before it no pull request ran core'"'"'s checks.\n' "$inst_prefix-checks" "$version" "$old"
    else
      printf '\nThe app and website repositories are %s (`scm.github.repositoryVisibility`): there is no organisation ruleset `%s` to move (onboarding step B48), and delivery checks every change.\n' "$visibility" "$inst_prefix-checks"
    fi
  } > "$desc"
  rc=0
  GITHUB_TOKEN="$token" platform_cli github pull-request --instance "$instance" --source "$branch" --commit "$commit" \
    --title "Core $version" --description-file "$desc" --output "$work/pr.json" || rc=$?
  [ "$rc" -eq 0 ] ||
    fail "the pull request could not be opened (exit $rc). The branch $branch is pushed: run instance.sh upgrade $version --apply again (it continues)."
  url="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (typeof j.url === "string" && /^https?:\/\/[\x21-\x7e]+$/.test(j.url)) process.stdout.write(j.url)' "$work/pr.json")"
  build="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j.buildValidation))' "$work/pr.json")"

  say "== 5. Next"
  say "The pull request: $url"
  say "- A member of the platform team $inst_prefix-platform merges it once its check validation has passed. instance.sh never reviews or merges it."
  say "- With approvals.allowSelfApproval (ADR-0034), a member of $inst_prefix-platform may merge it without a review, their own too: the ruleset $inst_prefix-platform-config-review lets the team bypass the review, as a pull request only. Without it, another member approves it first."
  if [ "$build" = built ]; then
    say "- Its check validation has started: it must pass before the merge."
  else
    say "- It has no check run after 30 s: open its page and wait for validation, which must pass before the merge."
  fi
  say "- Until it is merged nothing changes: the workflows on $default_branch keep core $old."
  say "- After the merge, every platform workflow (.github/workflows/platform*.yml) starts: read each run's plan, then approve its deploy on its environment (docs/runbooks/upgrade-instance-core.md, the GitHub steps)."
  if [ "$visibility" = private ]; then
    say "- Then an owner of the GitHub organisation runs instance.sh github organization --apply: it moves the organisation ruleset $inst_prefix-checks to core $version's check workflow (B48). Until then the app and website repositories' pull requests run core $old's checks, and merge only once those pass. On the first upgrade to a core with the check workflow it creates the ruleset instead: before it no pull request ran core's checks."
  else
    say "- The app and website repositories are $visibility: there is no organisation ruleset $inst_prefix-checks to move (B48), and delivery checks every change."
  fi
  say "- Your clone stays on $default_branch; the branch $branch is local too."
  exit 0
}
# upgrade_self <args>: this instance.sh again (steps 1 and 3), with the person's token in its environment only.
upgrade_self() {
  if [ "$(fact_of scmProvider)" = github ]; then
    GITHUB_TOKEN="$token" bash "$self" "$@"
  else
    AZURE_DEVOPS_TOKEN="$token" bash "$self" "$@"
  fi
}
cmd_upgrade() {
  local version="${positional[1]}" branch old repository default_branch config_repo project org_name cfg_dir prefix
  local pkg_version cli_version cli_where dirty remote remote_url refs remote_main remote_branch local_branch base
  local wt_cfg wt_instance tree n existing where reuse=false commit rc worst=0 apply_flag=() desc url build
  local provider inst_prefix config_where branch_key scm_name
  [[ $version =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$ ]] ||
    die "\"$version\" is not a core release (vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-rc.N)."
  branch="core/$version"
  old="$(fact_of coreVersion)"
  repository="$(fact_of coreReleasesRepository)"
  project="$(fact_of platformProject)"
  config_repo="$(fact_of platformConfigRepo)"
  default_branch="$(fact_of platformConfigDefaultBranch)"
  provider="$(fact_of scmProvider)"
  inst_prefix="$(fact_of prefix)"
  if [ "$apply" = true ]; then apply_flag=(--apply); fi
  if [ "$provider" = github ]; then
    gh_target
    config_where="$gh_org/$config_repo"
    branch_key=scm.github.platformConfigDefaultBranch
    scm_name=GitHub
    needs "an owner of the GitHub organisation $gh_org, with your own token (gh auth token; scopes repo, workflow and admin:org): instance.sh core creates the release tag in $inst_prefix-core, which only an owner may (ADR-0081); and a member of the platform team $inst_prefix-platform, who may push a branch to $config_repo (it changes .github/workflows/: an https push needs the workflow scope) and open its pull request; the instance.sh and the platform CLI of $version."
  else
    config_where="$project/$config_repo"
    branch_key=scm.azureDevOps.platformConfigDefaultBranch
    scm_name="Azure DevOps"
    needs "a Project Administrator of the platform project $project with your own token (instance.sh core and ado connections), who may push a branch to $config_repo and open its pull request; the instance.sh and the platform CLI of $version."
  fi
  trap upgrade_cleanup EXIT

  say "== The checks (nothing changes)"
  case "$provider" in
    azureDevOps | github) ;;
    *) fail "instance.yaml scm.provider is $provider: instance.sh upgrade is for instances on Azure DevOps or GitHub (ADR-0066, ADR-0081)." ;;
  esac
  [ "$(basename "$instance")" = instance.yaml ] || fail "$instance: upgrade runs in a clone of platform-config, with its instance.yaml (--instance <clone>/instance.yaml)."
  # This instance.sh and the CLI it runs are the release's: generate renders with the CLI, and core's checks, the
  # connections' checks and the steps here are the new version's (the runbook's prerequisites).
  pkg_version="$(node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version; if (typeof v === "string" && /^[0-9A-Za-z.-]+$/.test(v)) process.stdout.write(v)' "$core/tools/platform-cli/package.json" 2> /dev/null || true)"
  [ "$pkg_version" = "${version#v}" ] ||
    fail "this instance.sh is core ${pkg_version:-of an unknown version} ($core/tools/platform-cli/package.json), not $version: run the instance.sh of $version, from its release: git clone --quiet --depth 1 --branch $version ${repository:-<coreReleases.repository>} core-$version, then core-$version/infra/platform/instance/instance.sh upgrade $version (docs/runbooks/upgrade-instance-core.md, prerequisites)."
  cli_where="the CLI of $core"
  if [ "${cli[0]}" = platform ]; then cli_where="platform on PATH"; fi
  cli_version="$(platform_cli --version 2> /dev/null | tr -d '\r\n' || true)"
  [ "$cli_version" = "${version#v}" ] ||
    fail "the platform CLI is ${cli_version:-of an unknown version} ($cli_where), not $version: install the CLI of $version, or take platform off PATH so instance.sh uses the one of its checkout (cd $core/tools/platform-cli && npm ci && npm run build)."
  ok "this instance.sh and the platform CLI ($cli_where) are $version."
  [ -n "$repository" ] || fail "instance.yaml has no coreReleases.repository: instance.sh core takes the release from there (ADR-0067). An instance whose core doesn't know the key takes this upgrade by hand (docs/runbooks/upgrade-instance-core.md, prerequisites)."
  if ! version_newer "$version" "$old"; then
    if [ "$version" = "$old" ]; then fail "instance.yaml coreVersion is $version already: nothing to upgrade."; fi
    fail "$version is not newer than instance.yaml coreVersion $old: a rollback is a revert of the coreVersion pull request (docs/runbooks/upgrade-instance-core.md, Rollback)."
  fi
  ok "coreVersion $old -> $version."

  # The clone: on its default branch, nothing uncommitted, the same commit as its remote's default branch.
  cfg_dir="$(dirname "$instance")"
  upgrade_top="$(git -C "$cfg_dir" rev-parse --show-toplevel 2> /dev/null)" ||
    fail "$instance is not in a git clone: run instance.sh upgrade in a clone of $config_where."
  prefix="$(git -C "$cfg_dir" rev-parse --show-prefix)"
  [ "$(git -C "$upgrade_top" symbolic-ref --quiet --short HEAD 2> /dev/null || true)" = "$default_branch" ] ||
    fail "the clone $upgrade_top is not on $default_branch (instance.yaml $branch_key): git switch $default_branch first."
  git -C "$upgrade_top" status --porcelain --untracked-files=normal > "$work/status.txt"
  dirty="$(head -n 5 "$work/status.txt" | cut -c4- | paste -sd ' ' -)"
  [ -z "$dirty" ] || fail "the clone $upgrade_top has uncommitted or untracked files ($dirty): commit them in a pull request of their own, or remove them, first."
  remote="$(git -C "$upgrade_top" config --get "branch.$default_branch.remote" || true)"
  if [ -z "$remote" ] || [ "$remote" = . ]; then
    fail "$default_branch has no remote to compare with: git branch --set-upstream-to=origin/$default_branch $default_branch."
  fi
  remote_url="$(git -C "$upgrade_top" config --get "remote.$remote.url" || true)"
  # The remote is the instance's platform-config, or the branch would be pushed elsewhere than the pull request.
  if [ "$provider" = github ]; then
    if gh_remote "$remote_url"; then
      [ "${remote_org,,}/${remote_repo,,}" = "${gh_org,,}/${config_repo,,}" ] ||
        fail "the remote $remote ($remote_url) is $remote_org/$remote_repo, not the instance's $gh_org/$config_repo: run instance.sh upgrade in a clone of the instance's platform-config."
    else
      fail "the remote $remote ($remote_url) is not a URL of $gh_org/$config_repo on $gh_host: run instance.sh upgrade in a clone of the instance's platform-config (https or ssh)."
    fi
    gh_prepare
    remote_auth="AUTHORIZATION: basic $gh_basic"
  else
    org_name="$(fact_of organizationUrl)"
    org_name="${org_name%/}"
    org_name="${org_name##*/}"
    if ado_remote "$remote_url"; then
      [ "${remote_org,,}/${remote_project,,}/${remote_repo,,}" = "${org_name,,}/${project,,}/${config_repo,,}" ] ||
        fail "the remote $remote ($remote_url) is $remote_org/$remote_project/$remote_repo, not the instance's $org_name/$project/$config_repo: run instance.sh upgrade in a clone of the instance's platform-config."
    else
      fail "the remote $remote ($remote_url) is not an Azure DevOps URL of $org_name/$project/$config_repo: run instance.sh upgrade in a clone of the instance's platform-config (https or ssh)."
    fi
    ado_prepare
    remote_auth="AUTHORIZATION: bearer $token"
  fi
  refs="$(remote_git ls-remote "$remote" "refs/heads/$default_branch" "refs/heads/$branch" 2> "$work/git.err")" ||
    fail "could not read $remote ($remote_url): $(git_error)"
  remote_main="$(awk -v r="refs/heads/$default_branch" '$2 == r { print $1 }' <<< "$refs")"
  remote_branch="$(awk -v r="refs/heads/$branch" '$2 == r { print $1 }' <<< "$refs")"
  base="$(git -C "$upgrade_top" rev-parse HEAD)"
  [ "$remote_main" = "$base" ] ||
    fail "$default_branch is at ${base:0:12} here and at ${remote_main:-nothing} on $remote: git pull --ff-only first (commits of your own go in a pull request of their own)."
  ok "$upgrade_top is on $default_branch, nothing uncommitted, the same commit as $remote ($remote_url): ${base:0:12}."

  # The branch's files, built and checked in a temporary worktree: coreVersion alone, then platform generate.
  upgrade_wt="$work/branch"
  git -C "$upgrade_top" worktree add --quiet --detach "$upgrade_wt" "$base" > /dev/null 2> "$work/git.err" ||
    fail "could not check $default_branch out into a temporary worktree ($(git_error))."
  wt_cfg="$upgrade_wt/${prefix%/}"
  wt_cfg="${wt_cfg%/}"
  wt_instance="$wt_cfg/instance.yaml"
  set_core_version "$wt_instance" "$old" "$version" 2> "$work/edit.err" ||
    fail "instance.yaml can't take the new coreVersion by itself: $(tr -s '\n' ' ' < "$work/edit.err" | cut -c1-200). Change the line to coreVersion: $version by hand, then follow docs/runbooks/upgrade-instance-core.md, steps 1 to 3."
  platform_cli generate --config-dir "$wt_cfg" > "$work/generate.log" 2>&1 || {
    cat "$work/generate.log" >&2
    fail "platform generate failed with coreVersion $version (above): nothing changed."
  }
  platform_cli validate instance "$wt_instance" > "$work/validate.log" 2>&1 || {
    cat "$work/validate.log" >&2
    fail "platform validate instance refuses instance.yaml with coreVersion $version (above): nothing changed."
  }
  platform_cli generate --config-dir "$wt_cfg" --check > "$work/check.log" 2>&1 || {
    cat "$work/check.log" >&2
    fail "platform generate --check finds drift right after platform generate (above): nothing changed."
  }
  [ "$(platform_cli instance facts --instance "$wt_instance" | sed -n 's/^coreVersion=//p')" = "$version" ] ||
    fail "instance.yaml on the branch doesn't read as coreVersion $version: nothing changed."
  git -C "$upgrade_wt" add --all
  [ "$(git -C "$upgrade_wt" diff --cached --numstat "$base" -- "${prefix}instance.yaml" | cut -f1,2)" = $'1\t1' ] ||
    fail "the branch changes more than the coreVersion line of instance.yaml: nothing changed."
  tree="$(git -C "$upgrade_wt" write-tree)"
  git -C "$upgrade_wt" diff --cached --name-status "$base" > "$work/changes.txt"
  n="$(grep -c . "$work/changes.txt" || true)"
  ok "the branch's files: coreVersion $version alone in instance.yaml ($(git -C "$upgrade_wt" diff --cached "$base" -- "${prefix}instance.yaml" | sed -n 's/^+coreVersion/coreVersion/p')), and $((n - 1)) file(s) platform generate renders; validate and generate --check pass."

  # A branch core/<version> already, here or on the remote: reused only when it is exactly this upgrade's commit.
  local_branch="$(git -C "$upgrade_top" rev-parse --verify --quiet "refs/heads/$branch" || true)"
  if [ -n "$local_branch" ] && [ -n "$remote_branch" ] && [ "$local_branch" != "$remote_branch" ]; then
    fail "the branch $branch is at ${local_branch:0:12} here and at ${remote_branch:0:12} on $remote: find out which is right, delete the other, then run instance.sh upgrade again."
  fi
  existing="${local_branch:-$remote_branch}"
  if [ -n "$existing" ]; then
    where="on $remote"
    if [ -n "$local_branch" ]; then where="here${remote_branch:+ and on $remote}"; fi
    if [ -z "$local_branch" ]; then
      remote_git fetch --quiet --no-tags "$remote" "refs/heads/$branch" 2> "$work/git.err" || fail "could not fetch $branch from $remote ($(git_error))."
    fi
    if [ "$(git -C "$upgrade_top" rev-parse "$existing^{tree}")" = "$tree" ] &&
      [ "$(git -C "$upgrade_top" rev-list --parents -n 1 "$existing")" = "$existing $base" ] &&
      [ "$(git -C "$upgrade_top" log -1 --format=%s "$existing")" = "Core $version" ]; then
      reuse=true
      commit="$existing"
      ok "the branch $branch exists $where with this upgrade's commit ${existing:0:12}: it is reused (a second run)."
    else
      fail "the branch $branch exists $where, but not with this upgrade's commit (one commit \"Core $version\" on $default_branch ${base:0:12} with the files above; $default_branch may have moved since). Delete it if nobody needs it (abandon its pull request, if any; git branch -D $branch; git push $remote --delete $branch), then run instance.sh upgrade again."
    fi
  else
    ok "no branch $branch yet (here or on $remote)."
  fi

  # 1. The release into core (its own checks and plan; with --apply the tag pushed and protected).
  if [ "$provider" = github ]; then
    say "== 1. The release into the organisation's $inst_prefix-core: instance.sh core $version${apply_flag[*]:+ ${apply_flag[*]}}"
  else
    say "== 1. The release into the platform project's core: instance.sh core $version${apply_flag[*]:+ ${apply_flag[*]}}"
  fi
  rc=0
  upgrade_self --instance "$instance" ${apply_flag[@]+"${apply_flag[@]}"} core "$version" || rc=$?
  if [ "$rc" -ne 0 ]; then
    [ "$apply" != true ] || { printf 'instance.sh: step 1 (instance.sh core) ended with exit %s: nothing else changed. Fix what it says, then run instance.sh upgrade %s --apply again.\n' "$rc" "$version" >&2; exit "$rc"; }
    say "Note: step 1's plan ended with exit $rc: --apply would stop there."
    worst="$rc"
  fi

  # 2. The branch: one commit on the default branch, pushed (never forced). Pushing triggers no pipeline: they start
  # on the default branch only.
  say "== 2. The branch $branch: coreVersion $version and the files platform generate renders"
  sed 's/^/         /; s/\t/ /' "$work/changes.txt"
  if [ "$apply" != true ]; then
    if [ "$reuse" = true ]; then
      plan "reuse the branch $branch ($commit)$([ -z "$local_branch" ] && printf ', created here from %s' "$remote")$([ -z "$remote_branch" ] && printf ', and push it to %s' "$remote")."
    else
      plan "commit \"Core $version\" on $default_branch ${base:0:12} as the new branch $branch, and push it to $remote ($remote_url), never forced$([ -n "$remote_scope" ] && printf ', with your %s token in that git command'"'"'s environment only' "$scm_name")."
    fi
  else
    if [ "$reuse" != true ]; then
      git -C "$upgrade_wt" commit --quiet -m "Core $version" \
        -m "instance.yaml coreVersion $old -> $version, and the files platform generate renders from it with the CLI of $version. Nothing else (docs/runbooks/upgrade-instance-core.md, step 2; instance.sh upgrade)." 2> "$work/git.err" ||
        fail "git commit failed ($(git_error)): nothing pushed or changed."
      commit="$(git -C "$upgrade_wt" rev-parse HEAD)"
      [ "$(git -C "$upgrade_wt" rev-parse 'HEAD^{tree}')" = "$tree" ] || fail "the commit holds other files than the ones checked (a commit hook?): nothing pushed."
    fi
    if [ -z "$local_branch" ]; then
      git -C "$upgrade_top" branch "$branch" "$commit" 2> "$work/git.err" || fail "could not create the branch $branch ($(git_error))."
    fi
    ok "the branch $branch is at $commit (\"Core $version\")."
    if [ "$remote_branch" = "$commit" ]; then
      ok "$remote has $branch at that commit already: nothing to push."
    else
      remote_git push --quiet "$remote" "refs/heads/$branch:refs/heads/$branch" 2> "$work/git.err" ||
        fail "could not push $branch to $remote ($(git_error)). Nothing else changed after step 1: run instance.sh upgrade $version --apply again."
      ok "pushed $branch to $remote."
    fi
  fi

  # 3. The connections, with the branch's instance.yaml: their Required template checks name refs/tags/<version>.
  # GitHub has nothing to change here: the platform identities' credentials take core's saf-platform.yml at any release
  # tag of <prefix>-core (ADR-0081 section 6), and the callers on the default branch keep the old tag until the merge.
  rc=0
  if [ "$provider" = github ]; then
    say "== 3. Nothing before the merge on GitHub: the platform identities' credentials take core's saf-platform.yml at any release tag of $inst_prefix-core (ADR-0081 section 6), and the workflows on $default_branch keep core $old until the merge"
  else
    say "== 3. The connections before any merge: instance.sh ado connections${apply_flag[*]:+ ${apply_flag[*]}}, with the branch's instance.yaml (coreVersion $version)"
    upgrade_self --instance "$wt_instance" ${apply_flag[@]+"${apply_flag[@]}"} ado connections || rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    if [ "$apply" = true ]; then
      printf 'instance.sh: step 3 (instance.sh ado connections --apply) ended with exit %s: the pull request is not opened. Fix the rows above, then run instance.sh upgrade %s --apply again (it continues with the branch).\n' "$rc" "$version" >&2
      exit 1
    fi
    say "Note: step 3's plan ended with exit $rc: --apply would stop there."
    [ "$rc" -le "$worst" ] || worst="$rc"
  fi
  if [ "$provider" = github ]; then upgrade_github_pull_request; fi

  # 4. The pull request into the default branch, by the person's token; never approved or completed here.
  say "== 4. The pull request \"Core $version\": $branch into $default_branch of $config_where"
  if [ "$apply" != true ]; then
    plan "open the pull request \"Core $version\" from $branch into $default_branch (or reuse an active one of that branch); if its build validation has no build after 30 s, re-queue it once. Nobody approves or completes it here."
    say "That was the plan. Read it, then run the same command with --apply."
    exit "$worst"
  fi
  desc="$work/description.md"
  # shellcheck disable=SC2016 # backticks are Markdown code spans
  {
    printf 'Core %s: `instance.yaml` `coreVersion` %s -> %s, and the files `platform generate` renders from it with the CLI of %s. Nothing else (docs/runbooks/upgrade-instance-core.md, step 2).\n\n' "$version" "$old" "$version" "$version"
    printf 'Changed files (%s):\n\n' "$n"
    head -n 30 "$work/changes.txt" | sed 's/^\([A-Z]\)[0-9]*\t/- \1 `/; s/$/`/'
    if [ "$n" -gt 30 ]; then printf -- '- ... and %s more\n' "$((n - 30))"; fi
    printf '\nDone by `instance.sh upgrade %s --apply` before this pull request:\n\n' "$version"
    printf -- '- `instance.sh core %s --apply`: the release checked against its `SHA256SUMS`, `release.json` and pipelines list, and its tag in the platform project'"'"'s `core`, protected.\n' "$version"
    printf -- '- `instance.sh ado connections --apply` with this branch'"'"'s `instance.yaml`: the Required template checks name `refs/tags/%s`. Until this pull request is merged, runs of `\\platform\\provisioning` and `\\platform\\platform-<env>` from %s fail at those checks.\n' "$version" "$default_branch"
    printf '\nBefore you approve: read the release notes of %s (its Upgrade notes) and `infra/app/upgrades.yaml`. After the merge, approve each `\\platform\\platform-<env>` run after reading its plan (docs/runbooks/upgrade-instance-core.md, steps 4 to 6).\n' "$version"
  } > "$desc"
  rc=0
  AZURE_DEVOPS_TOKEN="$token" platform_cli ado pull-request --instance "$instance" --org-url "$org" --source "$branch" --commit "$commit" \
    --title "Core $version" --description-file "$desc" --output "$work/pr.json" || rc=$?
  [ "$rc" -eq 0 ] ||
    fail "the pull request could not be opened (exit $rc). The branch $branch is pushed and the connections are applied: run instance.sh upgrade $version --apply again (it continues), and have the pull request merged soon."
  url="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (typeof j.url === "string" && /^https?:\/\/[\x21-\x7e]+$/.test(j.url)) process.stdout.write(j.url)' "$work/pr.json")"
  build="$(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j.buildValidation))' "$work/pr.json")"

  # 5. What comes next.
  say "== 5. Next"
  say "The pull request: $url"
  say "- A person reviews and completes it. instance.sh never approves or completes it."
  case "$build" in
    requeued | built) say "- Its build validation (\\platform\\validation) is queued or done: it must pass before the pull request can be completed." ;;
    none) say "- It has no build validation: instance.sh ado policies sets platform-config's branch policies (ADR-0040)." ;;
    *) say "- Queue its build validation (\\platform\\validation) on its page: the re-queue failed (above)." ;;
  esac
  say "- Until it is merged, runs of \\platform\\provisioning and \\platform\\platform-<env> from $default_branch fail at their Required template checks (they name $version now): have it completed soon."
  say "- After the merge, the provisioning pipeline and each \\platform\\platform-<env> pipeline start: read each platform run's plan, then approve it on platform-<env> (docs/runbooks/upgrade-instance-core.md, steps 4 and 5)."
  say "- Then plan the app upgrades (step 6). Your clone stays on $default_branch; the branch $branch is local too."
}

# --- sync -----------------------------------------------------------------------------------------
cmd_sync() {
  local file dep portal args=()
  dep="$(fact_of registrationDeployment)"
  portal="$(fact_of portalDeployment)"
  needs "read access to the deployments $(fact_of "env.$host.bootstrapDeployment"), $dep and $portal; with --apply it writes $instance (commit it in a pull request)."
  file="$(host_outputs)"
  args+=(--outputs "$host=$file")
  if group_outputs "$host_sub" "$entra_rg" "$dep" "$work/registration.json"; then
    args+=(--registration "$work/registration.json")
  else
    say "Note: no portal registration yet ($dep in $entra_rg): portal.clientId stays as it is."
  fi
  if sub_outputs "$host_sub" "$portal" "$work/portal.json"; then
    args+=(--portal-outputs "$work/portal.json")
  else
    say "Note: no portal deployment yet ($portal): portal.apiBaseUrl comes from the portal's own host name, or stays as it is without one."
  fi
  # The hosted demo's registration (ADR-0079): demo.clientId.
  if group_outputs "$host_sub" "$entra_rg" "$(fact_of demoRegistrationDeployment)" "$work/demo-registration.json"; then
    args+=(--demo-registration "$work/demo-registration.json")
  elif [ "$(fact_of demoEnabled)" = true ]; then
    say "Note: no hosted demo registration yet ($(fact_of demoRegistrationDeployment) in $entra_rg): demo.clientId stays as it is."
  fi
  if [ "$apply" = true ]; then args+=(--write); fi
  platform_cli instance sync --instance "$instance" "${args[@]}"
}

# --- status (ADR-0072) ----------------------------------------------------------------------------
# Read only: what the steps of `platform instance plan` depend on goes into a state directory, each deployment read
# once, and `platform instance status` evaluates it. A read that fails (no login, no right, no token) is written as
# such: that step is unknown, never a failure of this command. Nothing is kept after it ends.
st=""
status_query='{state: properties.provisioningState, outputs: properties.outputs, federation: properties.parameters.federation.value}'
# st_deployment <sub|group> <subscription> <resource group or -> <name>: one read of a deployment: its state, outputs
# and the parameter federation (a bootstrap's), .absent when it doesn't exist, else .error.
st_deployment() {
  local out="$st/deployments/$4" rc=0 args=()
  if [ "$1" = group ]; then args=(--resource-group "$3"); fi
  az deployment "$1" show --subscription "$2" ${args[@]+"${args[@]}"} --name "$4" --query "$status_query" --output json > "$out.json" 2> "$work/az.err" || rc=$?
  if [ "$rc" -eq 0 ] && grep -q '^{' "$out.json"; then return 0; fi
  rm -f "$out.json"
  if grep -Eq 'DeploymentNotFound|ResourceGroupNotFound' "$work/az.err"; then
    : > "$out.absent"
  elif [ "$rc" -eq 0 ]; then
    printf 'the answer is not a JSON object\n' > "$out.error"
  else
    az_error > "$out.error"
  fi
}
# st_outputs <deployment>: a file with the outputs of a deployment read as succeeded; 1 when it didn't succeed.
st_outputs() {
  local f="$st/deployments/$1.json" out="$work/outputs-$1.json"
  [ -f "$f" ] || return 1
  node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!j || j.state !== "Succeeded" || !j.outputs || typeof j.outputs !== "object") process.exit(1);
fs.writeFileSync(process.argv[2], JSON.stringify(j.outputs));' "$f" "$out" || return 1
  printf '%s' "$out"
}
# output_value <outputs file> <name[.key]>: a string output (one token of printable ASCII), or nothing.
output_value() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const [name, key] = process.argv[2].split(".");
let v = o[name] && typeof o[name] === "object" && "value" in o[name] ? o[name].value : o[name];
if (key) v = v && typeof v === "object" ? v[key] : undefined;
if (typeof v === "string" && /^[\x21-\x7e]+$/.test(v)) process.stdout.write(v);' "$1" "$2"
}
status_azure() {
  local sub subs=() registered p e zone zones=() zid zsub zrg envs=() file pid found ws
  read -r -a subs <<< "$(fact_of subscriptions)"
  for sub in "${subs[@]}"; do
    if registered="$(registered_providers "$sub")"; then
      : > "$st/providers/$sub.missing"
      for p in "${providers[@]}"; do
        grep -qixF -- "$p" <<< "$registered" || printf '%s\n' "$p" >> "$st/providers/$sub.missing"
      done
    else
      az_error > "$st/providers/$sub.error"
    fi
  done
  for e in "${environments[@]}"; do
    st_deployment sub "$(fact_of "env.$e.subscriptionId")" - "$(fact_of "env.$e.bootstrapDeployment")"
    st_deployment sub "$(fact_of "env.$e.subscriptionId")" - "$(fact_of "env.$e.platformDeployment")"
  done
  st_deployment sub "$host_sub" - "$(fact_of rolesDeployment)"
  st_deployment sub "$host_sub" - "$(fact_of portalDeployment)"
  st_deployment group "$host_sub" "$entra_rg" "$(fact_of entraPermissionsDeployment)"
  st_deployment group "$host_sub" "$entra_rg" "$(fact_of registrationDeployment)"
  # The audit alert next to its workspace: --workspace, else the host's platform workspace (as audit-alert deploys it).
  ws="$workspace"
  if [ -z "$ws" ] && file="$(st_outputs "$(fact_of platformDeployment)")"; then ws="$(output_value "$file" logAnalyticsWorkspaceId)" || ws=""; fi
  if [[ $ws =~ ^/subscriptions/([^/]+)/resource[Gg]roups/([^/]+)/ ]]; then
    printf '%s\n' "$ws" > "$st/audit-alert-workspace"
    # Both records: entra-audit-{prefix} (from ADR-0084) and entra-audit-alert, the one before it (the status says to run
    # audit-alert again while only the old one exists).
    st_deployment group "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$(fact_of entraAuditDeployment)"
    st_deployment group "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$(fact_of auditAlertDeployment)"
  fi
  # The Azure DNS zones (as dns reads them) and each allowed environment's provisioning identity's role on them.
  read -r -a zones <<< "$(fact_of azureDnsZones)"
  for zone in ${zones[@]+"${zones[@]}"}; do
    zid="$(fact_of "dnsZone.$zone.id")"
    zsub="$(fact_of "dnsZone.$zone.subscriptionId")"
    zrg="$(fact_of "dnsZone.$zone.resourceGroup")"
    # An azureDnsZoneId that isn't the zone's: platform instance status says so.
    if [ -z "$zsub" ] || [ -z "$zrg" ]; then continue; fi
    if zone_read "$zsub" "$zrg" "$zone"; then
      : > "$st/dns/$zone.exists"
    elif [ "$zone_state" = error ]; then
      az_error > "$st/dns/$zone.error"
    else
      : > "$st/dns/$zone.absent"
    fi
    mkdir -p "$st/dnsroles/$zone"
    read -r -a envs <<< "$(fact_of "dnsZone.$zone.allowedEnvironments")"
    for e in ${envs[@]+"${envs[@]}"}; do
      [ -n "${fact[env.$e.bootstrapDeployment]+set}" ] || continue
      file="$(st_outputs "$(fact_of "env.$e.bootstrapDeployment")")" || continue
      pid="$(output_value "$file" provisioningIdentity.principalId)" || pid=""
      [[ $pid =~ ^[0-9a-fA-F-]{36}$ ]] || continue
      if ! found="$(zone_role_of "$zid" "$zsub" "$pid")"; then
        az_error > "$st/dnsroles/$zone/$e.error"
      elif [ -n "$found" ]; then
        printf '%s\n' "$found" > "$st/dnsroles/$zone/$e.ok"
      else
        printf '%s\n' "$pid" > "$st/dnsroles/$zone/$e.missing"
      fi
    done
  done
}
# status_ado: `platform ado bootstrap plan` of each phase (it only reads), with the bootstraps' outputs it needs.
status_ado() {
  local e p file all=true host_file="" rc
  if [ "$(fact_of scmProvider)" != azureDevOps ] || [ -z "$(fact_of organizationUrl)" ]; then
    printf 'instance.yaml scm is not an Azure DevOps organisation\n' > "$st/ado/token.error"
    return 0
  fi
  org="$(fact_of organizationUrl)"
  if [ -n "${AZURE_DEVOPS_TOKEN:-}" ]; then
    token="$AZURE_DEVOPS_TOKEN"
  else
    token="$(az account get-access-token --resource "$ado_resource" --query accessToken --output tsv 2> /dev/null || true)"
  fi
  if [ -z "$token" ]; then
    printf 'az login, or export AZURE_DEVOPS_TOKEN\n' > "$st/ado/token.error"
    return 0
  fi
  local ids=()
  for e in "${environments[@]}"; do
    if file="$(st_outputs "$(fact_of "env.$e.bootstrapDeployment")")"; then
      ids+=(--identities "$e=$file")
      if [ "$e" = "$host" ]; then host_file="$file"; fi
    else
      all=false
    fi
  done
  for p in projects core config connections pipeline grants policies; do
    identity_args=()
    case "$p" in
      projects | core | config) ;;
      connections)
        if [ "$all" != true ]; then
          printf 'not every environment has a bootstrap yet\n' > "$st/ado/$p.skipped"
          continue
        fi
        identity_args=("${ids[@]}")
        ;;
      *)
        if [ -z "$host_file" ]; then
          printf 'the portal host %s has no bootstrap yet\n' "$host" > "$st/ado/$p.skipped"
          continue
        fi
        if [ "${#ids[@]}" -gt 0 ]; then identity_args=("${ids[@]}"); fi
        ;;
    esac
    rc=0
    ado_bootstrap plan "$p" --output "$st/ado/$p.json" > "$st/ado/$p.log" 2>&1 || rc=$?
    printf '%s\n' "$rc" > "$st/ado/$p.rc"
  done
}
# status_github: a GitHub instance's objects (ADR-0081): platform github bootstrap plan of each phase, with the person's
# GitHub token (GITHUB_TOKEN, GH_TOKEN, else gh auth token); only reads.
status_github() {
  local p rc
  [ "$(fact_of scmProvider)" = github ] || return 0
  mkdir -p "$st/github"
  gh_target
  gh_token
  if [ -z "$token" ]; then
    printf 'gh auth login --hostname %s, or export GITHUB_TOKEN\n' "$gh_host" > "$st/github/token.error"
    return 0
  fi
  # The environments phase names each bootstrapped environment's provisioning identity (its variables).
  local e file ids=()
  for e in "${environments[@]}"; do
    if file="$(st_outputs "$(fact_of "env.$e.bootstrapDeployment")")"; then ids+=(--identities "$e=$file"); fi
  done
  # A removed environment's leftovers (ADR-0092 section 6): platform-config's history; when it holds an environment
  # instance.yaml no longer names, and Azure was read, the identities' credentials and the Entra records groups
  # (platform instance status reads $st/prune).
  local prune_args=()
  mkdir -p "$st/prune"
  if prune_history "$st/prune" > "$st/prune/history.log" 2>&1; then
    prune_args=(--prune "$st/prune")
    if grep -q '^removed ' "$st/prune/history.log" && [ "$(cat "$st/azure" 2> /dev/null || true)" = ok ]; then
      prune_credentials "$st/prune" --all 2> "$st/prune/reads.error" || true
      prune_records "$st/prune"
    fi
  fi
  for p in organization teams core config environments; do
    rc=0
    if [ "$p" = environments ]; then
      gh_bootstrap plan "$p" ${ids[@]+"${ids[@]}"} ${prune_args[@]+"${prune_args[@]}"} --output "$st/github/$p.json" > "$st/github/$p.log" 2>&1 || rc=$?
    else
      gh_bootstrap plan "$p" --output "$st/github/$p.json" > "$st/github/$p.log" 2>&1 || rc=$?
    fi
    printf '%s\n' "$rc" > "$st/github/$p.rc"
  done
}
# status_portal: /readyz at portal.apiBaseUrl, else at https:// and the portal deployment's portalFqdn.
status_portal() {
  local url file fqdn code rc=0
  url="$(fact_of portalApiBaseUrl)"
  if [ -z "$url" ] && file="$(st_outputs "$(fact_of portalDeployment)")"; then
    fqdn="$(output_value "$file" portalFqdn)" || fqdn=""
    if [ -n "$fqdn" ]; then url="https://$fqdn"; fi
  fi
  [ -n "$url" ] || return 0
  url="${url%/}"
  printf '%s\n' "$url" > "$st/portal/url"
  code="$(curl --silent --show-error --proto '=https' --max-time 20 --output /dev/null --write-out '%{http_code}' "$url/readyz" 2> "$work/curl.err")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$code" > "$st/portal/readyz"
  else
    tr -s '\n' ' ' < "$work/curl.err" | cut -c1-300 > "$st/portal/readyz.error"
  fi
}
cmd_status() {
  local login
  st="$work/state"
  mkdir -p "$st/deployments" "$st/providers" "$st/dns" "$st/dnsroles" "$st/ado" "$st/portal"
  {
    if [ "$(fact_of scmProvider)" = github ]; then
      needs "read access only: Reader on each environment subscription and its DNS zones, and your GitHub token (an owner of the organisation, scopes repo, workflow and admin:org); nothing is changed."
      say "Reading Azure, GitHub (platform github bootstrap plan of each phase) and the portal: a minute or two ..."
    else
      needs "read access only: Reader on each environment subscription and its DNS zones, and an Azure DevOps token (yours); nothing is changed."
      say "Reading Azure, Azure DevOps (platform ado bootstrap plan of each phase) and the portal: a minute or two ..."
    fi
  } >&2
  login="$(az account show --query tenantId --output tsv 2> /dev/null || true)"
  if [ -z "$login" ]; then
    printf 'not-logged-in\n' > "$st/azure"
  elif [ "${login,,}" != "$tenant" ]; then
    printf 'other-tenant %s\n' "$login" > "$st/azure"
  else
    printf 'ok\n' > "$st/azure"
    status_azure
  fi
  status_ado
  status_github
  status_portal
  platform_cli instance status --instance "$instance" --state "$st" ${report_args[@]+"${report_args[@]}"}
}

case "$cmd" in
  preflight) cmd_preflight ;;
  providers) cmd_providers ;;
  dns) cmd_dns ;;
  core) cmd_core ;;
  bootstrap) cmd_bootstrap ;;
  roles) cmd_roles ;;
  entra-permissions) cmd_entra_permissions ;;
  portal-registration) cmd_portal_registration ;;
  demo-registration) cmd_demo_registration ;;
  demo-secret) cmd_demo_secret ;;
  audit-alert) cmd_audit_alert ;;
  ado) cmd_ado ;;
  github) cmd_github ;;
  github-apps) cmd_github_apps ;;
  upgrade) cmd_upgrade ;;
  sync) cmd_sync ;;
  status) cmd_status ;;
esac
