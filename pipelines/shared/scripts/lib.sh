# shellcheck shell=bash
# Shared helpers of the pipeline scripts (pipelines/shared/scripts/, which both CI providers run, and the
# Azure DevOps-only ones in pipelines/azure-devops/scripts/). Sourced, never
# executed. Every script runs with `set -euo pipefail`.
#
# Layout (contract): every job checks out core to <workspace>/s/core, platform-config (self) to
# s/config and the app repo to s/app; the workspace is $(Pipeline.Workspace) on Azure DevOps and
# $GITHUB_WORKSPACE on GitHub (ci.sh). Tools are installed by install-tool.sh into
# <tools>/saf/bin ($(Agent.ToolsDirectory), $RUNNER_TOOL_CACHE). Scripts put that directory first on
# PATH themselves: the `task.prependpath` logging command is blocked for steps with
# `settableVariables: none`.
#
# What a script says to the CI system goes through ci.sh (errors, warnings, masks, outputs), never as
# a logging command of its own. Untrusted values (branch names, platform.yaml content, docker and
# Trivy output) never reach a script as a `$(...)` macro; they arrive as environment variables or
# files, and anything printed from them goes through saf_neutralise so the CI system never reads it
# as a command.

set -euo pipefail

# shellcheck source=ci.sh
source "$(dirname "${BASH_SOURCE[0]}")/ci.sh"
saf_ci_detect || exit 1

SAF_WS="${SAF_CI_WORKSPACE:?the CI workspace is not set (PIPELINE_WORKSPACE on Azure DevOps, GITHUB_WORKSPACE on GitHub)}"
SAF_CORE="$SAF_WS/s/core"
SAF_CONFIG="$SAF_WS/s/config"
SAF_APP="$SAF_WS/s/app"
# The folder of the shared scripts and tools, pipelines/shared (core checkout at the pinned tag).
SAF_DELIVERY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SAF_TOOLS_JSON="$SAF_DELIVERY/tools/tools.json"
SAF_CLI="$SAF_CORE/tools/platform-cli/dist/src/cli.js"
SAF_TOOLS_HOME="${SAF_CI_TOOLS:?the CI tools directory is not set (AGENT_TOOLSDIRECTORY, RUNNER_TOOL_CACHE)}/saf"
SAF_BIN="$SAF_TOOLS_HOME/bin"
# Outputs that become pipeline artifacts live under $(Pipeline.Workspace)/saf-out/<artifact>.
SAF_OUT="$SAF_WS/saf-out"
# Scratch space for one job.
SAF_WORK="$SAF_WS/saf-work"
export SAF_WS SAF_CORE SAF_CONFIG SAF_APP SAF_DELIVERY SAF_TOOLS_JSON SAF_CLI SAF_TOOLS_HOME SAF_BIN SAF_OUT SAF_WORK

case ":$PATH:" in
  *":$SAF_BIN:"*) ;;
  *) PATH="$SAF_BIN:$PATH" ;;
esac
export PATH

mkdir -p "$SAF_BIN" "$SAF_OUT" "$SAF_WORK"

# Fixed-text error for the run summary, then exit 1. Never pass untrusted text to this function.
saf_die() {
  saf_ci_error "$*"
  exit 1
}

# Fixed-text warning for the run summary. Never pass untrusted text to this function.
saf_warn() {
  saf_ci_warning "$*"
}

saf_info() {
  printf '%s\n' "$*"
}

# Runs the platform CLI. Its own output is already neutralised (contract).
saf_cli() {
  [ -f "$SAF_CLI" ] || saf_die "platform CLI is not built ($SAF_CLI)"
  node "$SAF_CLI" "$@"
}

# Value from tools.json, e.g. saf_tool_field '.trivyDb.maxAgeHours'.
saf_tool_field() {
  jq -er "$1" "$SAF_TOOLS_JSON"
}

# az must use the pinned, verified bicep (tools.json). AzureCLI@2 runs with its own
# AZURE_CONFIG_DIR, so the setting is made here, inside the task. Used by delivery (deploy.sh,
# preview.sh) and provisioning.
saf_bicep_pin_check() {
  local pin
  pin="$(saf_tool_field '.tools.bicep.version')"
  [ "$(command -v bicep)" = "$SAF_BIN/bicep" ] || saf_die "the pinned bicep is not first on PATH"
  az config set bicep.use_binary_from_path=true bicep.check_version=false --only-show-errors >/dev/null
  bicep --version | grep -Fq "$pin" || saf_die "bicep does not report the pinned version $pin"
  az bicep version --only-show-errors 2>&1 | grep -Fq "$pin" || saf_die "az bicep does not use the pinned bicep $pin"
}

# saf_require_env NAME... : fail when an expected environment variable is missing or empty.
saf_require_env() {
  local name
  for name in "$@"; do
    if [ -z "${!name:-}" ]; then
      saf_die "environment variable $name is not set (template bug)"
    fi
  done
}

# Slug and environment names are checked by `platform pipeline validate-run` in the prepare job;
# scripts re-check the shape before using them in paths or names.
saf_check_names() {
  [[ "${SAF_SLUG:-}" =~ ^[a-z](-?[a-z0-9])+$ ]] || saf_die "SAF_SLUG has an invalid shape"
  if [ -n "${SAF_ENV_NAME:-}" ]; then
    [[ "$SAF_ENV_NAME" =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "SAF_ENV_NAME has an invalid shape"
  fi
}

# saf_extract_oci <image.oci.tar> <empty dir>
# Extracts an OCI image layout tar produced by the (untrusted) build job. Only regular files and
# directories with the OCI layout names are accepted, so the archive can't write outside <dir>
# (no links, no devices, no absolute or `..` paths).
saf_extract_oci() {
  local tar_file="$1" dest="$2" listing line name
  [ -f "$tar_file" ] || saf_die "image archive not found: $tar_file"
  mkdir -p "$dest"
  [ -z "$(ls -A "$dest")" ] || saf_die "OCI extraction target is not empty: $dest"
  listing="$(mktemp)"
  # Member types: the first character of each verbose line (- file, d directory).
  tar --list --verbose --numeric-owner --file "$tar_file" > "$listing"
  while IFS= read -r line; do
    case "${line:0:1}" in
      -|d) ;;
      *) saf_die "image archive contains a link or special file; refusing to extract" ;;
    esac
  done < "$listing"
  # Member names, one per line, checked against the OCI image layout.
  tar --list --file "$tar_file" > "$listing"
  while IFS= read -r name; do
    name="${name#./}"
    name="${name%/}"
    case "$name" in
      ''|oci-layout|index.json|manifest.json|blobs|blobs/sha256) ;;
      blobs/sha256/*)
        [[ "${name#blobs/sha256/}" =~ ^[0-9a-f]{64}$ ]] || saf_die "image archive contains an unexpected blob name"
        ;;
      *) saf_die "image archive contains an unexpected path; only an OCI image layout is accepted" ;;
    esac
  done < "$listing"
  rm -f "$listing"
  tar --extract --no-same-owner --no-same-permissions --file "$tar_file" --directory "$dest"
  if [ ! -f "$dest/oci-layout" ] || [ ! -f "$dest/index.json" ]; then
    saf_die "image archive is not an OCI image layout"
  fi
}

# saf_website_failure <secret | not-ready | content>
# A public website's publish stops for a known reason (ADR-0080, amended 2026-11-30): the reason goes into
# $SAF_OUT/release-result/website-failure.json, which the release-result artifact of the stage carries (live or
# draft, published succeededOrFailed). The portal and `platform deploy status` show it as the website's own check
# (website-secret, website-not-ready, website-content) instead of a deployment's text. Fixed values only.
saf_website_failure() {
  case "${1:-}" in
    secret|not-ready|content) ;;
    *) saf_die "saf_website_failure: the reason must be secret, not-ready or content" ;;
  esac
  mkdir -p "$SAF_OUT/release-result"
  printf '{"schemaVersion": 1, "kind": "website", "reason": "%s"}\n' "$1" > "$SAF_OUT/release-result/website-failure.json"
}

# saf_pack_site <output folder, relative to the app checkout> <website-inputs.json> <site-files.json to write>
# Packs a public website's content (ADR-0080: the folder public/) as $SAF_OUT/site/site.tar: the folder must be
# inside the checkout and not the checkout itself, and hold only plain files and folders (no link, no special
# file); `platform pipeline website-manifest` checks the content rules on it first (web files only, plain URL
# paths, the index and 404 documents, the limits); a refusal there is the failure `content`. Sorted, owner 0,
# time 0, so the same files give the same archive. The publish job treats the checkout as data
# (website-publish.sh content).
saf_pack_site() {
  local output="$1" inputs="$2" files="$3" app_real content out="$SAF_OUT/site"
  app_real="$(realpath "$SAF_APP")"
  if [ ! -d "$SAF_APP/$output" ] || [ -L "$SAF_APP/$output" ]; then
    saf_website_failure content
    saf_die "there is no website folder public/ to publish"
  fi
  content="$(realpath "$SAF_APP/$output")"
  case "$content/" in
    "$app_real"/?*/) ;;
    *) saf_website_failure content; saf_die "the website's folder must be inside the repository" ;;
  esac
  if [ -n "$(find "$content" -mindepth 1 \( -type l -o \( ! -type f ! -type d \) \) -print -quit)" ]; then
    saf_website_failure content
    saf_die "the website content holds a link or a special file; publish plain files only"
  fi
  if ! saf_cli pipeline website-manifest --content "$content" --inputs "$inputs" --output "$files"; then
    saf_website_failure content
    saf_die "the website's files can't be published as they are (see above)"
  fi
  mkdir -p "$out"
  rm -f "$out/site.tar"
  tar --create --file "$out/site.tar" --directory "$content" \
    --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 --format=gnu .
  saf_info "Packed the website content: $(jq -r '"\(.count) files, \(.bytes) bytes, \(.contentHash)"' "$files")"
}

# saf_extract_site <site.tar> <empty dir>
# Extracts a public website's content archive (ADR-0080): this run's (website-publish.sh content) or, for a
# redeploy, an earlier run's artifact `site`. Only
# regular files and directories with plain URL path names are accepted (letters, digits and . _ ~ @ +
# - per segment, no segment `..`, nothing absolute; GNU tar lists other bytes escaped, so they fail
# too), so the archive can't write outside <dir>. `platform pipeline website-manifest` and
# `website-verify` then judge the content itself.
saf_extract_site() {
  local tar_file="$1" dest="$2" listing line name
  [ -f "$tar_file" ] || saf_die "site archive not found"
  mkdir -p "$dest"
  [ -z "$(ls -A "$dest")" ] || saf_die "site extraction target is not empty"
  listing="$(mktemp)"
  tar --list --verbose --numeric-owner --file "$tar_file" > "$listing"
  while IFS= read -r line; do
    case "${line:0:1}" in
      -|d) ;;
      *) saf_die "site archive contains a link or special file; refusing to extract" ;;
    esac
  done < "$listing"
  tar --list --file "$tar_file" > "$listing"
  while IFS= read -r name; do
    name="${name#./}"
    name="${name%/}"
    [ -n "$name" ] || continue
    [[ "$name" =~ ^[A-Za-z0-9._~@+-]+(/[A-Za-z0-9._~@+-]+)*$ ]] || saf_die "site archive contains a path that is not a plain URL path"
    case "/$name/" in
      */../*|*/./*) saf_die "site archive contains a relative path segment" ;;
    esac
  done < "$listing"
  rm -f "$listing"
  tar --extract --no-same-owner --no-same-permissions --file "$tar_file" --directory "$dest"
}
