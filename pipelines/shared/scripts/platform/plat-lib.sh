# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # globals are shared with the sourcing script (env_name, names, ...)
# Helpers of the platform pipeline scripts (scripts/platform/*.sh, ADR-0043). Sourced after
# ../lib.sh, never executed.
#
# The platform pipeline of ONE environment deploys infra/platform/environment.bicep as
# platform-{prefix}-{env} with that environment's Azure provisioning identity
# (sc-platform-provisioning-{env}; the platform environment's is sc-platform-provisioning, ADR-0084), only through infra/platform/pipeline/environment.bicepparam with
# the JSON `platform environment inputs` writes. In the portal host environment it also deploys
# infra/platform/portal.bicep as portal-{prefix}-{env}, only through
# infra/platform/pipeline/portal.bicepparam with the JSON `platform environment portal-inputs`
# writes (ADR-0043 decision 10, rule E16). In the hosted demo's environment (demo.environment, else the portal host),
# when instance.yaml turns the demo on, it deploys infra/platform/demo.bicep as demo-{prefix}-{env}, only through
# infra/platform/pipeline/demo.bicepparam with the JSON `platform environment demo-inputs` writes (ADR-0079, rule
# E20); in every environment, when the demo is off or runs elsewhere, plat_demo_remove removes what an earlier run
# deployed there (rule E21). Every name comes from naming.bicep, through a names template of
# infra/platform/pipeline/ evaluated offline (plat_names): platform-names.bicep for the environment's own part,
# portal-names.bicep for the portal's and demo-names.bicep for the hosted demo's (US17.31). Role definitions (roles.bicep), the platform identities (bootstrap.bicep), the portal registration
# and the demo's registration and secret are never written here: a person does that (rule E11).
#
# Layout as in delivery and provisioning (lib.sh): core -> $(Pipeline.Workspace)/s/core,
# platform-config (self) -> s/config; this stage's artifact is written to
# $(Pipeline.Workspace)/saf-out/<artifact>.

set -euo pipefail
shopt -s inherit_errexit
set +x

# The CI shim first: the guard below reports through it (saf_ci_error).
# shellcheck source=../ci.sh
source "$(dirname "${BASH_SOURCE[0]}")/../ci.sh"
saf_ci_detect || exit 1

# plat_env_guard: these scripts hold the provisioning identity's Azure login. A pipeline variable
# that turns on shell tracing or injects code into the CLI would leak it or run code with it:
# refuse to run with any of these exported (as prov_env_guard, rule P17).
plat_env_guard() {
  local v
  for v in SHELLOPTS BASHOPTS BASH_ENV ENV PS4 BASH_XTRACEFD NODE_OPTIONS; do
    if printenv "$v" > /dev/null; then
      saf_ci_error "$v is set in the environment of a platform pipeline step; refusing to run (pipeline variables must not set it)"
      exit 1
    fi
  done
}
plat_env_guard

# shellcheck source=../lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib.sh"

SAF_INSTANCE="$SAF_CONFIG/instance.yaml"
SAF_IMAGES_JSON="$SAF_CORE/images/images.json"
export SAF_INSTANCE SAF_IMAGES_JSON

# The only parameter files the platform pipeline deploys with (tests/check-templates.py rule E05):
# the environment's and, in the portal host only, the portal's (rule E16); and the names of each part (rule E05:
# never built by hand).
plat_env_param="$SAF_CORE/infra/platform/pipeline/environment.bicepparam"
plat_portal_param="$SAF_CORE/infra/platform/pipeline/portal.bicepparam"
plat_demo_param="$SAF_CORE/infra/platform/pipeline/demo.bicepparam"
plat_names_param="$SAF_CORE/infra/platform/pipeline/platform-names.bicepparam"
plat_portal_names_param="$SAF_CORE/infra/platform/pipeline/portal-names.bicepparam"
plat_demo_names_param="$SAF_CORE/infra/platform/pipeline/demo-names.bicepparam"
# The custom roles core defines (only built here, for the roles gate; a person deploys them).
plat_roles_template="$SAF_CORE/infra/platform/roles.bicep"

PLAT_DIR="$SAF_WORK/platform"
mkdir -p "$PLAT_DIR"

[ -f "$SAF_INSTANCE" ] || saf_die "platform-config has no instance.yaml at its root"

plat_valid_env() { [[ "$1" =~ ^[a-z][a-z0-9]{1,7}$ ]]; }
plat_valid_guid() { [[ "$1" =~ ^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$ ]]; }

# plat_env_values: instance.yaml values of SAF_ENV_NAME. Sets env_name, env_kind, subscription,
# region, prefix, and the names this environment signs in with (plat_connection, plat_plan_credential,
# plat_deploy_credential), as `platform pipeline platform-names` gives them (ADR-0084 section 7): the platform
# environment's drop the doubled word, an app environment's carry its logical name. They are never built here.
plat_env_values() {
  env_name="$SAF_ENV_NAME"
  plat_valid_env "$env_name" || saf_die "SAF_ENV_NAME has an invalid shape"
  saf_cli pipeline instance-env --instance "$SAF_INSTANCE" --env "$env_name" --output "$PLAT_DIR/env.json"
  subscription="$(jq -er '.subscriptionId' "$PLAT_DIR/env.json")"
  region="$(jq -er '.region' "$PLAT_DIR/env.json")"
  prefix="$(jq -er '.prefix' "$PLAT_DIR/env.json")"
  env_kind="$(jq -er '.kind' "$PLAT_DIR/env.json")"
  plat_valid_guid "$subscription" || saf_die "instance.yaml has no valid subscriptionId for $env_name"
  saf_cli pipeline platform-names --instance "$SAF_INSTANCE" --env "$env_name" --output "$PLAT_DIR/platform-names.json"
  plat_connection="$(jq -er '.azureDevOps.serviceConnection' "$PLAT_DIR/platform-names.json")"
  plat_plan_credential="$(jq -er '.github.planCredential' "$PLAT_DIR/platform-names.json")"
  plat_deploy_credential="$(jq -er '.github.deployCredential' "$PLAT_DIR/platform-names.json")"
  local sign_in
  for sign_in in "$plat_connection" "$plat_plan_credential" "$plat_deploy_credential"; do
    [[ "$sign_in" =~ ^[A-Za-z0-9._-]{3,120}$ ]] || saf_die "platform pipeline platform-names gave an invalid sign-in name"
  done
}

# plat_approval_environment: the environment that carries the deploy stage's approval, on the CI provider this job runs on
# (the GitHub environment of the deploy job, or the Azure DevOps environment), as `platform pipeline platform-names` gave
# it in plat_env_values (ADR-0084 section 7): the platform environment's drops the doubled word, so it is never built here.
plat_approval_environment() {
  case "$SAF_CI_PROVIDER" in
    github) jq -er '.github.deployEnvironment' "$PLAT_DIR/platform-names.json" ;;
    azure-devops) jq -er '.azureDevOps.environment' "$PLAT_DIR/platform-names.json" ;;
    *) saf_die "plat_approval_environment: unknown CI provider \"$SAF_CI_PROVIDER\"" ;;
  esac
}

# plat_login_check: SAF_SERVICE_CONNECTION names how this job signed in, and az is logged in to the environment's
# subscription (rule E03). Sets tenant. Azure DevOps: the service connection sc-platform-provisioning-<env>. GitHub
# (ADR-0081 section 6): the provisioning identity's federated credential, github-platform-<env> (deploy) or
# github-platform-<env>-plan (plan), which core's platform workflow takes from the same CLI names (rule W16). The
# platform environment's drop the doubled word: sc-platform-provisioning, github-platform, github-platform-plan.
plat_login_check() {
  local current
  case "$SAF_CI_PROVIDER:$SAF_SERVICE_CONNECTION" in
    "azure-devops:$plat_connection" | "github:$plat_deploy_credential" | "github:$plat_plan_credential") ;;
    *) saf_die "SAF_SERVICE_CONNECTION is not this environment's sign-in, $plat_connection or $plat_deploy_credential (template bug)" ;;
  esac
  current="$(az account show --query id --output tsv --only-show-errors)"
  [ "${current,,}" = "${subscription,,}" ] \
    || saf_die "the service connection is logged in to a different subscription than instance.yaml names for $env_name"
  tenant="$(az account show --query tenantId --output tsv --only-show-errors)"
  plat_valid_guid "$tenant" || saf_die "az account show returned no valid tenant"
}

# plat_legacy_bootstrap_guard: a role-convention app environment whose subscription still holds the bootstrap record of the
# legacy names (bootstrap-{prefix}-{env}) was bootstrapped under them: the convention never switches on an environment
# that exists (ADR-0084 section 2), so the plan stops before anything is previewed or approved, as instance.sh does before
# its bootstrap. The record name is `platform instance facts`'s env.<e>.legacyBootstrapDeployment, read in this
# subscription with plat_record (the one `az deployment sub show`). The platform environment is exempt: it has no legacy
# record, and its new name would be the same word. A legacy environment is never refused.
plat_legacy_bootstrap_guard() {
  local convention hosts legacy
  convention="$(jq -er '.azureNames.convention' "$PLAT_DIR/env.json")"
  # jq -r, not -e: -e exits 1 for the value false, which is the platform environment's.
  hosts="$(jq -r '.hostsApps | if type == "boolean" then tostring else error("hostsApps is not a boolean") end' "$PLAT_DIR/env.json")"
  [ "$convention" = role ] && [ "$hosts" = true ] || return 0
  legacy="$(saf_cli instance facts --instance "$SAF_INSTANCE" | sed -n "s/^env\.$env_name\.legacyBootstrapDeployment=//p")"
  [[ "$legacy" =~ ^bootstrap-[a-z0-9-]{1,40}$ ]] || saf_die "platform instance facts gave no legacy bootstrap record name for $env_name"
  plat_record "$legacy" "$PLAT_DIR/legacy-bootstrap.json"
  if [ -f "$PLAT_DIR/legacy-bootstrap.json" ]; then
    saf_die "environment $env_name has the role convention, but subscription $subscription holds the bootstrap record $legacy: it was bootstrapped with the legacy names. A convention never switches on an environment that exists (ADR-0084 section 2): take azureNames out of its entry in instance.yaml, or rebuild the environment (section 13)"
  fi
}

# plat_inputs <pass 1|2> <output>: `platform environment inputs` (schema defaults resolved, the
# saf-jobs digest of core's images.json on pass 2).
plat_inputs() {
  saf_cli environment inputs --instance "$SAF_INSTANCE" --env "$env_name" --images "$SAF_IMAGES_JSON" \
    --pass "$1" --output "$2"
}

# plat_portal_inputs <pass 1|2|auto> <output>: `platform environment portal-inputs` (the portal host
# only; schema defaults resolved; pass 2 with the saf-portal digest of core's images.json and
# portal.clientId; auto = 2 once portal.clientId is set, else 1). With SMTP basic auth in instance.yaml
# (the output's smtpPasswordSecretName), the secret's metadata in the environment vault the output
# names (environmentVault; names from portal-names.bicep, global `portal_names`) decides
# smtpPasswordSecretExists: only `present` gives the portal identity Key Vault Secrets User on it and
# the portal its vault (ADR-0025 amendment 2026-11-14, US10.18). The deploy job reads it again, so a
# secret written or deleted after the approval fails the comparison with the approved inputs.
# With the portal's own host name (ADR-0071) the AzureFrontDoor.Backend ranges of the run: the file named
# by the global `portal_fd_ranges` (the plan resolves them and publishes them in platform_plan; the deploy
# reads that copy, so its inputs equal the approved ones), passed when it exists.
plat_portal_inputs() {
  local pass="$1" out="$2" secret vault state
  local -a fd=()
  if [ -n "${portal_fd_ranges:-}" ] && [ -f "$portal_fd_ranges" ]; then fd=(--fd-ranges "$portal_fd_ranges"); fi
  saf_cli environment portal-inputs --instance "$SAF_INSTANCE" --env "$env_name" --images "$SAF_IMAGES_JSON" \
    --pass "$pass" --smtp-secret absent "${fd[@]}" --output "$out"
  secret="$(jq -r '.smtpPasswordSecretName' "$out")"
  [ -n "$secret" ] || return 0
  case "$(jq -r '.environmentVault' "$out")" in
    private) vault="$(plat_name "$portal_names" environmentVaultPrivate)" ;;
    public) vault="$(plat_name "$portal_names" environmentVaultPublic)" ;;
    *) saf_die "platform environment portal-inputs gave no environmentVault" ;;
  esac
  state="$(plat_secret_state "$vault" "$secret")"
  [ "$state" = present ] || return 0
  saf_cli environment portal-inputs --instance "$SAF_INSTANCE" --env "$env_name" --images "$SAF_IMAGES_JSON" \
    --pass "$pass" --smtp-secret present "${fd[@]}" --output "$out"
}

# plat_fd_ranges <output>: the AzureFrontDoor.Backend IPv4 ranges for the ingress of the portal (ADR-0071) and the
# hosted demo (ADR-0079), as provisioning resolves them for the apps (`az network list-service-tags` of the region,
# then `platform provisioning fd-ranges`). A failure only warns and writes nothing: a portal with its own host name
# or the demo then fails at pass 2 (it needs the ranges), a portal without a host name doesn't need them.
plat_fd_ranges() {
  local file="$1" raw="$PLAT_DIR/service-tags.json" err="$PLAT_DIR/service-tags.err"
  rm -f "$file"
  [[ "$region" =~ ^[a-z0-9]+$ ]] || saf_die "instance.yaml has no valid region for $env_name"
  if ! az network list-service-tags --location "$region" --output json --only-show-errors > "$raw" 2> "$err"; then
    saf_neutralise < "$err" | tail -n 10
    saf_warn "could not read the service tags of $region: a portal with its own host name, or the hosted demo, gets no Front Door ingress ranges in this run"
    return 0
  fi
  if ! saf_cli provisioning fd-ranges --service-tags "$raw" --output "$file" > /dev/null; then
    rm -f "$file"
    saf_warn "the AzureFrontDoor.Backend service tag of $region gave no usable IPv4 ranges: a portal with its own host name, or the hosted demo, can't be deployed in this run"
  fi
  rm -f "$raw"
}

# plat_portal_dns_guard <portal inputs>: before a deployment that writes the portal's CNAME and _dnsauth TXT
# in an Azure DNS zone (ADR-0071, as fd_dns_guard for apps, ADR-0052): a PUT replaces a record set whoever
# made it, so each is read first, and one that exists without the portal's mark (metadata saf-app = portal,
# saf-env = this environment) stops the run. The mark has a third key, saf-instance = the instance prefix
# (ADR-0084 section 10): a record set whose saf-instance names another prefix is another instance's, in a zone the
# instances share, and stops the run too; one with the right saf-app and saf-env and no saf-instance is this
# instance's from before the mark and is stamped by the deployment (the transition gap). Absent record sets are
# fine; without a zone nothing is read.
plat_portal_dns_guard() {
  plat_dns_guard "$1" portal "the portal"
}

# plat_demo_dns_guard <demo inputs>: the same for the hosted demo's CNAME and _dnsauth TXT (ADR-0079), marked
# saf-app = demo-names.bicep's demoDnsOwner (portal--demo), saf-env = this environment, saf-instance = the prefix.
plat_demo_dns_guard() {
  plat_dns_guard "$1" "$(plat_name "$demo_names" demoDnsOwner)" "the hosted demo"
}

# plat_dns_guard <inputs> <owner mark> <label>: plat_portal_dns_guard and plat_demo_dns_guard. A record set is ours when
# saf-app and saf-env match and saf-instance is absent or equals $prefix; any other saf-instance value, an empty one too,
# is foreign. The keys are read in lower case (ARM keeps the case a client wrote); two keys that differ only in case make the record set foreign.
plat_dns_guard() {
  local inputs="$1" mark="$2" label="$3" zone host zone_name zone_sub zone_rg rel name kind file err owner
  zone="$(jq -r '.frontDoor.dnsZoneId // ""' "$inputs")"
  host="$(jq -r '.frontDoor.hostName // ""' "$inputs")"
  [ -n "$zone" ] && [ -n "$host" ] || return 0
  # /subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.Network/dnszones/{zone} (checked by the CLI).
  IFS=/ read -r _ _ zone_sub _ zone_rg _ _ _ zone_name <<< "$zone"
  zone_name="${zone_name,,}"
  if ! plat_valid_guid "$zone_sub" || [ -z "$zone_rg" ] || [ -z "$zone_name" ]; then
    saf_die "the inputs of $label have no valid frontDoor.dnsZoneId"
  fi
  [[ "$host" == *".$zone_name" ]] || saf_die "the host name $host of $label is not below its DNS zone $zone_name"
  rel="${host%".$zone_name"}"
  for kind in cname txt; do
    if [ "$kind" = cname ]; then name="$rel"; else name="_dnsauth.$rel"; fi
    file="$PLAT_DIR/portal-dns-$kind.json"
    err="$file.err"
    rm -f "$file"
    if ! az network dns record-set "$kind" show --subscription "$zone_sub" --resource-group "$zone_rg" --zone-name "$zone_name" \
        --name "$name" --output json --only-show-errors > "$file" 2> "$err"; then
      rm -f "$file"
      grep -Eq 'NotFound' "$err" && continue
      saf_neutralise < "$err" | tail -n 10
      saf_die "could not read the DNS record set ${kind^^} $name in $zone_name ($label)"
    fi
    owner="$(jq -r --arg e "$env_name" --arg a "$mark" --arg i "$prefix" '(.metadata // .properties.metadata // {}) as $raw | ($raw | with_entries(.key |= ascii_downcase)) as $m
      | if ($raw | length) != ($m | length) then "other" elif $m["saf-app"] == $a and $m["saf-env"] == $e and (($m | has("saf-instance") | not) or $m["saf-instance"] == $i) then "ours" else "other" end' "$file")"
    [ "$owner" = ours ] \
      || saf_die "the DNS ${kind^^} record set $name in $zone_name (the host name $host of $label) exists without its mark, or with another instance's (metadata saf-app=$mark, saf-env=$env_name, saf-instance=$prefix; a record of this instance from before saf-instance has none and is stamped by the deployment). The platform never overwrites a record set that isn't its own (ADR-0052, ADR-0084 section 10): delete it, or add that metadata when it is the platform's"
  done
  saf_info "  DNS records of $host in $zone_name: absent or those of $label; the deployment may write them"
}

# plat_secret_state <vault> <secret>: present | absent: whether the secret exists in that environment
# vault (in the environment's platform resource group): the SMTP password, the hosted demo's Easy Auth secret. An ARM GET of Microsoft.KeyVault/vaults/secrets:
# control plane, metadata only, never the value, with the provisioning identity's Contributor; it
# works for the private vault too (as prov_secret_meta). A vault that doesn't exist yet (a private
# vault this run's environment deployment creates) is absent. Any other read error fails.
# Verify in sandbox: KV-9.
plat_secret_state() {
  local vault="$1" secret="$2" platform_rg err="$PLAT_DIR/secret.err" rc
  [[ "$vault" =~ ^kv[a-z0-9]{1,22}$ ]] || { echo "plat_secret_state: invalid vault name" >&2; return 1; }
  [[ "$secret" =~ ^[0-9A-Za-z-]{1,127}$ ]] || { echo "plat_secret_state: invalid secret name" >&2; return 1; }
  platform_rg="$(plat_name "$names" platformResourceGroup)"
  set +e
  az resource show --resource-group "$platform_rg" --namespace Microsoft.KeyVault --parent "vaults/$vault" \
    --resource-type secrets --name "$secret" --query id --output tsv --only-show-errors > /dev/null 2> "$err"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    printf present
    return 0
  fi
  if grep -Eq 'ResourceNotFound|SecretNotFound|ParentResourceNotFound|ResourceGroupNotFound' "$err"; then
    printf absent
    return 0
  fi
  saf_neutralise < "$err" | tail -n 10 >&2
  echo "could not read the secret's metadata in the environment vault" >&2
  return 1
}

# plat_names <environment|portal|demo> <inputs> <output>: the names of one part of the run, evaluated offline with
# `bicep snapshot` for the environment's naming input (the inputs' environmentNaming, ADR-0084), its enabled modes (the
# keys of the inputs' networkModes) and its vaultGeneration; each parameter file takes what its template needs. The
# environment's own part reads platform-names.bicep (global `names`), the portal's portal-names.bicep (`portal_names`,
# the host only) and the hosted demo's demo-names.bicep (`demo_names`): one template for the three came within three of
# ARM's 64 functions (US17.31, rule E05).
plat_names() {
  local part="$1" inputs="$2" out="$3" param snapshot
  case "$part" in
    environment) param="$plat_names_param" ;;
    portal) param="$plat_portal_names_param" ;;
    demo) param="$plat_demo_names_param" ;;
    *) saf_die "plat_names: unknown part \"$part\" (template bug)" ;;
  esac
  snapshot="${param%.bicepparam}.snapshot.json"
  rm -f "$snapshot"
  if ! SAF_PLATFORM_NAMES_JSON="$(jq -c --arg p "$prefix" \
        '{prefix: $p, environmentNaming: .environmentNaming, modes: (.networkModes | keys | map(select(. == "externalOnly" or . == "externalHybrid"))), vaultGeneration: .vaultGeneration}' "$inputs")" \
      bicep snapshot "$param" --subscription-id "$subscription" --tenant-id "$tenant" --location "$region" \
      > "$PLAT_DIR/snapshot.log" 2>&1; then
    saf_neutralise < "$PLAT_DIR/snapshot.log" | tail -n 20
    saf_die "bicep snapshot of ${param##*/} failed"
  fi
  mv "$snapshot" "$out"
}

# plat_env_snapshot <inputs> <output>: environment.bicepparam evaluated offline with `bicep snapshot`
# for these inputs (SAF_ENVIRONMENT_JSON): what environment.bicep would deploy, without Azure. The plan
# reads the CAEs' infrastructure subnets from its predictedResources (`platform environment
# cae-network`, rule E17).
plat_env_snapshot() {
  local inputs="$1" out="$2" snapshot="${plat_env_param%.bicepparam}.snapshot.json"
  rm -f "$snapshot"
  if ! SAF_ENVIRONMENT_JSON="$(cat "$inputs")" SAF_PORTAL_JSON='' \
      bicep snapshot "$plat_env_param" --subscription-id "$subscription" --tenant-id "$tenant" --location "$region" \
      > "$PLAT_DIR/env-snapshot.log" 2>&1; then
    saf_neutralise < "$PLAT_DIR/env-snapshot.log" | tail -n 20
    saf_die "bicep snapshot of environment.bicepparam failed"
  fi
  mv "$snapshot" "$out"
}

# plat_cae_read <resource group> <cae>: the CAE's resource JSON (`az resource show`, one line), or
# null when it doesn't exist. Any other read error fails, so the plan never takes an unreadable CAE
# for a new one (rule E17).
plat_cae_read() {
  local rg="$1" cae="$2" err="$PLAT_DIR/cae.err" json rc
  set +e
  json="$(az resource show --resource-group "$rg" --name "$cae" --resource-type Microsoft.App/managedEnvironments \
    --output json --only-show-errors 2> "$err")"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$err"; then
      printf null
      return 0
    fi
    saf_neutralise < "$err" | tail -n 10 >&2
    echo "could not read the CAE $cae" >&2
    return 1
  fi
  jq -c . <<< "$json"
}

# plat_former_db_read <portal resource group> <server> <zone>: present | absent, whether anything of
# the portal's former PostgreSQL database (ADR-0070 decision 6) is still there: the server, or the
# portal's postgres zone (a pass 1 that failed on the server leaves the zone and its link behind), each
# read with `az resource show`. absent only when neither is found; any other read error fails (rule E18).
plat_former_db_read() {
  local rg="$1" err="$PLAT_DIR/former-db.err" rc pair name type
  for pair in "$2|Microsoft.DBforPostgreSQL/flexibleServers" "$3|Microsoft.Network/privateDnsZones"; do
    name="${pair%%|*}"
    type="${pair#*|}"
    set +e
    az resource show --resource-group "$rg" --name "$name" --resource-type "$type" \
      --query id --output tsv --only-show-errors > /dev/null 2> "$err"
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      printf present
      return 0
    fi
    if ! grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$err"; then
      saf_neutralise < "$err" | tail -n 10 >&2
      echo "could not read $name ($type), of the portal's former PostgreSQL database" >&2
      return 1
    fi
  done
  printf absent
}

# plat_former_db_remove <portal resource group>: deletes what portal.bicep created for the portal's
# PostgreSQL database before ADR-0070 (decision 6), in this order and only these four, all in the
# portal resource group and named by portal-names.bicep: the server's private endpoint, the server
# with its database, the portal's postgres zone's link to the portal VNet, and that zone (a zone with a
# link can't be deleted). Deleting what is already gone succeeds, so a failed run is re-run safely.
# Called only by deploy_portal(), after the portal's latest revision on Azure SQL is ready (rule E18).
# Verify in sandbox: PLAT-11.
plat_former_db_remove() {
  local rg="$1" base server endpoint zone link id
  server="$(plat_name "$portal_names" portalFormerPostgresServer)"
  endpoint="$(plat_name "$portal_names" portalFormerPostgresEndpoint)"
  zone="$(plat_name "$portal_names" portalFormerPostgresZone)"
  link="$(plat_name "$portal_names" portalFormerPostgresZoneLink)"
  base="/subscriptions/$subscription/resourceGroups/$rg/providers"
  for id in "$base/Microsoft.Network/privateEndpoints/$endpoint" \
            "$base/Microsoft.DBforPostgreSQL/flexibleServers/$server" \
            "$base/Microsoft.Network/privateDnsZones/$zone/virtualNetworkLinks/$link" \
            "$base/Microsoft.Network/privateDnsZones/$zone"; do
    saf_info "  deleting $id"
    if ! az resource delete --ids "$id" --only-show-errors > "$PLAT_DIR/former-db-delete.log" 2>&1; then
      if grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$PLAT_DIR/former-db-delete.log"; then
        continue
      fi
      saf_neutralise < "$PLAT_DIR/former-db-delete.log" | tail -n 20
      saf_die "could not delete $id (the portal's former PostgreSQL database, ADR-0070): the portal already runs on Azure SQL; run the pipeline again"
    fi
  done
}

# plat_name <names file> <output name>: one output of a names snapshot (plat_names: "$names", "$portal_names" or
# "$demo_names"; rule E05 holds each read to its template's outputs).
plat_name() {
  jq -er --arg n "$2" '.outputs[$n] // empty' "$1" || { echo "the names snapshot ${1##*/} has no output $2" >&2; return 1; }
}

# plat_record <deployment> <output>: the deployment record (raw `az deployment sub show`), or no
# output file when there is none.
plat_record() {
  local name="$1" out="$2" err="$PLAT_DIR/record.err" rc
  rm -f "$out"
  set +e
  az deployment sub show --name "$name" --output json --only-show-errors > "$out.tmp" 2> "$err"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    mv "$out.tmp" "$out"
    return 0
  fi
  rm -f "$out.tmp"
  grep -q 'DeploymentNotFound' "$err" && return 0
  saf_neutralise < "$err" | tail -n 20
  saf_die "could not read the deployment record $name"
}

# plat_arm <validate|what-if|create> <environment|portal|demo> <inputs> <deployment name> <output>: every
# `az deployment` of the platform pipeline (rule E05), at subscription scope, only with
# environment.bicepparam (the inputs in SAF_ENVIRONMENT_JSON) or, in the portal host, portal.bicepparam
# (SAF_PORTAL_JSON; rule E16) and demo.bicepparam (SAF_DEMO_JSON; rule E20). Each parameter file reads only its
# own variable, the others stay empty. create retries RBAC propagation delays (classify-deploy-error).
plat_arm() {
  local action="$1" part="$2" inputs="$3" name="$4" out="$5" err="$PLAT_DIR/arm.err" attempt=0 rc verdict
  local param env_json='' portal_json='' demo_json=''
  local -a delays=(30 60 120 240)
  case "$part" in
    environment) param="$plat_env_param"; env_json="$(cat "$inputs")" ;;
    portal) param="$plat_portal_param"; portal_json="$(cat "$inputs")" ;;
    demo) param="$plat_demo_param"; demo_json="$(cat "$inputs")" ;;
    *) saf_die "plat_arm: unknown part $part" ;;
  esac
  while :; do
    attempt=$((attempt + 1))
    [ "$action" != create ] || saf_info "Deploying $name (attempt $attempt)"
    set +e
    case "$action" in
      validate)
        SAF_ENVIRONMENT_JSON="$env_json" SAF_PORTAL_JSON="$portal_json" SAF_DEMO_JSON="$demo_json" az deployment sub validate --name "$name" --location "$region" \
          --parameters "$param" --only-show-errors --output json > "$out" 2> "$err"
        ;;
      what-if)
        SAF_ENVIRONMENT_JSON="$env_json" SAF_PORTAL_JSON="$portal_json" SAF_DEMO_JSON="$demo_json" az deployment sub what-if --name "$name" --location "$region" \
          --parameters "$param" --no-pretty-print --only-show-errors --output json > "$out" 2> "$err"
        ;;
      create)
        SAF_ENVIRONMENT_JSON="$env_json" SAF_PORTAL_JSON="$portal_json" SAF_DEMO_JSON="$demo_json" az deployment sub create --name "$name" --location "$region" \
          --parameters "$param" --only-show-errors --output json > "$out" 2> "$err"
        ;;
      *) saf_die "plat_arm: unknown action $action" ;;
    esac
    rc=$?
    set -e
    [ "$rc" -ne 0 ] || return 0
    saf_neutralise < "$err" | tail -n 30
    if [ "$action" = create ]; then
      verdict="$(saf_cli pipeline classify-deploy-error --log "$err" || true)"
      if [ "$verdict" = retry ] && [ "$attempt" -le "${#delays[@]}" ]; then
        saf_info "RBAC propagation delay; retrying in ${delays[$((attempt - 1))]} s."
        sleep "${delays[$((attempt - 1))]}"
        continue
      fi
    fi
    saf_die "$action of $name failed"
  done
}

# plat_core_images_registry: coreImages.registry of instance.yaml (the source of the saf-jobs import).
plat_core_images_registry() {
  local registry
  registry="$(node -e '
    import(process.argv[1]).then((m) => {
      const r = m.loadInstanceFile(process.argv[2]).coreImages?.registry;
      process.stdout.write(typeof r === "string" ? r : "");
    }).catch(() => process.exit(1));' \
    "$SAF_CORE/tools/platform-cli/dist/src/provisioning/model.js" "$SAF_INSTANCE")"
  [[ "$registry" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?(/[a-z0-9]+([._-][a-z0-9]+)*)*$ ]] \
    || { echo "instance.yaml has no valid coreImages.registry" >&2; return 1; }
  printf '%s' "$registry"
}

# plat_jobs_digest: the saf-jobs digest core's images.json pins.
plat_jobs_digest() {
  local digest
  digest="$(jq -er '.images["saf-jobs"].digest' "$SAF_IMAGES_JSON")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "images.json has no valid saf-jobs digest" >&2; return 1; }
  printf '%s' "$digest"
}

# plat_job_state <resource group> <job> <repository> <digest>: missing | outdated | current, as
# prov_job_state: whether the job exists and runs <repository>@<digest>. Any other read error fails.
plat_job_state() {
  local rg="$1" job="$2" repo="$3" digest="$4" err="$PLAT_DIR/job.err" image rc
  set +e
  image="$(az resource show --resource-group "$rg" --name "$job" --resource-type Microsoft.App/jobs \
    --query 'properties.template.containers[0].image' --output tsv --only-show-errors 2> "$err")"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$err"; then
      printf missing
      return 0
    fi
    saf_neutralise < "$err" | tail -n 10 >&2
    echo "could not read the platform job $job" >&2
    return 1
  fi
  if [[ "$image" == *"/$repo@$digest" ]]; then printf current; else printf outdated; fi
}

# plat_portal_digest: the saf-portal digest core's images.json pins (the portal host only, rule E16).
plat_portal_digest() {
  local digest
  digest="$(jq -er '.images["saf-portal"].digest' "$SAF_IMAGES_JSON")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "images.json has no valid saf-portal digest" >&2; return 1; }
  printf '%s' "$digest"
}

# plat_demo_digest: the saf-demo digest core's images.json pins (the hosted demo in its environment, rule E20).
plat_demo_digest() {
  local digest
  digest="$(jq -er '.images["saf-demo"].digest' "$SAF_IMAGES_JSON")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "images.json has no valid saf-demo digest" >&2; return 1; }
  printf '%s' "$digest"
}

# plat_demo_inputs <pass 1|2|auto> <output>: `platform environment demo-inputs` (every environment; ADR-0079,
# rule E20): {"enabled": false} when instance.yaml doesn't turn the hosted demo on or runs it in another environment
# (demo.environment); otherwise the inputs, with
# whether the demo's Easy Auth secret exists in the public environment vault (an ARM read of its metadata, names
# from demo-names.bicep: global `demo_names`; only `present` gives the demo identity Key Vault Secrets User on it
# and lets pass 2 deploy the Container App) and the run's AzureFrontDoor.Backend ranges (the file named by the
# global `portal_fd_ranges`: the portal's step resolves them in the host, plan_demo in any other environment). The deploy job reads it again, so a secret written or deleted after
# the approval fails the comparison with the approved inputs.
plat_demo_inputs() {
  local pass="$1" out="$2" vault secret state
  local -a fd=()
  if [ -n "${portal_fd_ranges:-}" ] && [ -f "$portal_fd_ranges" ]; then fd=(--fd-ranges "$portal_fd_ranges"); fi
  saf_cli environment demo-inputs --instance "$SAF_INSTANCE" --env "$env_name" --images "$SAF_IMAGES_JSON" \
    --pass "$pass" --secret absent "${fd[@]}" --output "$out" > /dev/null
  [ "$(jq -r '.enabled' "$out")" = true ] || return 0
  vault="$(plat_name "$demo_names" environmentVaultPublic)"
  secret="$(plat_name "$demo_names" demoEasyAuthSecret)"
  state="$(plat_secret_state "$vault" "$secret")"
  [ "$state" = present ] || return 0
  saf_cli environment demo-inputs --instance "$SAF_INSTANCE" --env "$env_name" --images "$SAF_IMAGES_JSON" \
    --pass "$pass" --secret present "${fd[@]}" --output "$out" > /dev/null
}

# plat_resource_state <resource ID>: present | absent, an `az resource show`; absent only when Azure says it (or its
# parent or group) isn't there, any other read error fails. The hosted demo's leftovers (rule E21).
plat_resource_state() {
  local id="$1" err="$PLAT_DIR/resource.err" rc
  set +e
  az resource show --ids "$id" --query id --output tsv --only-show-errors > /dev/null 2> "$err"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    printf present
    return 0
  fi
  if grep -Eq 'ResourceNotFound|ResourceGroupNotFound|ParentResourceNotFound|NotFound' "$err"; then
    printf absent
    return 0
  fi
  saf_neutralise < "$err" | tail -n 10 >&2
  echo "could not read $id" >&2
  return 1
}

# plat_group_state <resource group>: present | absent, an `az group show` in this subscription; any other read error
# fails. The hosted demo's resource group (rules E20, E21).
plat_group_state() {
  local rg="$1" err="$PLAT_DIR/group.err" rc
  [[ "$rg" =~ ^[-a-z0-9._()]{1,90}$ ]] || { echo "plat_group_state: invalid resource group name" >&2; return 1; }
  set +e
  az group show --name "$rg" --query id --output tsv --only-show-errors > /dev/null 2> "$err"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    printf present
    return 0
  fi
  if grep -Eq 'ResourceGroupNotFound' "$err"; then
    printf absent
    return 0
  fi
  saf_neutralise < "$err" | tail -n 10 >&2
  echo "could not read the resource group $rg" >&2
  return 1
}

# plat_demo_remove <removal.json>: removes the hosted demo from this environment when instance.yaml turned it off or
# moved it to another one (demo.environment; ADR-0079, rule E21):
# what `platform environment demo-removal` names (from demo-names.bicep and the demo's deployment record), in
# this order and nothing else:
#   1. the demo identity's role assignments at exactly the two scopes demo.bicep writes (roleScopes: the platform
#      registry, the secret easyauth-portal), found by principal and scope; any other assignment stays, with a
#      warning;
#   2. its Front Door route, custom domain (only when the domain's hostName is the record's), origin and origin
#      group in this environment's profile;
#   3. its CNAME and _dnsauth TXT in an Azure DNS zone, only with the demo's mark (saf-app = demoDnsOwner,
#      saf-env = this environment, saf-instance absent or this instance's prefix: another instance's record in a shared
#      zone is left alone, ADR-0084 section 10);
#   4. its resource group rg-{prefix}-demo-{env} (the CAE, the Container App, the identity).
# Deleting what is already gone succeeds, so a failed run is re-run safely. The demo's registration and its
# Easy Auth secret are a person's to delete (instance.sh; docs/runbooks/hosted-demo.md). Verify in sandbox: DEMO-7.
plat_demo_remove() {
  local removal="$1" err="$PLAT_DIR/demo-remove.err" rg identity principal scope id kind host got owner rc
  rg="$(jq -r '.resourceGroup' "$removal")"
  identity="$(jq -r '.identity.name' "$removal")"
  if [ -z "$rg" ] || [ -z "$identity" ] || [ "$rg" != "$(plat_name "$demo_names" demoResourceGroup)" ] \
      || [ "$identity" != "$(plat_name "$demo_names" demoIdentity)" ]; then
    saf_die "the removal list names another resource group or identity than the hosted demo's"
  fi
  # 1. The demo identity's two role assignments.
  set +e
  principal="$(az identity show --resource-group "$rg" --name "$identity" --query principalId --output tsv --only-show-errors 2> "$err")"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$err" || { saf_neutralise < "$err" | tail -n 10; saf_die "could not read the hosted demo's identity $identity"; }
    principal=""
  fi
  if [ -n "$principal" ]; then
    plat_valid_guid "$principal" || saf_die "az identity show returned no valid principal for $identity"
    while IFS= read -r scope; do
      az role assignment list --scope "$scope" --fill-principal-name false --fill-role-definition-name false \
        --output json --only-show-errors > "$PLAT_DIR/demo-assignments.json"
      while IFS= read -r id; do
        [ -n "$id" ] || continue
        saf_info "  deleting the role assignment ${id##*/} of $identity at $scope"
        az role assignment delete --ids "$id" --only-show-errors --output none
      done < <(jq -r --arg p "$principal" --arg s "$scope" '.[] | select(.principalId == $p and ((.scope // "") | ascii_downcase) == ($s | ascii_downcase)) | .id' "$PLAT_DIR/demo-assignments.json")
    done < <(jq -r '.roleScopes[]' "$removal")
  fi
  # 2. Front Door: route, custom domain, origin, origin group.
  while IFS=$'\t' read -r kind id; do
    if [ "$kind" = customDomain ]; then
      host="$(jq -r '.customDomainHost // ""' "$removal")"
      set +e
      got="$(az resource show --ids "$id" --query properties.hostName --output tsv --only-show-errors 2> "$err")"
      rc=$?
      set -e
      if [ "$rc" -ne 0 ]; then
        grep -Eq 'NotFound' "$err" && continue
        saf_neutralise < "$err" | tail -n 10
        saf_die "could not read the hosted demo's custom domain $id"
      fi
      if [ "${got,,}" != "${host,,}" ]; then
        saf_warn "the custom domain ${id##*/} serves $got, not the hosted demo's $host: it is left alone"
        continue
      fi
    fi
    saf_info "  deleting $id"
    if ! az resource delete --ids "$id" --only-show-errors > "$err" 2>&1; then
      grep -Eq 'NotFound' "$err" && continue
      saf_neutralise < "$err" | tail -n 20
      saf_die "could not delete $id (the hosted demo's Front Door object): run the pipeline again"
    fi
  done < <(jq -r '.frontDoor[] | [.kind, .id] | @tsv' "$removal")
  # 3. DNS records with the demo's mark only.
  while IFS= read -r id; do
    set +e
    owner="$(az resource show --ids "$id" --output json --only-show-errors 2> "$err" | jq -r --arg e "$env_name" --arg a "$(jq -r '.dnsOwner' "$removal")" --arg i "$prefix" \
      '(.properties.metadata // .metadata // {}) as $raw | ($raw | with_entries(.key |= ascii_downcase)) as $m | if ($raw | length) != ($m | length) then "other" elif $m["saf-app"] == $a and $m["saf-env"] == $e and (($m | has("saf-instance") | not) or $m["saf-instance"] == $i) then "ours" else "other" end')"
    rc=$?
    set -e
    if [ "$rc" -ne 0 ] || [ -z "$owner" ]; then
      grep -Eq 'NotFound' "$err" && continue
      saf_neutralise < "$err" | tail -n 10
      saf_die "could not read the hosted demo's DNS record set $id"
    fi
    if [ "$owner" != ours ]; then
      saf_warn "the DNS record set ${id##*/} has no hosted demo mark: it is left alone"
      continue
    fi
    saf_info "  deleting $id"
    az resource delete --ids "$id" --only-show-errors --output none
  done < <(jq -r '.dns[].id' "$removal")
  # 4. The resource group.
  saf_info "  deleting the resource group $rg"
  if ! az group delete --name "$rg" --yes --only-show-errors > "$err" 2>&1; then
    grep -Eq 'ResourceGroupNotFound' "$err" && return 0
    saf_neutralise < "$err" | tail -n 20
    saf_die "could not delete the resource group $rg (the hosted demo): run the pipeline again"
  fi
}

# plat_app_state <resource group> <container app> <repository> <digest>: missing | outdated | current,
# as plat_job_state, for the portal's and the hosted demo's Container App (rules E16, E20): whether it exists and runs
# <repository>@<digest>. Any other read error fails.
plat_app_state() {
  local rg="$1" app="$2" repo="$3" digest="$4" err="$PLAT_DIR/app.err" image rc
  set +e
  image="$(az resource show --resource-group "$rg" --name "$app" --resource-type Microsoft.App/containerApps \
    --query 'properties.template.containers[0].image' --output tsv --only-show-errors 2> "$err")"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if grep -Eq 'ResourceNotFound|ResourceGroupNotFound' "$err"; then
      printf missing
      return 0
    fi
    saf_neutralise < "$err" | tail -n 10 >&2
    echo "could not read the Container App $app" >&2
    return 1
  fi
  if [[ "$image" == *"/$repo@$digest" ]]; then printf current; else printf outdated; fi
}

# plat_app_ready <resource group> <container app> <minutes>: waits until the app's latest revision is
# also its latest ready revision (for the portal: its readiness probe /readyz answers), polling every
# 30 s; returns 1 when that doesn't happen in time. TODO(verify): PLAT-7, that latestReadyRevisionName
# follows the readiness probe (a revision that never gets ready leaves it on the previous one).
plat_app_ready() {
  local rg="$1" app="$2" minutes="$3" waited=0 latest ready
  while :; do
    latest="$(az resource show --resource-group "$rg" --name "$app" --resource-type Microsoft.App/containerApps \
      --query 'properties.latestRevisionName' --output tsv --only-show-errors)"
    ready="$(az resource show --resource-group "$rg" --name "$app" --resource-type Microsoft.App/containerApps \
      --query 'properties.latestReadyRevisionName' --output tsv --only-show-errors)"
    if [ -n "$latest" ] && [ "$latest" = "$ready" ]; then
      return 0
    fi
    [ "$waited" -lt $((minutes * 60)) ] || return 1
    sleep 30
    waited=$((waited + 30))
  done
}
