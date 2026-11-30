#!/usr/bin/env bash
# website-build.sh — job `build` of a public website that builds with npm (app.yaml and platform.yaml
# website.build npm; ADR-0080, amended 2026-11-29). UNTRUSTED: the website's npm build runs here, and the
# job has no Azure credentials, no environment and no job token.
#   1. `platform pipeline website-inputs --build npm`: platform.yaml (kind website, website.build npm,
#      website.output) and apps/{slug}/app.yaml from platform-config (kind website, website.build npm,
#      documents). The publish job repeats it as the authoritative input of the release manifest.
#   2. `npm ci --ignore-scripts`, then `npm run build` (the only npm calls rule T13 allows); the content is
#      website.output (default dist/).
#   3. The content must be plain files and folders inside the checkout (no link, no special file);
#      `platform pipeline website-manifest` checks it early (web files only, plain URL paths, the index and
#      404 documents, the limits); the publish job decides.
#   4. Packs it as $(Pipeline.Workspace)/saf-out/site/site.tar (artifact `site`): sorted, owner 0, time 0.
# A website with website.build none has no build job: the publish job takes the folder as it is.
# The step runs with `target: { commands: restricted, settableVariables: none }`, and all build output is
# neutralised. Env: SAF_SLUG.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

saf_require_env SAF_SLUG
saf_check_names
[ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"
app_yaml="$SAF_CONFIG/apps/$SAF_SLUG/app.yaml"
[ -f "$app_yaml" ] || saf_die "platform-config has no app definition for this website"

work="$SAF_WORK/website-build"
mkdir -p "$work"
saf_cli pipeline website-inputs \
  --manifest "$SAF_APP/platform.yaml" \
  --app-dir "$SAF_APP" \
  --app-yaml "$app_yaml" \
  --slug "$SAF_SLUG" \
  --build npm \
  --output "$work/website-inputs.json"
output="$(jq -er '.output' "$work/website-inputs.json")"

saf_info "Building the website with npm ci --ignore-scripts and npm run build"
(cd "$SAF_APP" && npm ci --ignore-scripts --no-audit --no-fund 2>&1) | saf_neutralise
(cd "$SAF_APP" && npm run build 2>&1) | saf_neutralise

saf_pack_site "$output" "$work/website-inputs.json" "$work/site-files.json"
