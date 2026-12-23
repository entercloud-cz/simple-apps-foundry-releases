#!/usr/bin/env bash
# release-record.sh write|read — an app's release record (ADR-0081 section 4, ADR-0090 section 10, US16.14): the
# release manifest, the release result and the Trivy report of run N, kept as an OCI artifact in the environment's
# registry next to the image (naming.bicep registryReleaseRepository: saf-release/{slug}, tag run-{N}; the manifest's
# annotations name the app, the run, the commit and the image's digest). A redeploy or a rollback on GitHub reads the
# record instead of run N, whose artifacts and run expire. Runs in a job signed in with the app's per-environment
# delivery identity (ADR-0021); the CLI decides and checks (`platform pipeline release-record`, `release-record-check`),
# this script moves the bytes with oras and az (ADR-0088).
#
#   write  the deploy job's last step before the deploy event, after deploy.sh (its smoke test passed): from
#          deploy.sh's release-result.json, a build environment (push mode) pushes the record of a deliver run that
#          released (oras push, Repository Writer); a promotion environment imports its source environment's record
#          of the same run by digest (az acr import --force, Data Importer and Data Reader on the source registry, the
#          roles the image's import uses: no role widens), from the registry naming gives the source (release-result-<S>
#          must name it); a skipped or failed deploy and a rollback write none, so a record always names the run that
#          built the image, and an environment keeps one only after it released that image.
#          Writes record.json next to release-result.json (the artifact release-result-<env>): the next promotion
#          imports that record. Reads: the release manifest, release-result-<env>, the scan report (scan/trivy.json,
#          push), source.json (redeploy) and release-result-<S> with its record.json (import).
#   read   a redeploy's jobs that sign in to Azure (preview and deploy), before gate.sh, preview.sh and deploy.sh:
#          the target's record of run N (path rollback) or, for a promotion environment without one, the record of N
#          in its source environment S (path promotion: the default branch only); prod takes only the default branch
#          (`release-record-check`, verify-source-run's rules). Stages what Azure DevOps's source stage stages
#          (source-run.sh check): release-manifest/{release-manifest.json, source.json}, scan/trivy.json (gate.sh
#          re-checks it against today's instance.yaml in prod) and, on the path promotion, release-result-<S>/
#          {release-result.json, record.json} (where deploy.sh imports the image from, and the record write imports).
#          A missing or damaged record stops the job before any Azure write; read itself writes nothing.
#
# Azure DevOps runs neither: it keeps its retention leases and run artifacts (ADR-0081 section 4; a common record for
# both providers is US16.26). Both registries are read through `az acr login --expose-token` and oras
# (--registry-config in the step's scratch folder, removed on exit).
# Verify in sandbox: GH-8 (the push and the import of a record with these roles), REC-1 (the source registry's login
# server and token with Data Importer and Data Reader only, in another subscription).
#
# Env (workflow constants): SAF_SLUG, SAF_ENV_NAME, the names of the job's sign-in (GitHub: SAF_GITHUB_ENVIRONMENT, the
# job's {env}, or for read also {env}-preview; Azure DevOps, in the tests: SAF_SERVICE_CONNECTION and SAF_ADO_ENVIRONMENT),
# SAF_PROMOTE_FROM (empty for a build environment); read also SAF_SOURCE_RUN_ID, SAF_TARGET_KIND, SAF_DEFAULT_BRANCH.
# From ci.sh: SAF_RUN_ID.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command_name="${1:-}"
case "$command_name" in
  write | read) ;;
  *)
    echo "usage: release-record.sh write|read" >&2
    exit 2
    ;;
esac

saf_require_env SAF_SLUG SAF_ENV_NAME SAF_RUN_ID
case "$SAF_CI_PROVIDER" in
  github) saf_require_env SAF_GITHUB_ENVIRONMENT ;;
  *) saf_require_env SAF_SERVICE_CONNECTION SAF_ADO_ENVIRONMENT ;;
esac
saf_check_names
[[ "$SAF_RUN_ID" =~ ^[0-9]+$ ]] || saf_die "the run ID is not a number"
promote_from="${SAF_PROMOTE_FROM:-}"
if [ -n "$promote_from" ]; then
  [[ "$promote_from" =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_PROMOTE_FROM has an invalid shape"
  [ "$promote_from" != "$SAF_ENV_NAME" ] || saf_die "an environment cannot promote from itself"
fi
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

work="$SAF_WORK/release-record"
rm -rf "$work"
mkdir -p "$work"
manifest="$SAF_WS/release-manifest/release-manifest.json"
source_dir="$SAF_WS/release-result-$promote_from"

# shellcheck source=release-lib.sh
source "$SAF_DELIVERY/scripts/release-lib.sh"
# The write is the deploy job's, in {env}; the read also the preview job's, in {env}-preview (it reads, never writes).
if [ "$command_name" = read ]; then saf_github_job=either; fi

auth="$work/oras-auth.json"
printf '{}\n' > "$auth"
chmod 600 "$auth"
trap 'rm -f "$auth"' EXIT

# oras_login <login server> <token>: the token is masked before anything else uses it.
oras_login() {
  [ -n "$2" ] || saf_die "az acr login returned no token for $1"
  saf_ci_mask "$2"
  oras login --registry-config "$auth" --username 00000000-0000-0000-0000-000000000000 --password-stdin "$1" <<<"$2" >/dev/null
}

# resolve_digest <reference>: prints the digest, or nothing when the reference does not exist.
resolve_digest() {
  local found
  if found="$(oras resolve --registry-config "$auth" "$1" 2> "$work/resolve.err")"; then
    [[ "$found" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the registry resolved a reference to no valid digest"
    printf '%s' "$found"
  elif ! grep -qi 'not found' "$work/resolve.err"; then
    saf_neutralise < "$work/resolve.err" | tail -n 10
    saf_die "could not resolve a release record's reference"
  fi
}

# The environment (instance.yaml), names #1 (the app's resource group, its image repository and the record repository)
# and the ARM release record (the generation).
target_names() {
  command -v oras >/dev/null || saf_die "oras is not installed"
  saf_bicep_pin_check
  saf_environment
  saf_release_record
  record_repository="$(saf_name_of "$work/names.json" registryReleaseRepository)"
  [ "$record_repository" = "saf-release/$SAF_SLUG" ] || saf_die "naming gives no release-record repository for $SAF_SLUG"
}

# oras signed in to the environment's registry (saf_registry: names #2 and its login server from ARM).
target_login() {
  oras_login "$login_server" "$(az acr login --name "$registry" --expose-token --query accessToken --output tsv --only-show-errors)"
}

# ---------------------------------------------------------------------------------------------
# write: push or import the record of the run this deploy released
# ---------------------------------------------------------------------------------------------
record_write() {
  local result="$SAF_OUT/release-result/release-result.json" plan="$work/plan.json" files="$work/files" action tag digest image
  [ -f "$manifest" ] || saf_die "artifact release-manifest is missing"
  [ -f "$result" ] || saf_die "deploy.sh wrote no release-result.json"
  target_names
  saf_registry
  # A promotion environment imports from the source's registry by naming, never from what release-result-<S> says.
  local -a by_naming=()
  if [ -n "$promote_from" ]; then
    source_names
    by_naming=(--source-registry-id "$source_registry_id")
  fi
  saf_cli pipeline release-record --result "$result" --manifest "$manifest" --repository "$record_repository" \
    --scan "$SAF_WS/scan/trivy.json" --source "$SAF_WS/release-manifest/source.json" \
    --source-result "$source_dir/release-result.json" --source-record "$source_dir/record.json" "${by_naming[@]}" \
    --out "$files" --annotation-file "$work/annotations.json" --output "$plan"
  action="$(jq -r '.action' "$plan")"
  tag="$(jq -r '.tag' "$plan")"
  image="$(jq -r '.imageDigest' "$plan")"
  [[ "$tag" =~ ^run-[1-9][0-9]{0,18}$ ]] || saf_die "the record plan names no valid tag"
  [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the record plan names no valid image digest"
  case "$action" in
    none)
      return 0
      ;;
    push | import) target_login ;;
    *) saf_die "the record plan has no valid action" ;;
  esac
  case "$action" in
    push)
      local -a layers
      mapfile -t layers < <(jq -r '.files[]' "$plan")
      [ "${#layers[@]}" -eq 3 ] || saf_die "the record plan names no record files"
      saf_info "Pushing the release record $record_repository:$tag to $login_server"
      (cd "$files" && oras push --registry-config "$auth" "$login_server/$record_repository:$tag" \
        --artifact-type "$(jq -r '.artifactType' "$plan")" --annotation-file "$work/annotations.json" "${layers[@]}") 2>&1 \
        | saf_neutralise
      digest="$(resolve_digest "$login_server/$record_repository:$tag")"
      [ -n "$digest" ] || saf_die "the registry does not resolve the pushed release record"
      ;;
    import)
      local source_registry_id
      digest="$(jq -r '.recordDigest' "$plan")"
      source_registry_id="$(jq -r '.sourceRegistryId' "$plan")"
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the record plan names no valid record digest"
      [[ "$source_registry_id" =~ ^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\.ContainerRegistry/registries/[^/]+$ ]] \
        || saf_die "the record plan names no valid source registry"
      saf_info "Importing the release record $record_repository:$tag from $promote_from"
      # By digest from the source registry's resource ID, as deploy.sh imports the image (ADR-0021 row 6).
      if ! az acr import \
          --name "$registry" \
          --resource-group "$rg" \
          --source "$record_repository@$digest" \
          --registry "$source_registry_id" \
          --image "$record_repository:$tag" \
          --force \
          --only-show-errors > "$work/import.log" 2>&1; then
        saf_neutralise < "$work/import.log" | tail -n 20
        saf_die "az acr import of the release record from $promote_from failed"
      fi
      [ "$(resolve_digest "$login_server/$record_repository:$tag")" = "$digest" ] \
        || saf_die "the imported release record does not resolve to the source's digest"
      ;;
  esac
  jq -n --arg r "$record_repository" --arg t "$tag" --argjson n "${tag#run-}" --arg d "$digest" --arg i "$image" \
    '{schemaVersion: 1, repository: $r, tag: $t, runId: $n, digest: $d, imageDigest: $i}' \
    > "$SAF_OUT/release-result/record.json"
  saf_info "Release record $record_repository:$tag ($digest) kept in $SAF_ENV_NAME."
}

# ---------------------------------------------------------------------------------------------
# read: run N's record from the target's registry, or from its source environment's
# ---------------------------------------------------------------------------------------------

# source_names: S's names by naming.bicep (S's naming input from instance.yaml, the generation of the target's record:
# the landing zone grants the delivery identity Data Importer and Data Reader on exactly that registry). Sets
# source_subscription, source_rg, source_registry_name and source_registry_id. Needs saf_registry (the generation).
source_names() {
  # release-lib.sh's saf_environment_input and saf_names, for S: the environment's name, the scratch folder and the
  # values saf_environment_input sets are local to this function (bash scopes them dynamically), so both functions read
  # and set S's, and the target's are back on return.
  local SAF_ENV_NAME="$promote_from" work="$work/source" subscription region prefix env_promote_from env_naming
  mkdir -p "$work"
  saf_environment_input
  saf_names "$generation" "$work/names.json"
  source_subscription="$subscription"
  source_rg="$(saf_name_of "$work/names.json" appResourceGroup)"
  source_registry_name="$(saf_name_of "$work/names.json" containerRegistry)"
  [ "$(saf_name_of "$work/names.json" registryRepository)" = "$repository" ] || saf_die "the source environment names another image repository"
  source_registry_id="/subscriptions/$source_subscription/resourceGroups/$source_rg/providers/Microsoft.ContainerRegistry/registries/$source_registry_name"
}

# source_registry: S's names, its login server from ARM (a registry with a domain name label has no other), and oras
# signed in to it.
source_registry() {
  local login="$work/source-login.json" token
  source_names
  if ! az acr login --name "$source_registry_name" --resource-group "$source_rg" --subscription "$source_subscription" \
      --expose-token --output json --only-show-errors > "$login" 2> "$work/source-login.err"; then
    rm -f "$login"
    saf_neutralise < "$work/source-login.err" | tail -n 10
    saf_die "could not sign in to the registry of $promote_from to read the release record of run $SAF_SOURCE_RUN_ID"
  fi
  source_login_server="$(jq -r '.loginServer // ""' "$login")"
  token="$(jq -r '.accessToken // ""' "$login")"
  rm -f "$login"
  # The registry's own host: {name}.azurecr.io or, with a domain name label, {name}-{hash}.azurecr.io (REC-1).
  if [[ ! "$source_login_server" =~ ^[a-z0-9.-]+$ ]] \
      || { [[ "$source_login_server" != "${source_registry_name,,}."* ]] && [[ "$source_login_server" != "${source_registry_name,,}-"* ]]; }; then
    saf_die "the login server az acr login gave for $source_registry_name is not that registry's"
  fi
  oras_login "$source_login_server" "$token"
}

record_read() {
  local tag found="" server digest pulled="$work/pulled" check_args kind
  saf_require_env SAF_SOURCE_RUN_ID SAF_TARGET_KIND SAF_DEFAULT_BRANCH
  [[ "$SAF_SOURCE_RUN_ID" =~ ^[1-9][0-9]{0,18}$ ]] || saf_die "sourceRunId must be a positive run id"
  case "$SAF_TARGET_KIND" in prod | nonprod) ;; *) saf_die "the target kind must be prod or nonprod" ;; esac
  [[ "$SAF_DEFAULT_BRANCH" == refs/heads/* ]] || saf_die "SAF_DEFAULT_BRANCH must start with refs/heads/"
  tag="run-$SAF_SOURCE_RUN_ID"
  target_names
  # The job's kind must be instance.yaml's (schema-validated: prod or nonprod): prod's branch rule hangs on it.
  kind="$(jq -r '.kind' "$work/env.json")"
  [ "$kind" = "$SAF_TARGET_KIND" ] \
    || saf_die "SAF_TARGET_KIND is $SAF_TARGET_KIND, but instance.yaml makes $SAF_ENV_NAME a $kind environment"
  saf_registry
  target_login
  server="$login_server"
  digest="$(resolve_digest "$server/$record_repository:$tag")"
  if [ -n "$digest" ]; then
    found=target
  elif [ -n "$promote_from" ]; then
    source_registry
    server="$source_login_server"
    digest="$(resolve_digest "$server/$record_repository:$tag")"
    [ -z "$digest" ] || found=source
  fi
  if [ -z "$found" ]; then
    if [ -n "$promote_from" ]; then
      saf_die "no release record of run $SAF_SOURCE_RUN_ID in $SAF_ENV_NAME or in $promote_from: run $SAF_SOURCE_RUN_ID did not release $SAF_ENV_NAME or $promote_from, or its record was purged with its image"
    fi
    saf_die "no release record of run $SAF_SOURCE_RUN_ID in $SAF_ENV_NAME: run $SAF_SOURCE_RUN_ID did not release $SAF_ENV_NAME, or its record was purged with its image"
  fi
  check_args=(--record-digest "$digest" --run-id "$SAF_SOURCE_RUN_ID" --slug "$SAF_SLUG" --target "$SAF_ENV_NAME"
    --target-kind "$SAF_TARGET_KIND" --promote-from "$promote_from" --default-branch "$SAF_DEFAULT_BRANCH"
    --found "$found" --repository "$record_repository" --record-manifest "$work/record-manifest.json")
  # By digest only (T13): the manifest first, checked before the pull, then the files it names.
  oras manifest fetch --registry-config "$auth" --output "$work/record-manifest.json" "$server/$record_repository@$digest" 2>&1 | saf_neutralise
  saf_cli pipeline release-record-check "${check_args[@]}"
  oras pull --registry-config "$auth" --output "$pulled" "$server/$record_repository@$digest" 2>&1 | saf_neutralise
  if [ "$found" = source ]; then
    rm -rf "$source_dir"
    check_args+=(--source-registry-id "$source_registry_id" --source-login-server "$source_login_server"
      --image-repository "$repository" --source-dir "$source_dir")
  fi
  saf_cli pipeline release-record-check "${check_args[@]}" --files "$pulled" --output "$work/source.json"

  rm -rf "$SAF_WS/release-manifest" "$SAF_WS/scan"
  mkdir -p "$SAF_WS/release-manifest" "$SAF_WS/scan"
  cp "$pulled/release-manifest.json" "$SAF_WS/release-manifest/release-manifest.json"
  cp "$work/source.json" "$SAF_WS/release-manifest/source.json"
  cp "$pulled/trivy.json" "$SAF_WS/scan/trivy.json"
}

if [ "$command_name" = write ]; then
  record_write
else
  record_read
fi
