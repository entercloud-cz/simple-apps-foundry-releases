#!/usr/bin/env bash
# github.sh — the provisioning workflow of a GitHub instance, jobs github_repository and github_delivery (ADR-0090
# sections 3 to 8 and 16; US16.12): the unit github of the apps of one batch, as the automation App. One matrix entry
# per batch (units.json github.matrices repository and delivery, SAF_BATCH and SAF_BATCH_APPS, prov_batch), one entry at
# a time (max-parallel: 1, section 16), in the GitHub environment github, signed in as the App's signer
# id-{prefix}-github-automation of the portal host (prov_automation_login) when the batch calls anything: a batch of
# apps that only wait for the first repository doesn't sign in (its entry's signIn). The App's JWT is signed with its
# key in the App keys vault, whose name comes from naming.bicep (prov_app_keys_vault, section 5). The CLI decides and writes
# (`platform github app apply`, ADR-0088 section 5: its writes in series, a second apart, only what differs, stopped by
# GitHub's answer of a limit); this script picks the batch's apps, makes one call over them and writes each app's status.
#
# SAF_GITHUB_PHASE repository (job github_repository, after every level's landing zones, azure_1 to azure_4):
#   per app of the batch whose unit github the plan runs, with its landing zone ok in every environment of the app
#   (prov_lz_ok: azure_<env> when its lz ran there, else plan_<env>) and its landing-zone outputs there (the delivery
#   identity's client ID for each environment's variables, prov_entry_dir): `platform github app apply --phase
#   repository`, one call over them. An app the plan held because the automation App has no installation with a
#   repository (units.json apps.<slug>.github.reach none, ADR-0090 section 6) gets the status waiting with
#   detail.reach none, which the portal reads for the first repository (B47), and nothing is called for it.
#   Artifact github_repository-b<n>: status/{slug}.json, and ids/{slug}.json, the app's entry of the command's --output
#   with the repository's and owner's IDs once the repository is usable (exit 0), which the unit federation of
#   azure_post_<env> reads (repositoryIdsOf, section 11).
# SAF_GITHUB_PHASE delivery (job github_delivery, after every level's releases, azure_post_1 to azure_post_4):
#   per app of the batch whose unit github runs, whose phase repository is ok in this run (github_repository) and whose
#   releases are ok in every environment of the app (prov_post_ok, and its federation's status when that ran):
#   `platform github app apply --phase delivery` (the platform data, the seed, the team's write). Artifact
#   github_delivery-b<n>: status/{slug}.json.
# Exit codes of the command per app (its --output apps[].exit): 0 ok, 3 waiting (a person's step, GitHub's limits, the
# repository outside the installation: the next run goes on), 1 failed. A command that gives no result fails every app
# it was called for. prov_finish fails the job when an app failed; the next level and step still run (!cancelled()).
# Env: SAF_GITHUB_PHASE, SAF_SERVICE_CONNECTION (the signer's credential, provisioning-names .automation.credential),
# SAF_BATCH, SAF_BATCH_APPS, SAF_BATCH_ARTIFACT (the matrix entry), SAF_HOST_ENVIRONMENT (core-job.sh).

set -euo pipefail
# shellcheck source=prov-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/prov-lib.sh"

saf_require_env SAF_GITHUB_PHASE SAF_SERVICE_CONNECTION SAF_HOST_ENVIRONMENT
[ "$SAF_CI_PROVIDER" = github ] || saf_die "github.sh is a job of the provisioning workflow on GitHub"
[ -n "${SAF_BATCH:-}" ] || saf_die "github.sh runs one batch, a matrix entry of units.json github.matrices (SAF_BATCH)"
case "$SAF_GITHUB_PHASE" in
  repository) PROV_STAGE=github_repository ;;
  delivery) PROV_STAGE=github_delivery ;;
  *) saf_die "SAF_GITHUB_PHASE must be repository or delivery" ;;
esac
phase="$SAF_GITHUB_PHASE"
prov_stage_out "$PROV_STAGE"
out="$PROV_OUT"
rm -rf "$out"
mkdir -p "$out/status"
if [ "$phase" = repository ]; then mkdir -p "$out/ids"; fi
result="$SAF_WORK/github-$phase.json"
rm -f "$result"

prov_units_check

# first_repository <slug>: the app waits for the automation App's first repository (B47, ADR-0090 section 6); the portal
# reads detail.reach none from this status and shows the platform roles the command and the step.
first_repository() {
  prov_detail reach none
  prov_wait "$1: the automation App has no installation with a repository yet: an organisation owner creates the first one (instance.sh github repository <slug> --apply) and installs the App on it; the next run goes on"
}

# github_result <slug>: the app's outcome, from the command's --output (apps[].exit, as the CLI decided it).
github_result() {
  local slug="$1" code
  [ -s "$result" ] || saf_die "platform github app gave no result for $slug"
  code="$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .exit' "$result")"
  prov_detail github "$phase"
  case "$code" in
    0)
      if [ "$phase" = repository ]; then
        # The app's entry as the command wrote it: the unit federation checks its slug, repository and IDs
        # (repositoryIdsOf), so nothing is taken from here that the CLI didn't write.
        jq -c --arg s "$slug" '.apps[] | select(.slug == $s)' "$result" > "$out/ids/$slug.json"
      fi
      ;;
    3) prov_wait "$slug: its GitHub objects are waiting (the rows above say for what); the next run goes on" ;;
    1) saf_die "$slug: a GitHub object is blocked or failed (the rows above say which)" ;;
    *) saf_die "platform github app gave no result for $slug" ;;
  esac
}

# Every app of the batch, in no environment: the unit github is the app's (SC2119: the optional argument is an
# environment, not this script's).
# shellcheck disable=SC2119
prov_plan_apps
saf_info "The unit github, phase $phase, batch $SAF_BATCH: ${#PROV_APPS[@]} app(s)."
args=(github app apply --phase "$phase" --instance "$SAF_INSTANCE")
called=()
for slug in "${PROV_APPS[@]}"; do
  if [ "$phase" = repository ] && [ "$(prov_github_reach "$slug")" = none ]; then
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" first_repository "$slug"
    continue
  fi
  if ! prov_github_runs "$slug"; then
    prov_pass "$slug" ""
    continue
  fi
  prov_app_envs "$slug"
  ready=true
  lz=()
  for e in "${PROV_APP_ENVS[@]}"; do
    if [ "$phase" = repository ]; then
      if ! prov_lz_ok "$slug" "$e"; then
        prov_skip "$slug" "its landing zone in $e is not ok"
        ready=false
        break
      fi
      lz_file="$(prov_entry_dir "$slug" "$e")/lz-outputs/$slug.$e.json"
      if [ ! -f "$lz_file" ]; then
        prov_skip "$slug" "no landing-zone outputs of $e (the delivery identity of its GitHub environment)"
        ready=false
        break
      fi
      lz+=(--lz-outputs "$slug.$e=$lz_file")
    else
      if ! prov_post_ok "$slug" "$e"; then
        prov_skip "$slug" "its releases in $e are not ok"
        ready=false
        break
      fi
      if prov_unit_runs "$slug" "$e" federation && ! prov_status_ok "$(prov_status_path "$SAF_IN/azure_post_$e/federation" "$slug" "$e")"; then
        prov_skip "$slug" "its delivery identity's credentials in $e are not ok"
        ready=false
        break
      fi
    fi
  done
  if [ "$ready" != true ]; then continue; fi
  if [ "$phase" = delivery ] && ! prov_status_ok "$(prov_status_path "$SAF_IN/github_repository" "$slug")"; then
    prov_skip "$slug" "its phase repository is not ok in this run"
    continue
  fi
  args+=(--app "$(prov_app_file "$slug")" "${lz[@]}")
  called+=("$slug")
done

if [ "${#called[@]}" -gt 0 ]; then
  # Signed in only for a call: a batch of apps that only wait for the first repository calls nothing, and its job
  # doesn't sign in (units.json github.matrices.repository[].signIn, the sign-in step's `if:`).
  prov_automation_login
  saf_bicep_pin_check
  prov_app_keys_vault
  vault="$PROV_APP_KEYS_VAULT"
  saf_info "platform github app apply --phase $phase over ${#called[@]} app(s), as the automation App (its key in $vault)."
  # Exit 0, 3 or 1 by its apps; each app's outcome is read from --output below, so a waiting or failed app stops no other.
  set +e
  saf_cli "${args[@]}" --vault-uri "$vault" --output "$result" 2>&1 | saf_neutralise
  rc="${PIPESTATUS[0]}"
  set -e
  saf_info "platform github app apply --phase $phase: exit $rc."
  for slug in "${called[@]}"; do
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" github_result "$slug"
  done
fi
prov_finish
