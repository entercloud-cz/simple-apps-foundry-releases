#!/usr/bin/env bash
# decide.sh — stage `plan`, job `plan`, step `decide` of the platform pipeline (ADR-0043; no
# credentials). Sets the output variable `changed` from changed.txt, which plan.sh writes: true only
# when the deployment platform-{prefix}-{env} is new or not up to date. A missing or unexpected file
# means false, so the deploy stage (and its approval) runs only on a planned change.
# Read as dependencies.plan.outputs['plan.decide.changed'].

set -euo pipefail

# The CI shim only: this step reads one file and sets one output.
# shellcheck source=../ci.sh
source "$(dirname "${BASH_SOURCE[0]}")/../ci.sh"
saf_ci_detect || exit 1

file="${SAF_CI_WORKSPACE:?the CI workspace is not set}/saf-out/platform_plan/changed.txt"
changed=false
if [ -f "$file" ] && [ "$(head -c 16 "$file" | tr -d '[:space:]')" = true ]; then
  changed=true
fi
echo "changed=$changed"
saf_ci_output changed "$changed"
