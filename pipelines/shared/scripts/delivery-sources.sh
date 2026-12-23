#!/usr/bin/env bash
# delivery-sources.sh — GitHub only: the job sources-<n> of saf-delivery.yml (named check, the step whose decision it
# completes; ADR-0090 sections 2 and 13), after level n-1's deploys, before level n's preview and deploy jobs. It has no
# credential, no environment and contents: read only, as the provisioning workflow's entra_changes.
#
# GitHub can't skip one entry of a matrix job: without this job, a level's preview would run, and production's review
# would be asked, for an environment whose source failed in this run. `platform pipeline delivery-sources` narrows the
# job check's matrices of the level (SAF_PREVIEW_MATRIX, SAF_DEPLOY_MATRIX: check's preview_<n> and deploy_<n>) to the
# entries whose source released this run's image in this run attempt (in/release-result-<S>/release-result.json, from
# the download by pattern; the digest of the release manifest the job scan kept, checked by its SHA-256 first); a
# redeploy's entries stay as they are. It only removes entries: each level job still decides its run again before it
# signs in (delivery-stage.sh). Azure DevOps skips a stage on its source's result instead.
#
# Env (workflow constants): SAF_LEVEL (the job's level, 2 to 4), SAF_ACTION and the two matrices (check's outputs),
# SAF_MANIFEST_SHA256 (scan's; a deliver only). None is an expression in script text.
# Output: preview and deploy ({run, matrix}, one line each), which preview-<n> and deploy-<n> take as their matrix.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ "$SAF_CI_PROVIDER" = github ] || saf_die "delivery-sources.sh is the job sources-<n> of GitHub's delivery workflow"
saf_require_env SAF_LEVEL SAF_ACTION SAF_PREVIEW_MATRIX SAF_DEPLOY_MATRIX
[[ $SAF_LEVEL =~ ^[2-4]$ ]] || saf_die "SAF_LEVEL must be 2 to 4: level 1 has no source"
case "$SAF_ACTION" in deliver | redeploy) ;; *) saf_die "SAF_ACTION must be deliver or redeploy" ;; esac

work="$SAF_WORK/delivery-sources"
rm -rf "$work"
mkdir -p "$work"
in="$SAF_WS/in"
printf '%s' "$SAF_PREVIEW_MATRIX" > "$work/preview.json"
printf '%s' "$SAF_DEPLOY_MATRIX" > "$work/deploy.json"
args=(--level "$SAF_LEVEL" --action "$SAF_ACTION" --preview "$work/preview.json" --deploy "$work/deploy.json" --in "$in"
  --output "$work/sources.json")
if [ "$SAF_ACTION" = deliver ]; then
  [[ ${SAF_MANIFEST_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "the job scan gave no SHA-256 of the release manifest"
  args+=(--manifest "$in/release-manifest/release-manifest.json" --manifest-sha256 "$SAF_MANIFEST_SHA256")
elif [ -n "${SAF_MANIFEST_SHA256:-}" ] || [ -e "$in/release-manifest" ]; then
  saf_die "going back reads no release manifest of this run"
fi
saf_cli pipeline delivery-sources "${args[@]}"
for key in preview deploy; do
  value="$(jq -c ".$key" "$work/sources.json")"
  [[ $value =~ ^\{\"run\":(true|false),\"matrix\":\{\"include\":\[.*\]\}\}$ ]] || saf_die "the job $key-$SAF_LEVEL's matrix is not {run, matrix}"
  saf_ci_output "$key" "$value"
done
