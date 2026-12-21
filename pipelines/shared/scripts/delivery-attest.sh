#!/usr/bin/env bash
# delivery-attest.sh — GitHub only: the subject of an image's build provenance attestation, in the job deploy-1 of
# saf-delivery.yml, the build environments' deploy, which pushes the image to the registry (ADR-0083 section 6, ADR-0090
# section 12). It runs after deploy.sh and the release record; the next step, actions/attest-build-provenance, attests
# what it names.
#
# It names only what this job pushed in this run: a deliver of a build environment (no SAF_PROMOTE_FROM, deploy.sh's
# mode push), whose release-result.json (a plain file) says succeeded, this environment, this run and attempt, mode push
# and action deliver, and whose digest is the release manifest's, the manifest the job scan kept (its SHA-256 checked
# again here). deploy.sh had the registry resolve that digest after the push. The subject is the image as the registry
# names it: <login server>/<repository> and the digest.
#
# A deploy that skipped because a newer run deployed (skipped-newer-deployed) pushed nothing: no attestation
# (attest=false). A redeploy or a promotion never reaches this step (its `if`), and the script refuses one all the same;
# so does any result that doesn't fit, which fails the job. Each build environment's entry attests the same digest under
# its own registry's name.
#
# Env (workflow constants): SAF_ENV_NAME, SAF_PROMOTE_FROM (matrix values), SAF_ACTION (check's), SAF_MANIFEST_SHA256
# (scan's). None is an expression in script text.
# Outputs: attest (true or false), subjectName and subjectDigest (when attest is true).

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ "$SAF_CI_PROVIDER" = github ] || saf_die "delivery-attest.sh is the job deploy-1's of GitHub's delivery workflow"
saf_require_env SAF_ENV_NAME SAF_ACTION SAF_RUN_ID SAF_RUN_ATTEMPT
[[ $SAF_ENV_NAME =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_ENV_NAME has an invalid shape"
[ "$SAF_ACTION" = deliver ] || saf_die "only a deliver attests: going back pushes no image"
[ -z "${SAF_PROMOTE_FROM:-}" ] || saf_die "only a build environment's deploy attests: a promotion imports an image this job didn't push"

# A file of the workspace: a plain file, never a link.
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }

manifest="$SAF_WS/release-manifest/release-manifest.json"
result="$SAF_WS/saf-out/release-result/release-result.json"
[[ ${SAF_MANIFEST_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "the job scan gave no SHA-256 of the release manifest"
plain "$manifest" || saf_die "this job holds no release manifest: nothing is attested"
[ "$(sha256sum "$manifest" | cut -d' ' -f1)" = "$SAF_MANIFEST_SHA256" ] \
  || saf_die "release-manifest.json is not the one the job scan kept (its SHA-256 differs): nothing is attested"
digest="$(jq -r '.digest // ""' "$manifest")"
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || saf_die "the release manifest names no image digest"
plain "$result" || saf_die "deploy.sh kept no release result: nothing is attested"

outcome="$(jq -r '.result // ""' "$result")"
if [ "$outcome" = skipped-newer-deployed ]; then
  saf_info "deploy.sh skipped (a newer run deployed $SAF_ENV_NAME): it pushed no image, so none is attested."
  saf_ci_output attest false
  exit 0
fi
[ "$outcome" = succeeded ] || saf_die "deploy.sh's result is not succeeded: nothing is attested"
jq -e --arg e "$SAF_ENV_NAME" --arg r "$SAF_RUN_ID" --arg a "$SAF_RUN_ATTEMPT" --arg d "$digest" \
  '.environment == $e and (.runId | tostring) == $r and (.runAttempt | tostring) == $a and .mode == "push"
    and .action == "deliver" and .digest == $d' "$result" > /dev/null \
  || saf_die "the release result is not this job's push of the scanned image (environment, run, attempt, mode, action or digest differs): nothing is attested"
login_server="$(jq -r '.loginServer // ""' "$result")"
repository="$(jq -r '.repository // ""' "$result")"
[[ $login_server =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] \
  || saf_die "the release result names no registry login server"
[[ $repository =~ ^[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)*$ ]] || saf_die "the release result names no repository"
[ "$(jq -r '.image // ""' "$result")" = "$login_server/$repository@$digest" ] \
  || saf_die "the release result's image is not $login_server/$repository@$digest: nothing is attested"

saf_info "Attesting $login_server/$repository@$digest, the image this job pushed to $SAF_ENV_NAME's registry."
saf_ci_output attest true
saf_ci_output subjectName "$login_server/$repository"
saf_ci_output subjectDigest "$digest"
