#!/usr/bin/env bash
# website-deploy.sh — deployment job `release` of a public website's stage deploy_<env>
# (templates/stages/website-deploy.yml and website-promote.yml; ADR-0080 section 8), run by AzureCLI@2
# with the website's service connection sc-{slug}-{env}: its delivery identity, whose one role is
# Storage Blob Data Contributor on the website's storage account. No ARM deployment, no account key,
# no SAS: every storage call is the data plane with --auth-mode login.
#
#   deliver   this run's content (`site` + release-manifest with site-files.json);
#   redeploy  the content of an EARLIER run (sourceRunId), which stage `source` verified and
#             republished into this run. No newer-run guard: going back is the point.
# In a promotion environment (SAF_PROMOTE_FROM = S) a deliver run publishes only what deploy_S
# released (release-result-S result succeeded, same content hash), as for an app's image.
#
#   a. Before any Azure call: the release manifest is a website's; site.tar is extracted with
#      saf_extract_site and `platform pipeline website-verify` checks every file against
#      site-files.json and the list against the manifest's content hash, and that the content holds
#      today's index and 404 documents of apps/{slug}/app.yaml (`website-app`).
#   b. az must be logged in to the environment's subscription (instance.yaml); names.bicep with
#      app.yaml's generation names the storage account (websiteStorageAccount) and the release marker's
#      container (websiteReleaseContainer); the service connection and environment names must be
#      naming.bicep's.
#   c. Newer-run guard (deliver only): when saf-release/release.json names a newer run, nothing changes
#      (warning, result `skipped-newer-deployed`, exit 0).
#   d. $web must exist (provisioning turns static website on; ADR-0080 section 5).
#   e. `platform pipeline website-upload-plan`: one `az storage blob upload-batch` per Content-Type and
#      Cache-Control, every batch but HTML first and HTML last; then the blobs the new content no longer
#      has are deleted from $web, one by one, by name; then the release marker.
#   f. Smoke test: the index document read back from $web has the expected SHA-256, Content-Type and
#      Cache-Control. The web endpoint and Front Door are not probed here: the delivery identity can't
#      read the account's endpoints (no read role on the account), and Front Door caches HTML for five
#      minutes (TODO(verify) WEB-4, WEB-5).
#   g. release-result.json + summary.md (artifact release-result-<env>): the app's fields, `digest` =
#      the content hash, `kind` website, `storageAccount`.
#
# Env (template constants): SAF_SLUG, SAF_ENV_NAME, SAF_SERVICE_CONNECTION, SAF_ADO_ENVIRONMENT,
# SAF_PROMOTE_FROM (promotion environments), SAF_ACTION (deliver | redeploy). Predefined: BUILD_BUILDID,
# PIPELINE_WORKSPACE, AGENT_TOOLSDIRECTORY. The step runs with `target.commands: restricted`: only
# `task.logissue` is used. Nothing read from the website (file names, az error text) is printed unless
# neutralised. TODO(verify) WEB-3: every storage call below as the delivery identity.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

saf_require_env SAF_SLUG SAF_ENV_NAME SAF_SERVICE_CONNECTION SAF_ADO_ENVIRONMENT BUILD_BUILDID
saf_check_names
[[ "$BUILD_BUILDID" =~ ^[0-9]+$ ]] || saf_die "BUILD_BUILDID is not a number"
promote_from="${SAF_PROMOTE_FROM:-}"
if [ -n "$promote_from" ]; then
  [[ "$promote_from" =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_PROMOTE_FROM has an invalid shape"
  [ "$promote_from" != "$SAF_ENV_NAME" ] || saf_die "an environment cannot promote from itself"
  mode=promote
else
  mode=upload
fi
action="${SAF_ACTION:-deliver}"
case "$action" in deliver|redeploy) ;; *) saf_die "SAF_ACTION must be deliver or redeploy" ;; esac

work="$SAF_WORK/website-deploy"
out="$SAF_OUT/release-result"
rm -rf "$work"
mkdir -p "$work" "$out"
manifest="$SAF_WS/release-manifest/release-manifest.json"
files="$SAF_WS/release-manifest/site-files.json"
source_json="$SAF_WS/release-manifest/source.json"
source_result="$SAF_WS/release-result-$promote_from/release-result.json"
site_tar="$SAF_WS/site/site.tar"
# The static website's container is literally named $web (ADR-0080).
# shellcheck disable=SC2016
web='$web'
app_yaml="$SAF_CONFIG/apps/$SAF_SLUG/app.yaml"
[ -f "$manifest" ] || saf_die "artifact release-manifest is missing"
[ -f "$files" ] || saf_die "site-files.json is missing next to the release manifest"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

# shellcheck source=release-lib.sh
source "$SAF_DELIVERY/scripts/release-lib.sh"

account=""
content_hash=""
commit=""
content_run_id=""
count=""

write_result() { # write_result <result>
  jq -n \
    --arg slug "$SAF_SLUG" --arg env "$SAF_ENV_NAME" --arg runId "$BUILD_BUILDID" \
    --arg commit "$commit" --arg digest "$content_hash" --arg account "$account" --arg files "$count" \
    --arg mode "$mode" --arg promotedFrom "$promote_from" --arg result "$1" \
    --arg action "$action" --arg contentRunId "$content_run_id" \
    --arg deployedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    'def n: if . == "" then null else . end;
     {schemaVersion: 1, kind: "website", slug: $slug, environment: $env, runId: $runId, commit: $commit,
      digest: $digest, image: null, tag: null, revision: null, fqdn: null, authentication: "anonymous",
      registryId: null, loginServer: null, repository: null, storageAccount: ($account | n),
      files: (if $files == "" then null else ($files | tonumber) end), mode: $mode,
      promotedFrom: ($promotedFrom | n), action: $action, imageRunId: ($contentRunId | n),
      deployedAt: $deployedAt, result: $result}' \
    > "$out/release-result.json"
  cp "$manifest" "$out/release-manifest.json"
}

write_summary() { # write_summary <headline>
  # shellcheck disable=SC2016 # backticks are Markdown code spans, not command substitution
  {
    printf '## %s: %s (website)\n\n%s\n\n' "$SAF_ENV_NAME" "$SAF_SLUG" "$1"
    printf '| | |\n|---|---|\n'
    printf '| Run | %s |\n' "$BUILD_BUILDID"
    if [ "$action" = redeploy ]; then printf '| Content from run | %s (%s) |\n' "$content_run_id" "$source_path"; fi
    printf '| Commit | `%s` |\n' "$commit"
    printf '| Content hash | `%s` |\n' "$content_hash"
    if [ -n "$count" ]; then printf '| Files | %s |\n' "$count"; fi
    if [ -n "$promote_from" ]; then printf '| Promoted from | %s |\n' "$promote_from"; fi
    if [ -n "$account" ]; then printf '| Storage account | `%s` |\n' "$account"; fi
  } > "$out/summary.md"
}

# ---------------------------------------------------------------------------------------------
# a. The content, before any Azure call
# ---------------------------------------------------------------------------------------------
[ "$(jq -r '.schemaVersion' "$manifest")" = 1 ] || saf_die "unsupported release manifest version"
[ "$(jq -r '.kind // ""' "$manifest")" = website ] || saf_die "the release manifest is not a website's"
[ "$(jq -r '.slug' "$manifest")" = "$SAF_SLUG" ] || saf_die "the release manifest is for a different app"
content_hash="$(jq -er '.contentHash' "$manifest")"
commit="$(jq -er '.commit' "$manifest")"
content_run_id="$(jq -r '.runId' "$manifest")"
[[ "$content_hash" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the release manifest has no valid content hash"
[ "$(jq -r '.digest' "$manifest")" = "$content_hash" ] || saf_die "the release manifest's digest is not its content hash"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || saf_die "the release manifest has no valid commit"
[[ "$content_run_id" =~ ^[0-9]+$ ]] || saf_die "the release manifest has no valid runId"
source_path=""

if [ "$action" = redeploy ]; then
  [ -f "$source_json" ] || saf_die "source.json is missing next to the release manifest"
  [ "$(jq -r '.runId | tostring' "$source_json")" = "$content_run_id" ] \
    || saf_die "source.json names a different run than the release manifest"
  [ "$(jq -r '.commit' "$source_json")" = "$commit" ] \
    || saf_die "source.json names a different commit than the release manifest"
  source_path="$(jq -r '.path' "$source_json")"
  case "$source_path" in rollback|promotion) ;; *) saf_die "source.json has no valid path" ;; esac
  saf_info "Redeploy of the website content of run $content_run_id ($commit) to $SAF_ENV_NAME ($source_path)"
elif [ "$mode" = promote ]; then
  # Promotion: only what deploy_<source> released in this run.
  [ -f "$source_result" ] || saf_die "artifact release-result-$promote_from is missing"
  source_state="$(jq -r '.result // ""' "$source_result" | tr -cd 'a-z-')"
  if [ "$source_state" != succeeded ]; then
    printf '##vso[task.logissue type=warning]%s\n' "deploy_$promote_from did not publish this run's website (result: ${source_state:-unknown}); nothing to promote to $SAF_ENV_NAME"
    write_result "skipped-source-not-deployed"
    write_summary "Nothing promoted: $promote_from did not release this run (${source_state:-unknown})."
    exit 0
  fi
  [ "$(jq -r '.digest' "$source_result")" = "$content_hash" ] \
    || saf_die "release-result-$promote_from names a different content hash than the release manifest"
fi

saf_cli pipeline website-app --app-yaml "$app_yaml" --slug "$SAF_SLUG" --output "$work/website-app.json"
saf_extract_site "$site_tar" "$work/content"
saf_cli pipeline website-verify --content "$work/content" --files "$files" --manifest "$manifest" --app "$work/website-app.json"
count="$(jq -er '.count' "$files")"

# ---------------------------------------------------------------------------------------------
# b. Environment and names
# ---------------------------------------------------------------------------------------------
saf_bicep_pin_check
saf_environment
generation="$(jq -er '.generation' "$work/website-app.json")"
[[ "$generation" =~ ^[0-9]+$ ]] || saf_die "app.yaml has no valid generation"
saf_names "$generation" "$work/names.json"
account="$(saf_name_of "$work/names.json" websiteStorageAccount)"
marker_container="$(saf_name_of "$work/names.json" websiteReleaseContainer)"
[[ "$account" =~ ^[a-z0-9]{3,24}$ ]] || saf_die "names.bicep names no valid website storage account"
[ "$marker_container" = saf-release ] || saf_die "names.bicep names another release marker container"
[ "$(saf_name_of "$work/names.json" adoServiceConnection)" = "$SAF_SERVICE_CONNECTION" ] \
  || saf_die "service connection name differs from naming.bicep adoServiceConnection"
[ "$(saf_name_of "$work/names.json" adoEnvironment)" = "$SAF_ADO_ENVIRONMENT" ] \
  || saf_die "environment name differs from naming.bicep adoEnvironment"
saf_info "Website storage account: $account"

# ---------------------------------------------------------------------------------------------
# c. Newer-run guard (deliver only)
# ---------------------------------------------------------------------------------------------
deployed_run=""
if az storage blob download --account-name "$account" --auth-mode login --container-name "$marker_container" \
    --name release.json --file "$work/marker.json" --only-show-errors --output none 2> "$work/marker.err"; then
  deployed_run="$(jq -r '.runId // "" | tostring' "$work/marker.json" 2>/dev/null | tr -cd '0-9')"
elif ! grep -Eq 'BlobNotFound|ContainerNotFound|does not exist' "$work/marker.err"; then
  saf_neutralise < "$work/marker.err" | tail -n 10
  saf_die "could not read the website's release marker"
fi
if [ "$action" = deliver ] && [ -n "$deployed_run" ] && (( 10#$deployed_run > 10#$BUILD_BUILDID )); then
  printf '##vso[task.logissue type=warning]%s\n' "run $deployed_run (newer) is already deployed to $SAF_ENV_NAME; nothing to do"
  write_result "skipped-newer-deployed"
  write_summary "Nothing deployed: run $deployed_run, newer than this run, is already deployed to $SAF_ENV_NAME."
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# d. $web, e. upload, delete, marker
# ---------------------------------------------------------------------------------------------
web_exists="$(az storage container exists --account-name "$account" --auth-mode login --name "$web" \
  --query exists --output tsv --only-show-errors)"
[ "$web_exists" = true ] || saf_die "the storage account has no \$web container: static website is not on yet (the provisioning run of this environment turns it on)"
az storage blob list --account-name "$account" --auth-mode login --container-name "$web" --num-results '*' \
  --query '[].name' --output json --only-show-errors > "$work/existing.json"
saf_cli pipeline website-upload-plan --content "$work/content" --files "$files" --existing "$work/existing.json" \
  --stage "$work/batches" --output "$work/plan.json"

while IFS=$'\t' read -r dir content_type cache_control; do
  saf_info "Uploading $(find "$dir" -type f | wc -l) file(s) as $content_type ($cache_control)"
  if ! az storage blob upload-batch --account-name "$account" --auth-mode login --destination "$web" \
      --source "$dir" --content-type "$content_type" --content-cache-control "$cache_control" \
      --overwrite true --only-show-errors --output none 2> "$work/upload.err"; then
    saf_neutralise < "$work/upload.err" | tail -n 20
    saf_die "uploading the website to \$web failed"
  fi
done < <(jq -r '.batches[] | [.dir, .contentType, .cacheControl] | @tsv' "$work/plan.json")

while IFS= read -r name; do
  [ -n "$name" ] || continue
  if ! az storage blob delete --account-name "$account" --auth-mode login --container-name "$web" \
      --name "$name" --only-show-errors --output none 2> "$work/delete.err"; then
    grep -q 'BlobNotFound' "$work/delete.err" && continue
    saf_neutralise < "$work/delete.err" | tail -n 10
    saf_die "deleting a file the new version no longer has from \$web failed"
  fi
done < <(jq -r '.delete[]' "$work/plan.json")
if [ "$(jq -r '.ignored' "$work/plan.json")" != 0 ]; then
  saf_warn "\$web holds files with names the delivery never writes; they are left alone (check the storage account)"
fi

jq -n --arg runId "$content_run_id" --arg deployRunId "$BUILD_BUILDID" --arg commit "$commit" \
  --arg contentHash "$content_hash" --arg action "$action" --arg deployedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{schemaVersion: 1, runId: ($runId | tonumber), deployRunId: ($deployRunId | tonumber), commit: $commit,
    contentHash: $contentHash, action: $action, deployedAt: $deployedAt}' > "$work/release.json"
az storage blob upload --account-name "$account" --auth-mode login --container-name "$marker_container" \
  --name release.json --file "$work/release.json" --content-type application/json --overwrite true \
  --only-show-errors --output none

# ---------------------------------------------------------------------------------------------
# f. Smoke test: the index document as $web serves it
# ---------------------------------------------------------------------------------------------
index="$(jq -er '.indexDocument' "$work/website-app.json")"
want_sha="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .sha256' "$files")"
want_type="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .contentType' "$files")"
want_cache="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .cacheControl' "$files")"
az storage blob download --account-name "$account" --auth-mode login --container-name "$web" \
  --name "$index" --file "$work/smoke-index.html" --only-show-errors --output none
[ "$(sha256sum "$work/smoke-index.html" | cut -d' ' -f1)" = "$want_sha" ] || saf_die "\$web does not serve the index document of this content"
az storage blob show --account-name "$account" --auth-mode login --container-name "$web" --name "$index" \
  --query 'properties.contentSettings.{type: contentType, cache: cacheControl}' --output json --only-show-errors > "$work/smoke.json"
if [ "$(jq -r '.type' "$work/smoke.json")" != "$want_type" ] || [ "$(jq -r '.cache' "$work/smoke.json")" != "$want_cache" ]; then
  saf_die "the index document in \$web has another Content-Type or Cache-Control than site-files.json"
fi

write_result "succeeded"
if [ "$action" = redeploy ]; then
  write_summary "Redeploy of the website content of run $content_run_id ($commit) to $SAF_ENV_NAME ($source_path). A new version is visible on the website's address within five minutes."
else
  write_summary "Published. A new version is visible on the website's address within five minutes."
fi
saf_info "Published $content_hash ($count files) to $account in $SAF_ENV_NAME."
