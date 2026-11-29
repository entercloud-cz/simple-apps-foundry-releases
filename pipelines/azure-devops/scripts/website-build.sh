#!/usr/bin/env bash
# website-build.sh — website verify stage, job `build` (UNTRUSTED: may run the website's npm build).
#   1. `platform pipeline website-inputs`: platform.yaml (kind website, website.build, website.output)
#      and apps/{slug}/app.yaml from platform-config (kind website, documents). The scan job repeats it
#      as the authoritative input of the release manifest.
#   2. website.build none: the content is website.output as it is (default public/).
#      website.build npm: `npm ci --ignore-scripts`, then `npm run build` (the only npm calls rule T13
#      allows), and the content is website.output (default dist/).
#   3. The content must be plain files and folders inside the checkout (no link, no special file);
#      `platform pipeline website-manifest` checks it early (web files only, plain URL paths, the
#      index and 404 documents, the limits); the scan job decides.
#   4. Packs it as $(Pipeline.Workspace)/saf-out/site/site.tar (artifact `site`): sorted, owner 0, time 0.
# No Azure credentials exist in this job. The step runs with
# `target: { commands: restricted, settableVariables: none }`, and all build output is neutralised.
# Env: SAF_SLUG.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

saf_require_env SAF_SLUG
saf_check_names
[ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"
app_yaml="$SAF_CONFIG/apps/$SAF_SLUG/app.yaml"
[ -f "$app_yaml" ] || saf_die "platform-config has no app definition for this website"

work="$SAF_WORK/website-build"
out="$SAF_OUT/site"
mkdir -p "$work" "$out"
saf_cli pipeline website-inputs \
  --manifest "$SAF_APP/platform.yaml" \
  --app-dir "$SAF_APP" \
  --app-yaml "$app_yaml" \
  --slug "$SAF_SLUG" \
  --output "$work/website-inputs.json"
build="$(jq -er '.build' "$work/website-inputs.json")"
output="$(jq -er '.output' "$work/website-inputs.json")"

if [ "$build" = npm ]; then
  saf_info "Building the website with npm ci --ignore-scripts and npm run build"
  (cd "$SAF_APP" && npm ci --ignore-scripts --no-audit --no-fund 2>&1) | saf_neutralise
  (cd "$SAF_APP" && npm run build 2>&1) | saf_neutralise
elif [ "$build" != none ]; then
  saf_die "website.build must be none or npm"
fi

app_real="$(realpath "$SAF_APP")"
if [ ! -d "$SAF_APP/$output" ] || [ -L "$SAF_APP/$output" ]; then
  saf_die "the build left no website folder (platform.yaml website.output)"
fi
content="$(realpath "$SAF_APP/$output")"
case "$content/" in
  "$app_real"/?*/) ;;
  *) saf_die "website.output must be a folder inside the repository" ;;
esac
if [ -n "$(find "$content" -mindepth 1 \( -type l -o \( ! -type f ! -type d \) \) -print -quit)" ]; then
  saf_die "the website content holds a link or a special file; publish plain files only"
fi

saf_cli pipeline website-manifest --content "$content" --inputs "$work/website-inputs.json" --output "$work/site-files.json"

rm -f "$out/site.tar"
tar --create --file "$out/site.tar" --directory "$content" \
  --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 --format=gnu .
saf_info "Packed the website content: $(jq -r '"\(.count) files, \(.bytes) bytes, \(.contentHash)"' "$work/site-files.json")"
