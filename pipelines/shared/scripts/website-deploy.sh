#!/usr/bin/env bash
# website-deploy.sh — the upload of a public website's publish job `release`
# (templates/stages/website-stage.yml; ADR-0080, amended 2026-11-29), run by AzureCLI@2 with the website's
# service connection sc-{slug}-{env}: its delivery identity, whose one role is Storage Blob Data
# Contributor on the website's two storage accounts. No ARM deployment, no account key, no SAS: every
# storage call is the data plane with --auth-mode login.
#
#   SAF_TARGET live   the live account web{...}{h6}, behind Front Door on the company address;
#   SAF_TARGET draft  the draft account draft{...}{h6}, served only on its own static website endpoint.
#   deliver   this run's content (saf-out/site/site.tar + saf-out/release-manifest/site-files.json);
#   redeploy  the content of an EARLIER run (sourceRunId), which source-run.sh (on GitHub website-record.sh read)
#             verified and staged in the same places. Live only.
#
#   a. Before any Azure call: the release manifest is a website's, for this target; site.tar is extracted
#      with saf_extract_site and `platform pipeline website-verify` checks every file against
#      site-files.json and the list against the manifest's content hash, and that the content holds today's
#      index and 404 documents of apps/{slug}/app.yaml (`website-app`).
#   b. az must be logged in to the environment's subscription (instance.yaml); delivery-names.bicep with app.yaml's
#      generation names the target's account (websiteStorageAccount or websiteDraftStorageAccount) and the
#      release marker's container (websiteReleaseContainer); the service connection and environment names
#      must be naming.bicep's.
#   c. Newer-run guard: when the target's saf-release/release.json was written by a newer run than this one (its
#      deployRunId: the run that published, which after going back to run N is not N), nothing changes (warning, result
#      `skipped-newer-deployed`, exit 0). Going back too: it is a run like any other, so an older one (a re-run of an
#      earlier going back, or one GitHub publishes after a newer run's) never overwrites a newer publish (ADR-0080:
#      runs publish in turn). The same run again (a re-run keeps its ID) publishes again. The marker's read is the
#      first storage call: while the delivery identity's data role isn't effective yet (a new website's first publish, right after
#      provisioning) it is tried again for a few minutes (TODO(verify) WEB-16); a storage account that doesn't
#      exist, a role that never becomes effective and a missing $web are the failure `not-ready`
#      (saf_website_failure: the platform's side, never the website's content).
#   d. ONE listing of $web (name, Content-MD5, Content-Type, Cache-Control, size of every blob; a missing $web
#      means static website is not on yet) and `platform pipeline website-upload-plan`: only the files whose
#      MD5, type, cache class or size differ go up, one `az storage blob upload-batch` per Content-Type and
#      Cache-Control, every batch but HTML first and HTML last, so a page never names a file that isn't
#      there yet; then the blobs the new content no longer has are deleted from $web, one by one, by name;
#      then the release marker. TODO(verify) WEB-13: Blob Storage keeps the Content-MD5 it computes for a
#      blob uploaded in one request (az storage blob upload-batch, files up to 64 MiB) and the listing shows
#      it; a blob without one is uploaded again.
#   e. Smoke test: the index document's properties in $web (one call): its Content-MD5, Content-Type and
#      Cache-Control are this content's (without an MD5: it is downloaded and its SHA-256 compared). The web
#      endpoint and Front Door are not probed here: the delivery identity can't read the account's endpoints
#      (no read role on the account). Every file carries Cache-Control: no-cache,
#      which Front Door doesn't cache, so the live website shows them at once (Verify in sandbox: WEB-5).
#   f. release-result.json + summary.md (artifact release-result-<env>, or release-result-draft-<env>): the
#      app's fields, `digest` = the content hash, `kind` website, `target`, `storageAccount`, the files
#      uploaded, unchanged and deleted.
#
# Env (template constants): SAF_SLUG, SAF_ENV_NAME, SAF_TARGET (live | draft), SAF_ACTION (deliver | redeploy), and the
# names of the job's sign-in: on Azure DevOps SAF_SERVICE_CONNECTION and SAF_ADO_ENVIRONMENT, on GitHub
# SAF_GITHUB_ENVIRONMENT (the GitHub environment the publish job of saf-website.yml runs in, {env} or {env}-draft: its
# federated credential is the delivery identity's), each compared with delivery-names.bicep's in b.;
# SAF_STORAGE_RETRY_SECONDS (the wait between the marker's reads while the data role isn't effective; default 30, 10
# tries; tests set 0). From ci.sh: SAF_RUN_ID, the workspace and the tools folder. On Azure DevOps the step runs with
# `target.commands: restricted`: only `task.logissue` is used.
# Nothing read from the website (file names, az error text) is printed unless neutralised.
# TODO(verify) WEB-3: every storage call below as the delivery identity.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

saf_require_env SAF_SLUG SAF_ENV_NAME SAF_TARGET SAF_RUN_ID
case "$SAF_CI_PROVIDER" in
  github) saf_require_env SAF_GITHUB_ENVIRONMENT ;;
  *) saf_require_env SAF_SERVICE_CONNECTION SAF_ADO_ENVIRONMENT ;;
esac
saf_check_names
[[ "$SAF_RUN_ID" =~ ^[0-9]+$ ]] || saf_die "the run ID is not a number"
target="$SAF_TARGET"
case "$target" in
  live) account_output=websiteStorageAccount; account_re='^web[a-z0-9]{3,21}$' ;;
  draft) account_output=websiteDraftStorageAccount; account_re='^draft[a-z0-9]{3,19}$' ;;
  *) saf_die "SAF_TARGET must be live or draft" ;;
esac
action="${SAF_ACTION:-deliver}"
case "$action" in deliver|redeploy) ;; *) saf_die "SAF_ACTION must be deliver or redeploy" ;; esac
[ "$action" = deliver ] || [ "$target" = live ] || saf_die "only the live website is redeployed"

work="$SAF_WORK/website-deploy"
out="$SAF_OUT/release-result"
rm -rf "$work"
mkdir -p "$work" "$out"
manifest="$SAF_OUT/release-manifest/release-manifest.json"
files="$SAF_OUT/release-manifest/site-files.json"
source_json="$SAF_OUT/release-manifest/source.json"
site_tar="$SAF_OUT/site/site.tar"
# The static website's container is literally named $web (ADR-0080).
# shellcheck disable=SC2016
web='$web'
app_yaml="$SAF_CONFIG/apps/$SAF_SLUG/app.yaml"
[ -f "$manifest" ] || saf_die "the release manifest is missing"
[ -f "$files" ] || saf_die "site-files.json is missing next to the release manifest"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

# shellcheck source=release-lib.sh
source "$SAF_DELIVERY/scripts/release-lib.sh"

account=""
content_hash=""
commit=""
content_run_id=""
count=""
uploaded=""
unchanged=""
deleted=""
source_path=""

write_result() { # write_result <result>
  jq -n \
    --arg slug "$SAF_SLUG" --arg env "$SAF_ENV_NAME" --arg runId "$SAF_RUN_ID" \
    --arg commit "$commit" --arg digest "$content_hash" --arg account "$account" --arg files "$count" \
    --arg target "$target" --arg result "$1" --arg action "$action" --arg contentRunId "$content_run_id" \
    --arg uploaded "$uploaded" --arg unchanged "$unchanged" --arg deleted "$deleted" \
    --arg deployedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    'def n: if . == "" then null else . end;
     def num: if . == "" then null else tonumber end;
     {schemaVersion: 1, kind: "website", target: $target, slug: $slug, environment: $env, runId: $runId,
      commit: $commit, digest: $digest, image: null, tag: null, revision: null, fqdn: null,
      authentication: "anonymous", registryId: null, loginServer: null, repository: null,
      storageAccount: ($account | n), files: ($files | num), uploaded: ($uploaded | num),
      unchanged: ($unchanged | num), deleted: ($deleted | num), mode: "upload", promotedFrom: null,
      action: $action, imageRunId: ($contentRunId | n), deployedAt: $deployedAt, result: $result}' \
    > "$out/release-result.json"
  cp "$manifest" "$out/release-manifest.json"
}

write_summary() { # write_summary <headline>
  # shellcheck disable=SC2016 # backticks are Markdown code spans, not command substitution
  {
    printf '## %s: %s (website, %s)\n\n%s\n\n' "$SAF_ENV_NAME" "$SAF_SLUG" "$target" "$1"
    printf '| | |\n|---|---|\n'
    printf '| Run | %s |\n' "$SAF_RUN_ID"
    if [ "$action" = redeploy ]; then printf '| Content from run | %s (%s) |\n' "$content_run_id" "$source_path"; fi
    printf '| Commit | `%s` |\n' "$commit"
    printf '| Content hash | `%s` |\n' "$content_hash"
    if [ -n "$count" ]; then printf '| Files | %s |\n' "$count"; fi
    if [ -n "$uploaded" ]; then printf '| Uploaded, unchanged, deleted | %s, %s, %s |\n' "$uploaded" "$unchanged" "$deleted"; fi
    if [ -n "$account" ]; then printf '| Storage account | `%s` |\n' "$account"; fi
  } > "$out/summary.md"
}

# ---------------------------------------------------------------------------------------------
# a. The content, before any Azure call
# ---------------------------------------------------------------------------------------------
[ "$(jq -r '.schemaVersion' "$manifest")" = 1 ] || saf_die "unsupported release manifest version"
[ "$(jq -r '.kind // ""' "$manifest")" = website ] || saf_die "the release manifest is not a website's"
[ "$(jq -r '.slug' "$manifest")" = "$SAF_SLUG" ] || saf_die "the release manifest is for a different app"
[ "$(jq -r '.target // ""' "$manifest")" = "$target" ] || saf_die "the release manifest was made for another target (live or draft)"
content_hash="$(jq -er '.contentHash' "$manifest")"
commit="$(jq -er '.commit' "$manifest")"
content_run_id="$(jq -r '.runId' "$manifest")"
[[ "$content_hash" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the release manifest has no valid content hash"
[ "$(jq -r '.digest' "$manifest")" = "$content_hash" ] || saf_die "the release manifest's digest is not its content hash"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || saf_die "the release manifest has no valid commit"
[[ "$content_run_id" =~ ^[0-9]+$ ]] || saf_die "the release manifest has no valid runId"

if [ "$action" = redeploy ]; then
  [ -f "$source_json" ] || saf_die "source.json is missing next to the release manifest"
  [ "$(jq -r '.runId | tostring' "$source_json")" = "$content_run_id" ] \
    || saf_die "source.json names a different run than the release manifest"
  [ "$(jq -r '.commit' "$source_json")" = "$commit" ] \
    || saf_die "source.json names a different commit than the release manifest"
  source_path="$(jq -r '.path' "$source_json")"
  [ "$source_path" = rollback ] || saf_die "source.json has no valid path"
  saf_info "Redeploy of the website content of run $content_run_id ($commit) to $SAF_ENV_NAME"
else
  [ "$content_run_id" = "$SAF_RUN_ID" ] || saf_die "the release manifest of a publish names another run"
fi

saf_cli pipeline website-app --app-yaml "$app_yaml" --slug "$SAF_SLUG" --output "$work/website-app.json"
saf_extract_site "$site_tar" "$work/content"
saf_cli pipeline website-verify --content "$work/content" --files "$files" --manifest "$manifest" --app "$work/website-app.json"
count="$(jq -er '.count' "$files")"

# ---------------------------------------------------------------------------------------------
# b. Environment and names
# ---------------------------------------------------------------------------------------------
saf_bicep_pin_check
# shellcheck disable=SC2034 # read by saf_environment (release-lib.sh)
saf_kind=website
saf_environment
generation="$(jq -er '.generation' "$work/website-app.json")"
[[ "$generation" =~ ^[0-9]+$ ]] || saf_die "app.yaml has no valid generation"
saf_names "$generation" "$work/names.json"
account="$(saf_name_of "$work/names.json" "$account_output")"
marker_container="$(saf_name_of "$work/names.json" websiteReleaseContainer)"
[[ "$account" =~ $account_re ]] || saf_die "delivery-names.bicep names no valid storage account for the website's $target"
[ "$marker_container" = saf-release ] || saf_die "delivery-names.bicep names another release marker container"
# The names the job signed in with are naming.bicep's: Azure DevOps' service connection and environment, or the GitHub
# environment of the target (a draft's is {env}-draft, ADR-0090 section 9), so the draft's credential never publishes live.
case "$SAF_CI_PROVIDER" in
  github)
    github_output=githubEnvironment
    [ "$target" = live ] || github_output=githubDraftEnvironment
    [ "$(saf_name_of "$work/names.json" "$github_output")" = "$SAF_GITHUB_ENVIRONMENT" ] \
      || saf_die "the GitHub environment of this job differs from naming.bicep $github_output for the website's $target"
    ;;
  *)
    [ "$(saf_name_of "$work/names.json" adoServiceConnection)" = "$SAF_SERVICE_CONNECTION" ] \
      || saf_die "service connection name differs from naming.bicep adoServiceConnection"
    [ "$(saf_name_of "$work/names.json" adoEnvironment)" = "$SAF_ADO_ENVIRONMENT" ] \
      || saf_die "environment name differs from naming.bicep adoEnvironment"
    ;;
esac
saf_info "Website storage account ($target): $account"

# ---------------------------------------------------------------------------------------------
# c. Newer-run guard: the run that wrote the marker (deliver and redeploy)
# ---------------------------------------------------------------------------------------------
deployed_run=""
retry_wait="${SAF_STORAGE_RETRY_SECONDS:-30}"
[[ "$retry_wait" =~ ^[0-9]{1,3}$ ]] || saf_die "SAF_STORAGE_RETRY_SECONDS must be a number of seconds"
for try in 1 2 3 4 5 6 7 8 9 10; do
  if az storage blob download --account-name "$account" --auth-mode login --container-name "$marker_container" \
      --name release.json --file "$work/marker.json" --only-show-errors --output none 2> "$work/marker.err"; then
    deployed_run="$(jq -r '.deployRunId // .runId // "" | tostring' "$work/marker.json" 2>/dev/null | tr -cd '0-9')"
    break
  fi
  if grep -Eq 'BlobNotFound|ContainerNotFound' "$work/marker.err"; then
    break
  fi
  if grep -Eq 'StorageAccountNotFound|ResourceNotFound|Name or service not known|Failed to resolve|getaddrinfo' "$work/marker.err"; then
    saf_neutralise < "$work/marker.err" | tail -n 10
    saf_website_failure not-ready
    saf_die "the website's storage account doesn't exist yet: the provisioning run of this environment creates it"
  fi
  if grep -Eq 'AuthorizationPermissionMismatch|AuthorizationFailure|This request is not authorized' "$work/marker.err" && [ "$try" -lt 10 ]; then
    saf_info "The website's storage doesn't accept this publish yet (its rights take a few minutes after provisioning); trying again ($try of 10)."
    sleep "$retry_wait"
    continue
  fi
  saf_neutralise < "$work/marker.err" | tail -n 10
  if grep -Eq 'AuthorizationPermissionMismatch|AuthorizationFailure|This request is not authorized' "$work/marker.err"; then
    saf_website_failure not-ready
    saf_die "the website's storage refuses this publish: the delivery identity's role on it is missing or not effective (provisioning gives it)"
  fi
  saf_die "could not read the website's release marker"
done
if [ -n "$deployed_run" ] && (( 10#$deployed_run > 10#$SAF_RUN_ID )); then
  saf_ci_warning "run $deployed_run, newer than this run, already published the website's $target in $SAF_ENV_NAME; nothing to do"
  write_result "skipped-newer-deployed"
  write_summary "Nothing published: run $deployed_run, newer than this run, already published the website."
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# d. One listing of $web, the plan, upload what changed, delete what is gone, the marker
# ---------------------------------------------------------------------------------------------
if ! az storage blob list --account-name "$account" --auth-mode login --container-name "$web" --num-results '*' \
    --query '[].{name: name, md5: properties.contentSettings.contentMd5, contentType: properties.contentSettings.contentType, cacheControl: properties.contentSettings.cacheControl, size: properties.contentLength}' \
    --output json --only-show-errors > "$work/existing.json" 2> "$work/list.err"; then
  if grep -Eq 'ContainerNotFound' "$work/list.err"; then
    saf_website_failure not-ready
    saf_die "the storage account has no \$web container: static website is not on yet (the provisioning run of this environment turns it on)"
  fi
  saf_neutralise < "$work/list.err" | tail -n 10
  saf_die "could not list the website's files in \$web"
fi
saf_cli pipeline website-upload-plan --content "$work/content" --files "$files" --existing "$work/existing.json" \
  --stage "$work/batches" --output "$work/plan.json"
uploaded="$(jq -er '.uploaded' "$work/plan.json")"
unchanged="$(jq -er '.unchanged' "$work/plan.json")"
deleted="$(jq -er '.delete | length' "$work/plan.json")"
saf_info "Files: $uploaded to upload, $unchanged unchanged, $deleted to delete"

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

jq -n --arg runId "$content_run_id" --arg deployRunId "$SAF_RUN_ID" --arg commit "$commit" \
  --arg contentHash "$content_hash" --arg action "$action" --arg target "$target" --arg deployedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{schemaVersion: 1, runId: ($runId | tonumber), deployRunId: ($deployRunId | tonumber), commit: $commit,
    contentHash: $contentHash, action: $action, target: $target, deployedAt: $deployedAt}' > "$work/release.json"
az storage blob upload --account-name "$account" --auth-mode login --container-name "$marker_container" \
  --name release.json --file "$work/release.json" --content-type application/json --overwrite true \
  --only-show-errors --output none

# ---------------------------------------------------------------------------------------------
# e. Smoke test: the index document as $web holds it
# ---------------------------------------------------------------------------------------------
index="$(jq -er '.indexDocument' "$work/website-app.json")"
want_md5="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .md5' "$work/plan.json")"
want_sha="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .sha256' "$files")"
want_type="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .contentType' "$files")"
want_cache="$(jq -er --arg p "$index" '.files[] | select(.path == $p) | .cacheControl' "$files")"
az storage blob show --account-name "$account" --auth-mode login --container-name "$web" --name "$index" \
  --query 'properties.contentSettings.{type: contentType, cache: cacheControl, md5: contentMd5}' --output json --only-show-errors > "$work/smoke.json"
if [ "$(jq -r '.type' "$work/smoke.json")" != "$want_type" ] || [ "$(jq -r '.cache' "$work/smoke.json")" != "$want_cache" ]; then
  saf_die "the index document in \$web has another Content-Type or Cache-Control than site-files.json"
fi
have_md5="$(jq -r '.md5 // ""' "$work/smoke.json")"
if [ -n "$have_md5" ]; then
  [ "$have_md5" = "$want_md5" ] || saf_die "\$web does not hold the index document of this content (Content-MD5)"
else
  az storage blob download --account-name "$account" --auth-mode login --container-name "$web" \
    --name "$index" --file "$work/smoke-index.html" --only-show-errors --output none
  [ "$(sha256sum "$work/smoke-index.html" | cut -d' ' -f1)" = "$want_sha" ] || saf_die "\$web does not hold the index document of this content"
fi

write_result "succeeded"
if [ "$action" = redeploy ]; then
  write_summary "Redeploy of the website content of run $content_run_id ($commit) to $SAF_ENV_NAME. Pages show the new version at once."
elif [ "$target" = draft ]; then
  write_summary "Draft published on the draft's own address. Publish it by merging the branch draft into the default branch."
else
  write_summary "Published. Pages show the new version at once."
fi
saf_info "Published $content_hash ($count files: $uploaded uploaded, $unchanged unchanged, $deleted deleted) to the $target account $account in $SAF_ENV_NAME."
