#!/usr/bin/env bash
# entra-changes.sh — the job entra_changes of the provisioning workflow on a GitHub instance (ADR-0090 sections 3, 4 and
# 13; ADR-0050, ADR-0051), named entra_plan, the step whose decision it completes: no credential, no environment, after
# every batch of the job entra_plan. It reads both Entra plans, decide's (units/entra, in the artifact units) and the
# landing zones' (this attempt's finished batches entra_plan-b<n>, read as one: prov_merge_batches), and sets the job
# entra's matrix, its output matrix_entra: units.json github.matrices.entra with each entry's apps narrowed to those with
# a planned change in its environment, an entry without one left out (prov_entra_changes --matrix, the one definition
# entra.sh acts on), every entry's batch number and artifact name kept (the ones units.json lists, which
# prov_merge_batches and report.sh read). So with approvals.entraChanges separate a review is asked only of the
# environments with a change, once per batch of them (at most 50 apps each), and of none when nothing changes; a
# failed or unfinished Entra plan of one app leaves only that app out.
# Azure DevOps decides the same in the stage entra_plan (entra-plan.sh's entra-needed.txt, entra-decide.sh): its stage
# entra runs every app with a change, after one approval.
# Output: matrix_entra ({run, matrix}, one line).

set -euo pipefail
# shellcheck source=prov-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/prov-lib.sh"

PROV_STAGE=entra_plan
provider="$(prov_scm_provider)" || saf_die "could not read instance.yaml scm.provider"
if [ "${SAF_CI_PROVIDER:-}" != github ] || [ "$provider" != github ]; then
  saf_die "entra-changes.sh is a GitHub instance's job entra_changes; Azure DevOps' stage entra runs on entraNeeded"
fi
[ -z "${SAF_BATCH:-}" ] || saf_die "entra-changes.sh runs once per run, never in a batch"
prov_units_check
prov_entra_changes --plan "$SAF_IN/units/entra" --landing "$SAF_IN/entra_plan" --output "$SAF_WORK/entra-changes.json" \
  --matrix "$SAF_WORK/matrix-entra.json"
matrix="$(jq -c . "$SAF_WORK/matrix-entra.json")"
[[ "$matrix" =~ ^\{\"run\":(true|false),\"matrix\":\{\"include\":\[.*\]\}\}$ ]] || saf_die "the job entra's matrix is not {run, matrix}"
# One line of up to 1 MB: the log names its size only (the CLI's line above says what it holds).
echo "matrix_entra: ${#matrix} bytes"
saf_ci_output matrix_entra "$matrix"
