#!/usr/bin/env bash
# delivery-stage.sh — GitHub only: the step of every level job of saf-delivery.yml (deploy-<n>, preview-<n>) right before
# its azure/login (ADR-0090 sections 2 and 8; ADR-0029 at job level), as website-publish.sh stage is a website's:
#
#   1. `platform pipeline delivery-run` decides the run again, from the same view, event, ref and dispatch as the job
#      check, and this job's entry (SAF_JOB, SAF_ENV_NAME, SAF_GITHUB_ENVIRONMENT, SAF_PROMOTE_FROM, SAF_TARGET_KIND: its
#      matrix values; the kind decides whether production's gate runs)
#      must be exactly one of the CLI's entries of the level matrices (deploy_1 ... deploy_4, preview_2 ... preview_4: a
#      job's name, deploy_<env> or preview_<env>, is in one of them only), with check's action and source run. So a job runs only what check decided, in the GitHub environment the platform
#      writes for it, and what it reads next (the entry's artifacts) is the CLI's, not the matrix's.
#   2. A deliver: the release manifest and the scan report the job scan kept, and a build environment's image archive
#      (the job build's, which scan checked), downloaded into in/, must have the SHA-256 scan gave (SAF_MANIFEST_SHA256,
#      SAF_TRIVY_SHA256, SAF_IMAGE_SHA256); they are staged where deploy.sh, gate.sh, preview.sh and release-record.sh
#      read them, as on Azure DevOps (release-manifest/, scan/, image/). A promotion's release-result-<S> (the source
#      environment's deploy in this run: a matrix job's artifact, which no output can name by its hash) is staged as it
#      is when there is one; deploy.sh checks its digest against the manifest's, and skips the promotion when there is
#      none (the source released nothing in this run). Nothing else of in/ is staged.
#   3. A production deploy needs its preview's result (preview-<env>, the what-if the reviewer read), kept in this run
#      attempt (preview.sh's run.json: a re-run's download could otherwise find an earlier attempt's): when its source
#      released this run's image (or the run goes back), no such result stops the job before the sign-in. A source's
#      release result (release-result-<S>) counts only from this run attempt too (its runId and runAttempt), or the job
#      stops. A level's matrix comes from the job sources-<n> (delivery-sources.sh), which already left out every entry
#      whose source released nothing in this attempt; this step decides it again all the same.
#   A redeploy stages nothing of this run (release-record.sh read stages run N's record after the sign-in): no content
#   of this run may be in in/ and no hash may be given.
#
# Env (workflow constants): SAF_JOB, SAF_ENV_NAME,
# SAF_GITHUB_ENVIRONMENT, SAF_PROMOTE_FROM, SAF_TARGET_KIND (matrix values), SAF_ACTION, SAF_SOURCE_RUN_ID (check's), SAF_MANIFEST_SHA256,
# SAF_TRIVY_SHA256, SAF_IMAGE_SHA256 (scan's; a deliver only), and the dispatch's SAF_INPUT_ACTION,
# SAF_INPUT_TARGET_ENVIRONMENT and SAF_INPUT_SOURCE_RUN_ID, which delivery-run reads. None is an expression in script text.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ "$SAF_CI_PROVIDER" = github ] || saf_die "delivery-stage.sh is the level jobs' of GitHub's delivery workflow"
saf_require_env SAF_JOB SAF_ENV_NAME SAF_GITHUB_ENVIRONMENT SAF_TARGET_KIND SAF_ACTION SAF_RUN_ATTEMPT
[[ $SAF_JOB =~ ^(deploy|preview)_[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_JOB names no level job"
[[ $SAF_ENV_NAME =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_ENV_NAME has an invalid shape"
case "$SAF_ACTION" in deliver | redeploy) ;; *) saf_die "SAF_ACTION must be deliver or redeploy" ;; esac
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "the view's configuration has no instance.yaml (core-job.sh view)"

work="$SAF_WORK/delivery-stage"
rm -rf "$work"
mkdir -p "$work"
in="$SAF_WS/in"

# 1. The run, decided again; this job's entry among the CLI's.
saf_cli pipeline delivery-run --config-dir "$SAF_CONFIG" --output "$work/run.json"
[ "$(jq -r '.action' "$work/run.json")" = "$SAF_ACTION" ] || saf_die "the job check gave $SAF_JOB another action than this run's: nothing is deployed"
[ "$(jq -r '.sourceRunId' "$work/run.json")" = "${SAF_SOURCE_RUN_ID:-}" ] \
  || saf_die "the job check gave $SAF_JOB another source run than this run's: nothing is deployed"
entries='[to_entries[] | select(.key | test("^(deploy_[1-4]|preview_[2-4])$")) | .value | fromjson | .matrix.include[]]'
if ! jq -e --arg j "$SAF_JOB" --arg e "$SAF_ENV_NAME" --arg g "$SAF_GITHUB_ENVIRONMENT" --arg p "${SAF_PROMOTE_FROM:-}" \
    --arg k "$SAF_TARGET_KIND" "$entries"' | [.[] | select(.job == $j)] | length == 1 and .[0].environment == $e
      and .[0].githubEnvironment == $g and .[0].promoteFrom == $p and .[0].kind == $k' "$work/run.json" > /dev/null; then
  saf_die "$SAF_JOB is not this run's job in $SAF_ENV_NAME (its GitHub environment, source or kind differs): nothing is deployed"
fi
jq -c --arg j "$SAF_JOB" "$entries"' | .[] | select(.job == $j)' "$work/run.json" > "$work/entry.json"
source_artifact="$(jq -r '.sourceArtifact' "$work/entry.json")"
preview_artifact="$(jq -r '.previewArtifact' "$work/entry.json")"
deploys=false
[[ $SAF_JOB == deploy_* ]] && deploys=true

# A file of in/ the job downloaded: a plain file, never a link.
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }

# 3. Production's preview (and, for a deliver, whether its source released this run's image).
source_released=true
if [ "$SAF_ACTION" = deliver ] && [ -n "$source_artifact" ]; then
  source_released=false
  # A re-run's download by pattern may find an earlier attempt's artifact: the source's result counts only from this
  # run attempt (deploy.sh writes runId and runAttempt; the job sources-<n> keeps no entry for any other).
  if [ -e "$in/$source_artifact" ] && ! { plain "$in/$source_artifact/release-result.json" \
      && [ "$(jq -r '"\(.runId)/\(.runAttempt)"' "$in/$source_artifact/release-result.json" 2> /dev/null)" = "$SAF_RUN_ID/$SAF_RUN_ATTEMPT" ]; }; then
    saf_die "$source_artifact is not this run attempt's release result: nothing is deployed"
  fi
  if plain "$in/$source_artifact/release-result.json" && [ "$(jq -r '.result // ""' "$in/$source_artifact/release-result.json")" = succeeded ]; then
    source_released=true
  fi
fi
if [ "$deploys" = true ] && [ -n "$preview_artifact" ] && [ "$source_released" = true ]; then
  { plain "$in/$preview_artifact/summary.md" && plain "$in/$preview_artifact/run.json" \
      && [ "$(jq -r '"\(.runId)/\(.attempt)"' "$in/$preview_artifact/run.json" 2> /dev/null)" = "$SAF_RUN_ID/$SAF_RUN_ATTEMPT" ]; } \
    || saf_die "the preview of $SAF_ENV_NAME kept no result in this run attempt (its job failed or didn't run): production is never deployed without it"
fi

if [ "$SAF_ACTION" = redeploy ]; then
  # Going back deploys run N's record, which release-record.sh reads after the sign-in: nothing of this run here.
  if [ -n "${SAF_MANIFEST_SHA256:-}${SAF_TRIVY_SHA256:-}${SAF_IMAGE_SHA256:-}" ] || [ -e "$in/release-manifest" ] \
      || [ -e "$in/scan" ] || [ -e "$in/image" ] || { [ -n "$source_artifact" ] && [ -e "$in/$source_artifact" ]; }; then
    saf_die "going back deploys only the earlier run's release record, never content of this run"
  fi
  saf_info "Going back to run $SAF_SOURCE_RUN_ID in $SAF_ENV_NAME: its release record is read after the sign-in."
  exit 0
fi

# 2. What the job scan kept, as it kept it.
check_kept() { # check_kept <file> <sha256> <what>
  plain "$1" || saf_die "the job scan kept no $3 for this job"
  [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$2" ] || saf_die "$3 is not the one the job scan kept (its SHA-256 differs): nothing is deployed"
}
[[ ${SAF_MANIFEST_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "the job scan gave no SHA-256 of the release manifest"
[[ ${SAF_TRIVY_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "the job scan gave no SHA-256 of the scan report"
check_kept "$in/release-manifest/release-manifest.json" "$SAF_MANIFEST_SHA256" "release-manifest.json"
check_kept "$in/scan/trivy.json" "$SAF_TRIVY_SHA256" "scan/trivy.json"
rm -rf "$SAF_WS/release-manifest" "$SAF_WS/scan" "$SAF_WS/image"
mkdir -p "$SAF_WS/release-manifest" "$SAF_WS/scan"
cp "$in/release-manifest/release-manifest.json" "$SAF_WS/release-manifest/"
cp "$in/scan/trivy.json" "$SAF_WS/scan/"
if [ "$deploys" = true ] && [ -z "${SAF_PROMOTE_FROM:-}" ]; then
  [[ ${SAF_IMAGE_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "the job scan gave no SHA-256 of the image archive"
  check_kept "$in/image/image.oci.tar" "$SAF_IMAGE_SHA256" "image.oci.tar"
  mkdir -p "$SAF_WS/image"
  cp "$in/image/image.oci.tar" "$SAF_WS/image/"
fi
if [ "$deploys" = true ] && [ -n "$source_artifact" ] && [ -e "$in/$source_artifact" ]; then
  plain "$in/$source_artifact/release-result.json" || saf_die "$source_artifact holds no release-result.json"
  rm -rf "${SAF_WS:?}/$source_artifact"
  mkdir -p "$SAF_WS/$source_artifact"
  cp "$in/$source_artifact/release-result.json" "$SAF_WS/$source_artifact/"
  if plain "$in/$source_artifact/record.json"; then cp "$in/$source_artifact/record.json" "$SAF_WS/$source_artifact/"; fi
fi
saf_info "$SAF_JOB: the release manifest $(jq -r '.digest' "$SAF_WS/release-manifest/release-manifest.json" | tr -cd 'a-z0-9:') of run $(jq -r '.runId' "$SAF_WS/release-manifest/release-manifest.json" | tr -cd '0-9'), as the job scan kept it."
