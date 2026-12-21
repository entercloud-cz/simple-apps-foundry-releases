#!/usr/bin/env bash
# source-run.sh validate|verify|check — stage `source`, job `resolve` (action redeploy only; trusted, core
# code only, no app checkout, no Azure credentials). ADR-0029 items 5 and 6.
#
#   validate `platform pipeline validate-run` (the redeploy run has no prepare job): SAF_PARAMS_JSON
#           (the five template parameters) against instance.yaml, core ref = release tag.
#   verify  `platform pipeline verify-source-run`: the earlier run sourceRunId is a completed run
#           of THIS pipeline whose scan job succeeded and which either deployed the target
#           environment T (path `rollback`) or deployed T's source environment S from the default
#           branch (path `promotion`); for T of kind prod its app ref must be the default branch.
#           The CLI reads the Azure DevOps REST API with the job token (SYSTEM_ACCESSTOKEN, mapped
#           into this step only) and writes saf-work/source/source.json {runId, commit, appRef, path}.
#   check   After the template downloaded that run's artifacts (DownloadPipelineArtifact@2,
#           buildType specific) into $(Pipeline.Workspace)/source-run/<artifact>: the release
#           manifest must name the same run and commit as source.json, with a digest. Stages them
#           under saf-out/<artifact> so the template republishes them under the same names in
#           THIS run (release-manifest + source.json, release-result-<S>, scan): the preview and
#           deploy stages then read only this run's artifacts, exactly as for deliver.
#           A public website (SAF_KIND website; the publish job of templates/stages/website-stage.yml,
#           ADR-0080 amended 2026-11-29): verify takes only the path rollback (run N published the live
#           website: its deploy_<target> succeeded on the default branch, and N was no redeploy); check
#           requires a website's manifest for the live website, whose content hash is site-files.json's,
#           and stages the whole release-manifest folder (with its scan results) and the run's `site`
#           (site.tar) in saf-out for the upload in the same job; nothing is republished. An app's source
#           stage refuses a website's manifest and back.
#
# Env: SAF_PARAMS_JSON, RESOURCES_REPOSITORIES_CORE_REF (validate); SAF_SLUG, SAF_SOURCE_RUN_ID, SAF_TARGET, SAF_TARGET_KIND, SAF_PROMOTE_FROM ('' for a build
# environment), SAF_DEFAULT_BRANCH, SAF_KIND (website, or unset for an app) (template constants); SYSTEM_ACCESSTOKEN (verify only);
# SYSTEM_COLLECTIONURI, SYSTEM_TEAMPROJECTID, SYSTEM_DEFINITIONID (predefined).

set -euo pipefail
# An Azure DevOps-only script; lib.sh is with the scripts both providers run (pipelines/shared, US17.28).
# shellcheck source=../../shared/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../shared/scripts/lib.sh"

saf_require_env SAF_SOURCE_RUN_ID SAF_TARGET SAF_TARGET_KIND SAF_DEFAULT_BRANCH
[[ "$SAF_SOURCE_RUN_ID" =~ ^[1-9][0-9]*$ ]] || saf_die "sourceRunId must be a positive run id"
[[ "$SAF_TARGET" =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "targetEnvironment has an invalid shape"
case "$SAF_TARGET_KIND" in prod|nonprod) ;; *) saf_die "the target kind must be prod or nonprod" ;; esac
[[ "$SAF_DEFAULT_BRANCH" == refs/heads/* ]] || saf_die "SAF_DEFAULT_BRANCH must start with refs/heads/"
promote_from="${SAF_PROMOTE_FROM:-}"
kind="${SAF_KIND:-app}"
case "$kind" in app|website) ;; *) saf_die "SAF_KIND must be website or unset" ;; esac
if [ -n "$promote_from" ]; then
  [[ "$promote_from" =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_PROMOTE_FROM has an invalid shape"
fi

work="$SAF_WORK/source"
mkdir -p "$work"
downloaded="$SAF_WS/source-run"

case "${1:-}" in
  validate)
    saf_require_env SAF_PARAMS_JSON RESOURCES_REPOSITORIES_CORE_REF
    [ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"
    saf_cli pipeline validate-run --instance "$SAF_CONFIG/instance.yaml"
    ;;
  verify)
    saf_require_env SYSTEM_ACCESSTOKEN
    # --promote-from is always passed; empty for a build environment.
    saf_cli pipeline verify-source-run --run-id "$SAF_SOURCE_RUN_ID" --target "$SAF_TARGET" \
      --promote-from "$promote_from" --default-branch "$SAF_DEFAULT_BRANCH" \
      --target-kind "$SAF_TARGET_KIND" --kind "$kind" --output "$work/source.json"
    ;;
  check)
    source_json="$work/source.json"
    manifest="$downloaded/release-manifest/release-manifest.json"
    [ -f "$source_json" ] || saf_die "run 'source-run.sh verify' first"
    [ -f "$manifest" ] || saf_die "run $SAF_SOURCE_RUN_ID has no release-manifest artifact"
    [ "$(jq -r '.runId | tostring' "$source_json")" = "$SAF_SOURCE_RUN_ID" ] \
      || saf_die "source.json names a different run"
    [ "$(jq -r '.runId | tostring' "$manifest")" = "$SAF_SOURCE_RUN_ID" ] \
      || saf_die "the release manifest of run $SAF_SOURCE_RUN_ID names a different run (a redeploy run can't be a source; name the run that built the image)"
    commit="$(jq -er '.commit' "$manifest")"
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || saf_die "the release manifest has no valid commit"
    [ "$(jq -r '.commit' "$source_json")" = "$commit" ] \
      || saf_die "the release manifest and the run's app commit differ"
    [ "$(jq -r '.slug' "$manifest")" = "$SAF_SLUG" ] || saf_die "the release manifest is for a different app"
    [[ "$(jq -r '.digest' "$manifest")" =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the release manifest has no valid digest"
    path="$(jq -r '.path' "$source_json")"
    case "$path" in rollback|promotion) ;; *) saf_die "source.json has no valid path" ;; esac
    if [ "$kind" = website ]; then
      [ "$(jq -r '.kind // ""' "$manifest")" = website ] || saf_die "run $SAF_SOURCE_RUN_ID did not build a website"
      [ "$(jq -r '.target // ""' "$manifest")" = live ] || saf_die "run $SAF_SOURCE_RUN_ID published a draft; only the live website goes back to an earlier run"
      [ "$path" = rollback ] || saf_die "a website goes back only to a run that published it (path rollback)"
      [ -f "$downloaded/release-manifest/site-files.json" ] || saf_die "run $SAF_SOURCE_RUN_ID has no site-files.json next to its release manifest"
      [ -f "$downloaded/site/site.tar" ] || saf_die "run $SAF_SOURCE_RUN_ID has no site artifact"
      if [ "$(jq -r '.contentHash' "$manifest")" != "$(jq -r '.digest' "$manifest")" ] \
          || [ "$(jq -r '.contentHash' "$downloaded/release-manifest/site-files.json")" != "$(jq -r '.contentHash' "$manifest")" ]; then
        saf_die "the release manifest and site-files.json of run $SAF_SOURCE_RUN_ID name different content"
      fi
    elif [ "$(jq -r '.kind // ""' "$manifest")" = website ]; then
      saf_die "run $SAF_SOURCE_RUN_ID built a website, not an app image"
    fi

    rm -rf "$SAF_OUT/release-manifest"
    if [ "$kind" = website ]; then
      # The whole folder: site-files.json and the scan results (scan/), for the upload and the gate of this job.
      if [ -n "$(find "$downloaded/release-manifest" -mindepth 1 \( -type l -o \( ! -type f ! -type d \) \) -print -quit)" ]; then
        saf_die "the release-manifest artifact of run $SAF_SOURCE_RUN_ID holds a link or a special file"
      fi
      cp -R "$downloaded/release-manifest" "$SAF_OUT/release-manifest"
      rm -rf "$SAF_OUT/site"
      mkdir -p "$SAF_OUT/site"
      cp "$downloaded/site/site.tar" "$SAF_OUT/site/site.tar"
    else
      mkdir -p "$SAF_OUT/release-manifest"
      cp "$manifest" "$SAF_OUT/release-manifest/release-manifest.json"
    fi
    cp "$source_json" "$SAF_OUT/release-manifest/source.json"
    if [ -n "$promote_from" ]; then
      [ -f "$downloaded/release-result-$promote_from/release-result.json" ] \
        || saf_die "run $SAF_SOURCE_RUN_ID has no release-result-$promote_from artifact"
      rm -rf "$SAF_OUT/release-result-$promote_from"
      cp -R "$downloaded/release-result-$promote_from" "$SAF_OUT/release-result-$promote_from"
    fi
    if [ "$SAF_TARGET_KIND" = prod ] && [ "$kind" != website ]; then
      [ -f "$downloaded/scan/trivy.json" ] || saf_die "run $SAF_SOURCE_RUN_ID has no scan artifact"
      rm -rf "$SAF_OUT/scan"
      cp -R "$downloaded/scan" "$SAF_OUT/scan"
    fi
    if [ "$kind" = website ]; then
      saf_info "Source run $SAF_SOURCE_RUN_ID: commit $commit; its content goes up in this job."
    else
      saf_info "Source run $SAF_SOURCE_RUN_ID: commit $commit, path $path; artifacts republished in this run."
    fi
    ;;
  *)
    echo "usage: source-run.sh validate|verify|check" >&2
    exit 2
    ;;
esac
