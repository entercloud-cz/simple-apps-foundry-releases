#!/usr/bin/env bash
# website-check.sh — `platform check --strict` on a public website's checkout (ADR-0080, amended 2026-11-29 and
# 2026-11-30), in the trusted publish job `release`, where the checkout is data and nothing of it runs: the website
# rules (the folder public/, its index and 404 documents, web files only, the retired website.build), the secret
# scan with the platform-owned allowlist and forbidden files (50 MB a file); the agent files only warn. No
# Dockerfile, docs, access policy or image: a website has none.
# The allowlist is platform-config's apps/{slug}/secrets-allowlist.json (an empty one when there is none),
# never the website repository's. SARIF goes to the artifact CodeAnalysisLogs-build, where the portal reads
# the failed checks, as for an app. The step runs with `target.commands: restricted`.
# Env: SAF_SLUG.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

saf_require_env SAF_SLUG
saf_check_names
[ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"

allowlist="$SAF_WORK/secrets-allowlist.json"
src="$SAF_CONFIG/apps/$SAF_SLUG/secrets-allowlist.json"
if [ -f "$src" ] && [ ! -L "$src" ]; then
  jq -e 'type == "object" and (.entries | type == "array")' "$src" >/dev/null \
    || saf_die "apps/$SAF_SLUG/secrets-allowlist.json in platform-config is not a valid allowlist"
  cp "$src" "$allowlist"
else
  printf '{"version":1,"entries":[]}\n' > "$allowlist"
fi

mkdir -p "$SAF_OUT/CodeAnalysisLogs"
saf_cli check "$SAF_APP" --strict \
  --allowlist "$allowlist" \
  --format sarif --output "$SAF_OUT/CodeAnalysisLogs/platform-check.sarif"
