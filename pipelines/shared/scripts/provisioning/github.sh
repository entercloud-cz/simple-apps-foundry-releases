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
#   An app whose unit github doesn't run while a federation of it does (units.json apps.<slug>.github.ids, ADR-0092
#   section 1: held for the app's upgrade, or unchanged) gets the unit's read-only part alone, github_ids: one call over
#   the batch's such apps, `platform github app plan --action ids --phase repository` (the repository row, read with a
#   metadata-only token; no landing zone's outputs, no write), and the same ids/{slug}.json; detail github ids.
#   A decommissioned app whose unit github the plan runs with action delete (ADR-0092 section 4: step 1, again in step 2
#   and on the resumed path) needs no landing zone, ok or not, and no outputs: github_delete, one call over the batch's
#   deletes, `platform github app apply --action delete --phase repository`. Exit 0: done delete-github (record_<env>
#   writes saf-u-github = removed), and detail githubObjects gone when the command read every object gone and wrote
#   nothing (apps[].gone), which the landing zone's record waits for (record.sh lz_record_delete, section 5).
#   A retired app whose unit github the plan runs with action retire, and an active one whose decommissioning was
#   cancelled with action restore (ADR-0092 section 3: the repository's Actions off, or on again; the unit held or
#   unchanged otherwise) needs no landing zone either: github_switch, one call per action over the batch's such apps,
#   `platform github app apply --action retire|restore --phase repository`, which writes the switch alone. Exit 0: detail
#   actions off or on (apps[].actions), which record_<env> reads for the tag saf-u-actions; a restore's entry also goes
#   to ids/{slug}.json, for a federation of the app in this run. An app whose unit applies in Cancel's run (units.json
#   github.restore) gets `--restore <slug>` in the apply's call instead, its switch the call's first row, and the same
#   detail actions on once the command reports it, whatever the apply's later rows did; when the apply can't run here
#   (a landing zone not ok, no outputs), the switch runs alone, as a restore's (Cancel's switch never waits for them).
#   A retire switches only once every group of the app holds a record (ADR-0092 section 3, amendment 2026-12-22): where
#   the plan found a group without saf-u-actions, that environment's azure_<env> of this run must report the record
#   pending written (prov_actions_unrecorded, its status's detail actionsRecord pending); an app without it is skipped
#   (no status, the switch not called; the report shows azure_<env>'s), and the next run plans it again.
#   The phase delivery takes only an app whose phase repository applied (detail github repository).
# SAF_GITHUB_PHASE delivery (job github_delivery, after every level's releases, azure_post_1 to azure_post_4):
#   per app of the batch whose unit github runs, whose phase repository is ok in this run (github_repository) and whose
#   releases are ok in every environment of the app (prov_post_ok, and its federation's status when that ran):
#   `platform github app apply --phase delivery` (the platform data, the seed, the caller at this release, the team's
#   write). Artifact github_delivery-b<n>: status/{slug}.json. A delete and a switch alone have no phase delivery (the
#   plan's batches leave them out).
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
deletes="$SAF_WORK/github-delete.json"
idsread="$SAF_WORK/github-ids.json"
rm -f "$result" "$deletes" "$idsread" "$SAF_WORK/github-retire.json" "$SAF_WORK/github-restore.json"

prov_units_check

# first_repository <slug>: the app waits for the automation App's first repository (B47, ADR-0090 section 6); the portal
# reads detail.reach none from this status and shows the platform roles the command and the step. A decommissioned
# app's delete waits too (ADR-0092 section 4): through such an installation every repository answers 404, so a gone
# repository can't be told from one outside it.
first_repository() {
  prov_detail reach none
  if prov_github_held_delete "$1"; then
    prov_wait "$1: the automation App has no installation with a repository, so the delete of its GitHub objects can't tell its repository from a gone one: an organisation owner selects its repository on the installation's page, or, if it is gone, any repository of the instance; the next run goes on"
  fi
  prov_wait "$1: the automation App has no installation with a repository yet: an organisation owner creates the first one (instance.sh github repository <slug> --apply) and installs the App on it; the next run goes on"
}

# github_result <slug>: the app's outcome, from the command's --output (apps[].exit, as the CLI decided it).
github_result() {
  local slug="$1" code
  [ -s "$result" ] || saf_die "platform github app gave no result for $slug"
  code="$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .exit' "$result")"
  prov_detail github "$phase"
  # ADR-0092 section 3: Cancel's switch beside the apply (--restore), its row first: reported once done, whatever the
  # apply's later rows did (a row that waits or fails never holds it).
  if [ "$phase" = repository ] && prov_github_restore "$slug" \
    && [ "$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .actions // ""' "$result")" = on ]; then
    prov_detail actions on
  fi
  case "$code" in
    0)
      if [ "$phase" = repository ]; then
        # The app's entry as the command wrote it: the unit federation checks its slug, repository and IDs
        # (repositoryIdsOf), so nothing is taken from here that the CLI didn't write.
        jq -c --arg s "$slug" '.apps[] | select(.slug == $s)' "$result" > "$out/ids/$slug.json"
        if prov_github_restore "$slug"; then
          [ "$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .actions // ""' "$result")" = on ] \
            || saf_die "$slug: platform github app didn't report its repository's Actions on"
        fi
      fi
      ;;
    3) prov_wait "$slug: its GitHub objects are waiting (the rows above say for what); the next run goes on" ;;
    1) saf_die "$slug: a GitHub object is blocked or failed (the rows above say which)" ;;
    *) saf_die "platform github app gave no result for $slug" ;;
  esac
}

# github_read <slug>: the read-only part's outcome, from github_ids's --output (apps[].exit, as the CLI decided it).
github_read() {
  local slug="$1" code
  [ -s "$idsread" ] || saf_die "platform github app gave no result for $slug"
  code="$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .exit' "$idsread")"
  prov_detail github ids
  case "$code" in
    0) jq -c --arg s "$slug" '.apps[] | select(.slug == $s)' "$idsread" > "$out/ids/$slug.json" ;;
    3) prov_wait "$slug: its repository's IDs are waiting (the rows above say for what), and so is its federation; the next run goes on" ;;
    1) saf_die "$slug: its repository is blocked (the rows above say why), so its IDs aren't read and its federation waits" ;;
    *) saf_die "platform github app gave no result for $slug" ;;
  esac
}

# github_ids <slug>...: the read-only part of the unit github of the batch's apps whose federation runs while their unit
# github doesn't (ADR-0092 section 1), one call over them, as the automation App (signed in by the caller). It reads the
# repository's IDs and writes nothing (`app plan`): no write of GitHub's budget, the unit's tags kept.
github_ids() {
  local slug rc
  local -a iargs=(github app plan --action ids --phase repository --instance "$SAF_INSTANCE")
  for slug in "$@"; do
    prov_github_ids "$slug" || saf_die "$slug: the plan runs no read-only part of its unit github"
    iargs+=(--app "$(prov_app_file "$slug")")
  done
  saf_info "platform github app plan --action ids over $# app(s), as the automation App (its key in $vault): the repositories' IDs for their federation, no write."
  set +e
  saf_cli "${iargs[@]}" --vault-uri "$vault" --output "$idsread" 2>&1 | saf_neutralise
  rc="${PIPESTATUS[0]}"
  set -e
  saf_info "platform github app plan --action ids: exit $rc."
  for slug in "$@"; do
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" github_read "$slug"
  done
}

# github_removed <slug>: a delete's outcome, from github_delete's --output (apps[].exit and apps[].gone, as the CLI
# decided them).
github_removed() {
  local slug="$1" code
  [ -s "$deletes" ] || saf_die "platform github app gave no result for $slug"
  code="$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .exit' "$deletes")"
  prov_detail github delete
  case "$code" in
    0)
      prov_done delete-github
      if [ "$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .gone == true' "$deletes")" = true ]; then
        prov_detail githubObjects gone
      fi
      ;;
    3) prov_wait "$slug: the delete of its GitHub objects is waiting (the rows above say for what); the next run goes on" ;;
    1) saf_die "$slug: the delete of a GitHub object is blocked or failed (the rows above say which)" ;;
    *) saf_die "platform github app gave no result for $slug" ;;
  esac
}

# github_delete <slug>...: the delete of the batch's decommissioned apps (ADR-0092 section 4), one call over them, as
# the automation App (signed in by the caller). Each app again only when the plan runs its unit github with action
# delete. No landing zone's outputs: every name of the delete comes from naming.
github_delete() {
  local slug rc
  local -a dargs=(github app apply --action delete --phase repository --instance "$SAF_INSTANCE")
  for slug in "$@"; do
    prov_github_runs "$slug" || saf_die "$slug: the plan doesn't run its unit github"
    [ "$(prov_github_action "$slug")" = delete ] || saf_die "$slug: the plan's unit github doesn't delete"
    dargs+=(--app "$(prov_app_file "$slug")")
  done
  saf_info "platform github app apply --action delete over $# app(s), as the automation App (its key in $vault)."
  set +e
  saf_cli "${dargs[@]}" --vault-uri "$vault" --output "$deletes" 2>&1 | saf_neutralise
  rc="${PIPESTATUS[0]}"
  set -e
  saf_info "platform github app apply --action delete: exit $rc."
  for slug in "$@"; do
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" github_removed "$slug"
  done
}

# github_switched <retire|restore> <slug>: a switch's outcome, from github_switch's --output (apps[].exit and
# apps[].actions, as the CLI decided them): exit 0 with the repository's Actions as the action leaves them, detail
# actions off (retire) or on (restore), which record_<env> reads for saf-u-actions; a restore's entry with IDs also goes
# to ids/{slug}.json, for a federation of the app in this run.
github_switched() {
  local action="$1" slug="$2" file="$SAF_WORK/github-$1.json" code want=off
  if [ "$action" = restore ]; then want=on; fi
  [ -s "$file" ] || saf_die "platform github app gave no result for $slug"
  code="$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .exit' "$file")"
  prov_detail github "$action"
  case "$code" in
    0)
      [ "$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .actions // ""' "$file")" = "$want" ] \
        || saf_die "$slug: platform github app didn't report its repository's Actions $want"
      prov_detail actions "$want"
      if [ "$action" = restore ] && [ "$(jq -r --arg s "$slug" '.apps[] | select(.slug == $s) | .ids != null' "$file")" = true ]; then
        jq -c --arg s "$slug" '.apps[] | select(.slug == $s)' "$file" > "$out/ids/$slug.json"
      fi
      ;;
    3) prov_wait "$slug: the switch of its repository's Actions is waiting (the rows above say for what); the next run goes on" ;;
    1) saf_die "$slug: the switch of its repository's Actions is blocked or failed (the rows above say why)" ;;
    *) saf_die "platform github app gave no result for $slug" ;;
  esac
}

# github_switch <retire|restore> <slug>...: the Actions switch of the batch's apps (ADR-0092 section 3), one call over
# them, as the automation App (signed in by the caller): retire switches a retired app's repository's Actions off,
# restore a cancelled one's on again; nothing else is written. Each app again only when the plan runs its unit github
# with that action, or, for restore, applies it in a Cancel's run (github.restore) while the apply can't run here. No
# landing zone's outputs: the repository's name comes from naming.
github_switch() {
  local action="$1" slug rc
  shift
  case "$action" in
    retire | restore) ;;
    *) saf_die "github_switch: unknown action" ;;
  esac
  local -a sargs=(github app apply --action "$action" --phase repository --instance "$SAF_INSTANCE")
  for slug in "$@"; do
    prov_github_runs "$slug" || saf_die "$slug: the plan doesn't run its unit github"
    { [ "$(prov_github_action "$slug")" = "$action" ] || { [ "$action" = restore ] && prov_github_restore "$slug"; }; } \
      || saf_die "$slug: the plan's unit github doesn't $action"
    # ADR-0092 amendment 2026-12-22: Actions go off only once every group of the app holds a record (pending or off).
    [ "$action" = restore ] || [ -z "$(prov_actions_unrecorded "$slug")" ] \
      || saf_die "$slug: a group of the app holds no record of its repository's Actions (saf-u-actions pending); the switch waits"
    sargs+=(--app "$(prov_app_file "$slug")")
  done
  saf_info "platform github app apply --action $action over $# app(s), as the automation App (its key in $vault): the repositories' Actions alone."
  set +e
  saf_cli "${sargs[@]}" --vault-uri "$vault" --output "$SAF_WORK/github-$action.json" 2>&1 | saf_neutralise
  rc="${PIPESTATUS[0]}"
  set -e
  saf_info "platform github app apply --action $action: exit $rc."
  for slug in "$@"; do
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" github_switched "$action" "$slug"
  done
}

# Every app of the batch, in no environment: the unit github is the app's (SC2119: the optional argument is an
# environment, not this script's).
# shellcheck disable=SC2119
prov_plan_apps
saf_info "The unit github, phase $phase, batch $SAF_BATCH: ${#PROV_APPS[@]} app(s)."
args=(github app apply --phase "$phase" --instance "$SAF_INSTANCE")
called=()
deleting=()
reading=()
retiring=()
restoring=()
for slug in "${PROV_APPS[@]}"; do
  if [ "$phase" = repository ] && [ "$(prov_github_reach "$slug")" = none ]; then
    prov_run_app "$(prov_status_path "$out" "$slug")" "$slug" "" first_repository "$slug"
    continue
  fi
  # ADR-0092 section 3: the Actions switch alone, in the phase repository alone, whatever the app's landing zones.
  case "$(prov_github_action "$slug")" in
    retire)
      if [ "$phase" != repository ]; then
        prov_pass "$slug" ""
        continue
      fi
      # ADR-0092 amendment 2026-12-22: the record pending first, in every group that had none.
      unrecorded="$(prov_actions_unrecorded "$slug")"
      if [ -n "$unrecorded" ]; then
        prov_skip "$slug" "azure_$unrecorded didn't write the record pending of its repository's Actions (saf-u-actions); they stay on, and the next run switches them once it is written"
      else
        retiring+=("$slug")
      fi
      continue
      ;;
    restore)
      if [ "$phase" = repository ]; then restoring+=("$slug"); else prov_pass "$slug" ""; fi
      continue
      ;;
  esac
  # ADR-0092 section 1: the read-only part for the app's federation, in the phase repository alone.
  if [ "$phase" = repository ] && prov_github_ids "$slug"; then
    reading+=("$slug")
    continue
  fi
  if ! prov_github_runs "$slug"; then
    prov_pass "$slug" ""
    continue
  fi
  # ADR-0092 section 4: a decommissioned app's delete, in the phase repository alone, whatever its landing zones.
  if [ "$(prov_github_action "$slug")" = delete ]; then
    if [ "$phase" = repository ]; then deleting+=("$slug"); else prov_pass "$slug" ""; fi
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
  if [ "$ready" != true ]; then
    # ADR-0092 section 3: Cancel's switch never waits for the apply's landing zones: it runs alone.
    if [ "$phase" = repository ] && prov_github_restore "$slug"; then
      saf_info "  $slug: Cancel's switch of its repository's Actions runs alone (ADR-0092 section 3)."
      restoring+=("$slug")
    fi
    continue
  fi
  # The phase repository's apply ok in this run (detail github repository): a switch alone there is no apply.
  if [ "$phase" = delivery ] && { ! prov_status_ok "$(prov_status_path "$SAF_IN/github_repository" "$slug")" \
    || [ "$(jq -r '.detail.github // ""' "$(prov_status_path "$SAF_IN/github_repository" "$slug")")" != repository ]; }; then
    prov_skip "$slug" "its phase repository is not ok in this run"
    continue
  fi
  args+=(--app "$(prov_app_file "$slug")" "${lz[@]}")
  # ADR-0092 section 3: Cancel's switch in the apply's call.
  if [ "$phase" = repository ] && prov_github_restore "$slug"; then args+=(--restore "$slug"); fi
  called+=("$slug")
done

if [ "${#called[@]}" -gt 0 ] || [ "${#deleting[@]}" -gt 0 ] || [ "${#reading[@]}" -gt 0 ] || [ "${#retiring[@]}" -gt 0 ] || [ "${#restoring[@]}" -gt 0 ]; then
  # Signed in only for a call: a batch of apps that only wait for the first repository calls nothing, and its job
  # doesn't sign in (units.json github.matrices.repository[].signIn, the sign-in step's `if:`).
  prov_automation_login
  saf_bicep_pin_check
  prov_app_keys_vault
  vault="$PROV_APP_KEYS_VAULT"
fi
if [ "${#called[@]}" -gt 0 ]; then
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
if [ "${#deleting[@]}" -gt 0 ]; then github_delete "${deleting[@]}"; fi
if [ "${#reading[@]}" -gt 0 ]; then github_ids "${reading[@]}"; fi
if [ "${#retiring[@]}" -gt 0 ]; then github_switch retire "${retiring[@]}"; fi
if [ "${#restoring[@]}" -gt 0 ]; then github_switch restore "${restoring[@]}"; fi
prov_finish
