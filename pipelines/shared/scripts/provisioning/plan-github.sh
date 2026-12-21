#!/usr/bin/env bash
# plan-github.sh — the provisioning workflow of a GitHub instance, job plan_github (ADR-0090 sections 4, 6 and 16;
# US16.12): the plan's read of GitHub, read-only. The job's own token (GH_TOKEN, the run's github.token with actions:
# read) reads the last hour's runs; the automation App reads its installation, from the GitHub environment github,
# signed in as the App's signer id-{prefix}-github-automation of the portal host (prov_automation_login), whose role on
# the App keys vault signs the App's JWT. No other Azure call.
#
# The last hour's provisioning runs, for GitHub's write budget (ADR-0090 section 16; the contract of
# src/github/budget.ts), into saf-out/last_hour, the artifact last_hour, which the job decide reads as in/last_hour
# (decide.sh: plan-units --last-hour, --run-id):
#   runs.json        one page (per_page 100) of GitHub's list of the provisioning workflow's runs (GET /repos/{owner}/
#                    {repo}/actions/workflows/<the caller's file>/runs, every branch and event), this run among them:
#                    it is in progress while this job runs, and plan-units refuses a list that doesn't name it
#   <id>/units.json  for each run `platform provisioning budget-runs` names: its artifact units, downloaded, when
#                    GitHub lists exactly one
#   <id>/none        instead, an empty file, when GitHub lists no artifact units for that run
#   (neither)        when GitHub lists more than one (one per attempt of a re-run, Verify in sandbox: GH-31): no one
#                    of them stands for all the run's writes, so plan-units counts the run in full (fail closed)
# The CLI decides which runs count and what each one spends (budget-runs here, plan-units in decide); bash only
# fetches, one gh call each (ADR-0088). budget-runs reads this job's clock and plan-units decide's, a little later:
# a run that counts there counts here too, so every directory plan-units reads is here.
#
# The automation App's installation (ADR-0090 section 6), into the same artifact (readLastHour reads only the runs'
# folders and runs.json):
#   installation.json  `platform github app reach`: {state: ok|none|forbidden, detail, repositories}, GET
#                      /app/installations and GET /installation/repositories as the App, its JWT signed with its key in
#                      the App keys vault (naming.bicep, prov_app_keys_vault). decide passes it to plan-units
#                      --installation, which holds every unit github that would run when the App reaches no repository
#                      (none: the first repository, B47, the phase repository writes each app's status waiting) or may
#                      not read its installation (forbidden). The command fails (exit 1) on anything else, and so does
#                      this job: decide then doesn't run, and no unit job either.
#
# GitHub's own host: the run's (GITHUB_SERVER_URL), as gh reads it from GH_HOST.
# Verify in sandbox: GH-31 (the list names the run in progress; an artifact uploaded by a run in progress can be
# downloaded; what a re-run attempt's artifacts are; gh on a GHE.com host).
# Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SERVER_URL (the runner's), SAF_SERVICE_CONNECTION (the signer's credential,
# provisioning-names .automation.credential), SAF_HOST_ENVIRONMENT (core-job.sh).

set -euo pipefail
# shellcheck source=prov-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/prov-lib.sh"

saf_require_env GH_TOKEN GITHUB_REPOSITORY GITHUB_SERVER_URL SAF_SERVICE_CONNECTION SAF_HOST_ENVIRONMENT
[ "$SAF_CI_PROVIDER" = github ] || saf_die "plan-github.sh is the job plan_github of the provisioning workflow on GitHub"
[[ "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ ]] || saf_die "GITHUB_REPOSITORY names no repository"
[[ "$GITHUB_SERVER_URL" =~ ^https://([A-Za-z0-9.-]{1,200})$ ]] || saf_die "GITHUB_SERVER_URL names no GitHub host"
export GH_HOST="${BASH_REMATCH[1]}"
out="$SAF_OUT/last_hour"
rm -rf "$out"
mkdir -p "$out" "$SAF_WORK"

names="$SAF_WORK/provisioning-names.json"
saf_cli pipeline provisioning-names --instance "$SAF_INSTANCE" --output "$names" > /dev/null
workflow="$(jq -er '.workflow' "$names")"
workflow="${workflow##*/}"
[[ "$workflow" =~ ^[A-Za-z0-9._-]{1,100}\.yml$ ]] || saf_die "platform pipeline provisioning-names gave no workflow file"

gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs" -f per_page=100 > "$out/runs.json"
saf_cli provisioning budget-runs --runs "$out/runs.json" > "$SAF_WORK/budget-runs.txt"
read_runs=0
while IFS= read -r id; do
  [[ "$id" =~ ^[1-9][0-9]{0,15}$ ]] || saf_die "platform provisioning budget-runs named no run ID"
  mkdir -p "$out/$id"
  listed="$(gh api --method GET "repos/$GITHUB_REPOSITORY/actions/runs/$id/artifacts" -f name=units -f per_page=100 --jq '.total_count')"
  [[ "$listed" =~ ^[0-9]{1,6}$ ]] || saf_die "GitHub gave no count of the artifacts units of run $id"
  if [ "$listed" = 0 ]; then
    : > "$out/$id/none"
  elif [ "$listed" = 1 ]; then
    gh run download "$id" --repo "$GITHUB_REPOSITORY" --name units --dir "$out/$id"
  else
    saf_info "Run $id has $listed artifacts units (attempts of a re-run): read neither, it counts the full budget."
  fi
  read_runs=$((read_runs + 1))
done < "$SAF_WORK/budget-runs.txt"
saf_info "GitHub's write budget: the plans of $read_runs provisioning run(s) of the last hour read (decide subtracts what they admitted)."

# The automation App's installation, as the App (ADR-0090 section 6). Its JWT is signed in the App keys vault of the
# portal host, as the signer this job signed in as.
prov_automation_login
saf_bicep_pin_check
prov_app_keys_vault
vault="$PROV_APP_KEYS_VAULT"
saf_cli github app reach --instance "$SAF_INSTANCE" --vault-uri "$vault" --output "$out/installation.json" 2>&1 | saf_neutralise
[ -s "$out/installation.json" ] || saf_die "platform github app reach wrote no installation.json"
