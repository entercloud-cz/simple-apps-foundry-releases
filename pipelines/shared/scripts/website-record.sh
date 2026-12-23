#!/usr/bin/env bash
# website-record.sh write|read — a public website's release record on a GitHub instance (ADR-0090 section 10, ADR-0081
# section 4, US16.13): what going back to an earlier publish needs, kept in the private container saf-release of the
# website's live account (delivery-names.bicep websiteStorageAccount and websiteReleaseContainer), under runs/{runId}/:
# release-manifest.json with its site-files.json, release-result.json, site.tar and, written last, record.json (the
# website, the environment, the account, the run, its commit, branch and content hash, every file's SHA-256 and size).
# The unit federation's lifecycle rule deletes saf-release/runs/ 365 days after a blob's last change
# (infra/app/github-federation.bicep). The website's GitHub run and its artifacts expire, so going back reads this record
# instead. Runs in the website's publish job, signed in as the website's delivery identity (its one role: Storage Blob
# Data Contributor on the website's two accounts; no other role is needed). The CLI decides and checks
# (`platform pipeline website-record`, `website-record-check`); this script moves the bytes with `az storage blob`,
# Entra ID only (ADR-0088).
#
#   write  the publish job's step after website-deploy.sh (its smoke test passed), before the deploy event; from
#          website-deploy.sh's release-result.json:
#          - a live publish of this run's content that succeeded uploads its record (the four files as the job
#            published them, record.json last); a re-run of the same run keeps the record an earlier attempt kept;
#          - a going back to run SAF_SOURCE_RUN_ID that succeeded renews that run's record: a metadata write on each of
#            its blobs, record.json last, moves their Last-Modified, from which the lifecycle rule counts, so the record
#            lives 365 days from its last going back, as a redeploy on Azure DevOps renews run N's lease. Only that
#            run's folder, only the files its record.json names, after the CLI checked them again; never its content;
#          - a draft and a publish that published nothing (an older run after a newer one) write none; a failed publish
#            leaves no release-result.json and stops here. So a record always names the run that published its content.
#            A run whose record write failed and that a newer run has published over since publishes nothing when it
#            runs again, so it keeps no record either: as on Azure DevOps, the portal reads that re-run's release result
#            as skipped, with no version to go back to.
#          Reads saf-out/release-result/release-result.json, saf-out/release-manifest/{release-manifest.json,
#          site-files.json} and saf-out/site/site.tar.
#   read   the publish job of the portal's going back to run SAF_SOURCE_RUN_ID, before website-deploy.sh (SAF_ACTION
#          redeploy): only that run's record in this website's live account. One listing of its folder first (no
#          record.json, no record: a stop with a plain reason), then record.json, checked by the CLI against the
#          listing before any other file is downloaded (a file the lifecycle rule deleted is a missing record, another
#          size a damaged one); then the four files, checked against it and against this website, environment and
#          account, the default branch included. Stages what Azure DevOps's source-run.sh check stages for a website:
#          saf-out/release-manifest/{release-manifest.json, site-files.json, source.json} and saf-out/site/site.tar, so
#          website-deploy.sh runs unchanged after it. A missing or damaged record stops the job before any write; read
#          itself writes nothing.
#
# Azure DevOps runs neither: its retention leases keep a website's runs (ADR-0081 section 4; T41 keeps the script out of
# every Azure DevOps template). Verify in sandbox: WEB-17 (both commands as the delivery identity on GitHub).
#
# Env (the workflow's constants): SAF_SLUG, SAF_ENV_NAME; read, and write in a going back's job, also SAF_SOURCE_RUN_ID
# (the dispatch's sourceRunId) and SAF_DEFAULT_BRANCH. From ci.sh: SAF_RUN_ID. Nothing read from storage (az error
# text) is printed unless neutralised.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command_name="${1:-}"
case "$command_name" in
  write | read) ;;
  *)
    echo "usage: website-record.sh write|read" >&2
    exit 2
    ;;
esac

saf_require_env SAF_SLUG SAF_ENV_NAME SAF_RUN_ID
saf_check_names
[[ "$SAF_RUN_ID" =~ ^[0-9]+$ ]] || saf_die "the run ID is not a number"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

work="$SAF_WORK/website-record"
rm -rf "$work"
mkdir -p "$work"

# shellcheck source=release-lib.sh
source "$SAF_DELIVERY/scripts/release-lib.sh"

# record_prefix <run id>: the folder of a run's record in saf-release (ADR-0090 section 10). The unit federation's
# lifecycle rule names the same folder, saf-release/runs/ (check-website-delivery.sh compares them).
record_prefix() {
  printf 'runs/%s' "$1"
}

# live_names: the environment (instance.yaml; az must be signed in to its subscription), app.yaml's generation and
# delivery-names.bicep's names of the website's live account and its private container. Sets account and
# record_container.
live_names() {
  local generation
  saf_bicep_pin_check
  # shellcheck disable=SC2034 # read by saf_environment (release-lib.sh)
  saf_kind=website
  saf_environment
  saf_cli pipeline website-app --app-yaml "$SAF_CONFIG/apps/$SAF_SLUG/app.yaml" --slug "$SAF_SLUG" --output "$work/website-app.json"
  generation="$(jq -er '.generation' "$work/website-app.json")"
  [[ "$generation" =~ ^[0-9]+$ ]] || saf_die "app.yaml has no valid generation"
  saf_names "$generation" "$work/names.json"
  account="$(saf_name_of "$work/names.json" websiteStorageAccount)"
  record_container="$(saf_name_of "$work/names.json" websiteReleaseContainer)"
  [[ "$account" =~ ^web[a-z0-9]{3,21}$ ]] || saf_die "delivery-names.bicep names no valid live storage account for the website"
  [ "$record_container" = saf-release ] || saf_die "delivery-names.bicep names another release container"
}

# source_run: a going back's run and the website's default branch, as the dispatch and the workflow give them.
source_run() {
  saf_require_env SAF_SOURCE_RUN_ID SAF_DEFAULT_BRANCH
  [[ "$SAF_SOURCE_RUN_ID" =~ ^[1-9][0-9]{0,18}$ ]] || saf_die "sourceRunId must be a positive run id"
  [[ "$SAF_DEFAULT_BRANCH" == refs/heads/* ]] || saf_die "SAF_DEFAULT_BRANCH must start with refs/heads/"
}

# record_checked: run SAF_SOURCE_RUN_ID's record.json, checked by the CLI against one listing of the run's folder
# (`website-record-check` without --files). Sets prefix and check_args; writes $work/record-files.json (the files to
# read). Reads only.
record_checked() {
  prefix="$(record_prefix "$SAF_SOURCE_RUN_ID")"
  check_args=(--record "$work/record.json" --run-id "$SAF_SOURCE_RUN_ID" --slug "$SAF_SLUG" --environment "$SAF_ENV_NAME"
    --account "$account" --default-branch "$SAF_DEFAULT_BRANCH")
  if ! az storage blob list --account-name "$account" --auth-mode login --container-name "$record_container" \
      --prefix "$prefix/" --num-results '*' --query '[].{name: name, size: properties.contentLength}' \
      --output json --only-show-errors > "$work/listing.json" 2> "$work/list.err"; then
    saf_neutralise < "$work/list.err" | tail -n 10
    saf_die "could not list the release record of run $SAF_SOURCE_RUN_ID in the website's live account"
  fi
  # record.json is written last: a folder without it holds no record.
  if ! jq -e --arg n "$prefix/record.json" 'any(.[]; .name == $n)' "$work/listing.json" > /dev/null; then
    saf_die "there is no release record of run $SAF_SOURCE_RUN_ID in $SAF_ENV_NAME, so the website can't go back to it: run $SAF_SOURCE_RUN_ID didn't publish the live website itself (a draft, a failed publish and a going back keep none; go back to the run that published that version), or its record was deleted 365 days after it was kept or last renewed by a going back"
  fi
  if ! az storage blob download --account-name "$account" --auth-mode login --container-name "$record_container" \
      --name "$prefix/record.json" --file "$work/record.json" --only-show-errors --output none 2> "$work/download.err"; then
    saf_neutralise < "$work/download.err" | tail -n 10
    saf_die "could not read the release record of run $SAF_SOURCE_RUN_ID from the website's live account"
  fi
  saf_cli pipeline website-record-check "${check_args[@]}" --listing "$work/listing.json" --output "$work/record-files.json"
}

# ---------------------------------------------------------------------------------------------
# write: the record of the live publish this job made, or the renewal of the record going back published
# ---------------------------------------------------------------------------------------------
record_write() {
  local result="$SAF_OUT/release-result/release-result.json" plan="$work/plan.json" files="$work/files" prefix name content_type
  [ -f "$result" ] || saf_die "website-deploy.sh wrote no release-result.json: a publish that failed keeps no record"
  live_names
  saf_cli pipeline website-record --result "$result" --manifest "$SAF_OUT/release-manifest/release-manifest.json" \
    --site-files "$SAF_OUT/release-manifest/site-files.json" --site "$SAF_OUT/site/site.tar" --slug "$SAF_SLUG" \
    --environment "$SAF_ENV_NAME" --account "$account" --out "$files" --output "$plan" \
    --source-run-id "${SAF_SOURCE_RUN_ID:-}"
  case "$(jq -r '.action' "$plan")" in
    write) ;;
    refresh)
      record_refresh
      return 0
      ;;
    *) return 0 ;;
  esac
  prefix="$(record_prefix "$SAF_RUN_ID")"
  # A re-run of this run (GitHub's "Re-run all jobs" keeps the run ID) publishes the same commit: the record an earlier
  # attempt kept stays as it is, never half overwritten. A folder without record.json (an attempt cut short) is
  # written again.
  if ! az storage blob exists --account-name "$account" --auth-mode login --container-name "$record_container" \
      --name "$prefix/record.json" --query exists --output tsv --only-show-errors > "$work/exists.txt" 2> "$work/exists.err"; then
    saf_neutralise < "$work/exists.err" | tail -n 10
    saf_die "could not tell whether run $SAF_RUN_ID kept its release record already"
  fi
  case "$(cat "$work/exists.txt")" in
    true)
      saf_info "An earlier attempt of run $SAF_RUN_ID kept its release record already; it stays as it is."
      return 0
      ;;
    false) ;;
    *) saf_die "could not tell whether run $SAF_RUN_ID kept its release record already" ;;
  esac
  saf_info "Keeping the release record of run $SAF_RUN_ID in $record_container/$prefix/ of $account"
  # In the plan's order: record.json last, so a record is complete once it has one.
  while IFS=$'\t' read -r name content_type; do
    if ! az storage blob upload --account-name "$account" --auth-mode login --container-name "$record_container" \
        --name "$prefix/$name" --file "$files/$name" --content-type "$content_type" --overwrite true \
        --only-show-errors --output none 2> "$work/upload.err"; then
      saf_neutralise < "$work/upload.err" | tail -n 10
      saf_die "keeping the release record of run $SAF_RUN_ID failed: the website is published, but going back to this run won't work until \"Re-run all jobs\" writes it (a re-run of this job alone is skipped); once a newer run has published, the re-run publishes nothing and keeps no record"
    fi
  done < <(jq -r '.files[] | [.name, .contentType] | @tsv' "$plan")
  saf_info "Release record of run $SAF_RUN_ID kept in $SAF_ENV_NAME: going back to this publish reads it for 365 days."
}

# record_refresh: after a going back to run SAF_SOURCE_RUN_ID went live (the plan's refresh), that run's record checked
# again and renewed: a metadata write on each file record.json names, then on record.json, so that a renewal cut short
# leaves record.json the oldest and the record goes as a whole. Set Blob Metadata changes a blob's Last-Modified, from
# which the lifecycle rule counts (Azure's docs; Verify in sandbox: WEB-17).
record_refresh() {
  local prefix name renewed_at
  local -a check_args
  source_run
  record_checked
  renewed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  while IFS= read -r name; do
    if ! az storage blob metadata update --account-name "$account" --auth-mode login --container-name "$record_container" \
        --name "$prefix/$name" --metadata "saf_renewed_by_run=$SAF_RUN_ID" "saf_renewed_at=$renewed_at" \
        --only-show-errors --output none 2> "$work/renew.err"; then
      saf_neutralise < "$work/renew.err" | tail -n 10
      saf_die "renewing the release record of run $SAF_SOURCE_RUN_ID failed: the website is live with its content, but the record may be deleted 365 days after it was kept or last renewed; \"Re-run all jobs\" renews it while no newer run has published (a re-run of this job alone is skipped), and so does the next going back to run $SAF_SOURCE_RUN_ID"
    fi
  done < <(jq -r '.files[]' "$work/record-files.json"; printf '%s\n' record.json)
  saf_info "Release record of run $SAF_SOURCE_RUN_ID renewed in $SAF_ENV_NAME: going back to it works for another 365 days."
}

# ---------------------------------------------------------------------------------------------
# read: going back reads only run N's record
# ---------------------------------------------------------------------------------------------
record_read() {
  local prefix pulled="$work/pulled" name
  local -a check_args
  source_run
  live_names
  record_checked
  mkdir -p "$pulled"
  while IFS= read -r name; do
    if ! az storage blob download --account-name "$account" --auth-mode login --container-name "$record_container" \
        --name "$prefix/$name" --file "$pulled/$name" --only-show-errors --output none 2> "$work/download.err"; then
      saf_neutralise < "$work/download.err" | tail -n 10
      saf_die "could not read $name of the release record of run $SAF_SOURCE_RUN_ID: the record is incomplete"
    fi
  done < <(jq -r '.files[]' "$work/record-files.json")
  saf_cli pipeline website-record-check "${check_args[@]}" --files "$pulled" --output "$work/source.json"

  rm -rf "$SAF_OUT/release-manifest" "$SAF_OUT/site"
  mkdir -p "$SAF_OUT/release-manifest" "$SAF_OUT/site"
  cp "$pulled/release-manifest.json" "$SAF_OUT/release-manifest/release-manifest.json"
  cp "$pulled/site-files.json" "$SAF_OUT/release-manifest/site-files.json"
  cp "$work/source.json" "$SAF_OUT/release-manifest/source.json"
  mv "$pulled/site.tar" "$SAF_OUT/site/site.tar"
  saf_info "Going back to run $SAF_SOURCE_RUN_ID: its release record is sound; its content goes live in this job."
}

if [ "$command_name" = write ]; then
  record_write
else
  record_read
fi
