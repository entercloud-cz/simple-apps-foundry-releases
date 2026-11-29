#!/usr/bin/env bash
# website-check.sh — website verify stage, job `build` (UNTRUSTED: runs next to the website's code).
# `platform check --strict` on the website checkout with the website rules (platform.yaml kind website:
# no Dockerfile or access policy; the index document, web files only, no secrets; ADR-0080), the secret
# scan with the platform-owned allowlist from the `platform-inputs` artifact, forbidden files, docs and
# agent files. No image: a website runs no container. SARIF goes to the artifact CodeAnalysisLogs-build,
# where the portal reads the failed checks, as for an app.
# The step runs with `target: { commands: restricted, settableVariables: none }`.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

allowlist="$SAF_WS/platform-inputs/secrets-allowlist.json"
[ -f "$allowlist" ] || saf_die "artifact platform-inputs is missing secrets-allowlist.json"
[ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"

mkdir -p "$SAF_OUT/CodeAnalysisLogs"
saf_cli check "$SAF_APP" --strict \
  --allowlist "$allowlist" \
  --format sarif --output "$SAF_OUT/CodeAnalysisLogs/platform-check.sarif"
