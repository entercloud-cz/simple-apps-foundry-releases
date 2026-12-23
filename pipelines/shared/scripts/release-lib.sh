# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # globals are shared with the sourcing script (deploy.sh, preview.sh)
# Helpers shared by deploy.sh, preview.sh and release-record.sh (on Azure DevOps inside AzureCLI@2 with the environment's
# service connection, on GitHub after azure/login in the job's GitHub environment). Sourced after lib.sh, never executed.
# Expects these globals from the caller:
#   work           scratch directory of the step
#   SAF_SLUG, SAF_ENV_NAME, and the names of the job's sign-in: on Azure DevOps SAF_SERVICE_CONNECTION and
#   SAF_ADO_ENVIRONMENT, on GitHub SAF_GITHUB_ENVIRONMENT (template or workflow constants)
#   saf_github_job (GitHub, optional) which of the environment's GitHub environments the job runs in: live (the
#                  default; delivery-names.bicep githubEnvironment, {env}), preview (githubPreviewEnvironment,
#                  {env}-preview, ADR-0090 section 11: preview.sh) or either (release-record.sh read, in both jobs)
# and sets: names_param, release_param, units_file (the core's infra/app/units.json: the release template this core
# applies, ADR-0092 section 1), subscription, region, prefix, env_promote_from, env_naming (the environment's
# naming input, ADR-0084, as one JSON object).
# saf_bicep_pin_check is in lib.sh (shared with the provisioning scripts).

set -euo pipefail

names_param="$SAF_CORE/infra/app/delivery/delivery-names.bicepparam"
release_param="$SAF_CORE/infra/app/delivery/release.bicepparam"
units_file="$SAF_CORE/infra/app/units.json"

# Environment from instance.yaml; az must be logged in to its subscription. With saf_kind=website (set by
# website-deploy.sh): a public website promotes nothing (ADR-0080, amended 2026-11-29), so the environment's
# promoteFrom isn't compared with the pipeline's. The environment's naming input (ADR-0084: convention, role, token) is
# instance.yaml's, read by `platform pipeline instance-env`: a platform-owned source, never the app repository
# (ADR-0029, hard rule 3). Its names, an app's resource group, registry and vaults among them, follow its token, which is
# not the environment's name in the role convention; the logical name SAF_ENV_NAME names what is shared (the service
# connection, the Azure DevOps environment).
saf_environment() {
  local current
  saf_environment_input
  if [ "${saf_kind:-app}" != website ] && [ "$env_promote_from" != "${SAF_PROMOTE_FROM:-}" ]; then
    saf_die "promoteFrom of $SAF_ENV_NAME in instance.yaml differs from the pipeline's environment list"
  fi
  current="$(az account show --query id --output tsv --only-show-errors)"
  [ "${current,,}" = "${subscription,,}" ] \
    || saf_die "the service connection is logged in to a different subscription than instance.yaml names for $SAF_ENV_NAME"
}

# saf_environment_input: the environment SAF_ENV_NAME as instance.yaml has it ($work/env.json), without saf_environment's
# checks against the pipeline and the signed-in subscription. release-record.sh reads a source environment's names with
# it (with the source's SAF_ENV_NAME and work local to its caller), so the naming input is read here only (T38).
saf_environment_input() {
  saf_cli pipeline instance-env --instance "$SAF_CONFIG/instance.yaml" --env "$SAF_ENV_NAME" --output "$work/env.json"
  subscription="$(jq -er '.subscriptionId' "$work/env.json")"
  region="$(jq -er '.region' "$work/env.json")"
  prefix="$(jq -er '.prefix' "$work/env.json")"
  env_promote_from="$(jq -r '.promoteFrom // ""' "$work/env.json")"
  env_naming="$(jq -ce '.azureNames' "$work/env.json")" || saf_die "instance-env wrote no naming input for $SAF_ENV_NAME"
  [ "$(jq -r '.hostsApps' "$work/env.json")" = true ] || saf_die "$SAF_ENV_NAME is the platform environment: no app is delivered there"
}

# saf_names <generation: JSON number or null> <output file>: delivery-names.bicep (the names delivery reads; provisioning's
# are in names.bicep, US17.31) evaluated offline with `bicep snapshot`; every name comes from naming.bicep (ADR-0020), with
# the environment's naming input (env_naming).
saf_names() {
  local snapshot="${names_param%.bicepparam}.snapshot.json"
  rm -f "$snapshot"
  if ! SAF_NAMES_JSON="$(jq -nc --arg p "$prefix" --arg s "$SAF_SLUG" --arg e "$SAF_ENV_NAME" --argjson n "$env_naming" --argjson g "$1" \
        '{prefix: $p, slug: $s, environmentName: $e, environmentNaming: $n, generation: $g}')" \
      bicep snapshot "$names_param" --subscription-id "$subscription" --location "$region" > "$work/snapshot.log" 2>&1; then
    saf_neutralise < "$work/snapshot.log" | tail -n 20
    saf_die "bicep snapshot of delivery-names.bicepparam failed"
  fi
  mv "$snapshot" "$2"
}

saf_name_of() { # saf_name_of <snapshot file> <output name>
  jq -er --arg n "$2" '.outputs[$n] // empty' "$1"
}

# Names #1 and the release record of the environment. Sets rg, deployment, container_app,
# repository and writes $work/record.json (ARM parameters of the last release-{slug}).
saf_release_record() {
  local live preview
  saf_names null "$work/names.json"
  rg="$(saf_name_of "$work/names.json" appResourceGroup)"
  deployment="$(saf_name_of "$work/names.json" releaseDeployment)"
  container_app="$(saf_name_of "$work/names.json" containerApp)"
  repository="$(saf_name_of "$work/names.json" registryRepository)"
  # The names the job signed in with are the names naming.bicep defines: Azure DevOps' service connection and
  # environment (the template wires them by name at compile time; tests/check-templates.py checks the formats offline
  # too), or GitHub's environment, whose federated credential is the delivery identity's (ADR-0090 section 11).
  case "$SAF_CI_PROVIDER" in
    github)
      live="$(saf_name_of "$work/names.json" githubEnvironment)"
      preview="$(saf_name_of "$work/names.json" githubPreviewEnvironment)"
      case "${saf_github_job:-live}" in
        live) [ "$SAF_GITHUB_ENVIRONMENT" = "$live" ] ;;
        preview) [ "$SAF_GITHUB_ENVIRONMENT" = "$preview" ] ;;
        either) [ "$SAF_GITHUB_ENVIRONMENT" = "$live" ] || [ "$SAF_GITHUB_ENVIRONMENT" = "$preview" ] ;;
        *) false ;;
      esac || saf_die "the GitHub environment of this job differs from naming.bicep's ${saf_github_job:-live} environment of $SAF_ENV_NAME"
      ;;
    *)
      [ "$(saf_name_of "$work/names.json" adoServiceConnection)" = "$SAF_SERVICE_CONNECTION" ] \
        || saf_die "service connection name differs from naming.bicep adoServiceConnection"
      [ "$(saf_name_of "$work/names.json" adoEnvironment)" = "$SAF_ADO_ENVIRONMENT" ] \
        || saf_die "environment name differs from naming.bicep adoEnvironment"
      ;;
  esac

  if ! az deployment group show --resource-group "$rg" --name "$deployment" \
      --query '{parameters: properties.parameters, state: properties.provisioningState}' \
      --output json --only-show-errors > "$work/record-full.json" 2> "$work/record.err"; then
    if grep -Eq 'DeploymentNotFound|ResourceGroupNotFound' "$work/record.err"; then
      saf_die "bootstrap release missing: provisioning must run release.bicep first"
    fi
    saf_neutralise < "$work/record.err" | tail -n 20
    saf_die "could not read the release record $deployment in $rg"
  fi
  jq '.parameters' "$work/record-full.json" > "$work/record.json"
  saf_info "Release record: $deployment in $rg (last state $(jq -r '.state // "unknown"' "$work/record-full.json" | tr -cd 'A-Za-z'))"
}

# Names #2 with the record's generation: the environment's registry. Sets generation, registry,
# login_server, registry_id.
saf_registry() {
  generation="$(jq -er '.generation.value' "$work/record.json")"
  [[ "$generation" =~ ^[0-9]+$ ]] || saf_die "the release record has no valid generation"
  saf_names "$generation" "$work/names-registry.json"
  registry="$(saf_name_of "$work/names-registry.json" containerRegistry)"
  az acr show --name "$registry" --resource-group "$rg" --query '{loginServer: loginServer, id: id}' \
    --output json --only-show-errors > "$work/registry.json"
  login_server="$(jq -er '.loginServer' "$work/registry.json")"
  registry_id="$(jq -er '.id' "$work/registry.json")"
  [[ "$login_server" =~ ^[a-z0-9.-]+$ ]] || saf_die "unexpected login server for $registry"
  [[ "$registry_id" =~ ^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\.ContainerRegistry/registries/[^/]+$ ]] \
    || saf_die "unexpected registry resource id for $registry"
}

# The runs the Container App was last released by and with (tags written by release.bicep). Sets deployed_image_run and
# deployed_commit (saf-run-id and saf-commit: the run that built the image), and deployed_run: the run that deployed it
# (saf-deploy-run-id, which after going back to run N is the run that went back, not N), or, for a release deployed
# before that tag, the image's run. Digits, 40 hex, or empty.
saf_deployed_run() {
  local deploy_tag
  az resource show --resource-group "$rg" --name "$container_app" --resource-type Microsoft.App/containerApps \
    --query '{tags: tags, image: properties.template.containers[0].image}' \
    --output json --only-show-errors > "$work/app-current.json"
  deployed_image_run="$(jq -r '.tags["saf-run-id"] // "" | tostring' "$work/app-current.json")"
  deployed_commit="$(jq -r '.tags["saf-commit"] // "" | tostring' "$work/app-current.json")"
  deploy_tag="$(jq -r '.tags["saf-deploy-run-id"] // "" | tostring' "$work/app-current.json")"
  [[ "$deployed_image_run" =~ ^[0-9]{1,18}$ ]] || deployed_image_run=""
  [[ "$deployed_commit" =~ ^[0-9a-f]{40}$ ]] || deployed_commit=""
  [[ "$deploy_tag" =~ ^[0-9]{1,18}$ ]] || deploy_tag=""
  deployed_run="${deploy_tag:-$deployed_image_run}"
}

# True when a NEWER pipeline run than this one deployed what the Container App runs (deliver and redeploy alike: a
# going back is a run like any other, ADR-0029). The same run again (a re-run keeps its ID) is not newer.
saf_newer_run_deployed() {
  [ -n "$deployed_run" ] && (( 10#$deployed_run > 10#$SAF_RUN_ID ))
}
