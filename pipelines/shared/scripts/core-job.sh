#!/usr/bin/env bash
# core-job.sh — what every job of core's reusable GitHub workflows does after it has fetched core and checked it
# against the run's commit (ADR-0081 section 4, amended 2026-12-08; US17.36). The fetch itself stays inline in the
# workflow: it is what makes this script trustworthy, so it can't be a script of core (rule W22).
#
#   core-job.sh build <tool>...     the job validate (no credentials): the pinned tools (install-tool.sh), then the
#                                   platform CLI built from this core, packed as saf-out/platform_cli/cli.tgz, and
#                                   the SHA-256 of that file as the step's output cliSha256. It reads nothing of
#                                   platform-config, and the workflow runs it before any step that does (rule W23).
#   core-job.sh install <tool>...   a later job (plan, deploy, with a credential): first the artifact platform_cli
#                                   (in/platform_cli/cli.tgz) against validate's output (SAF_CLI_SHA256), then the
#                                   pinned tools, then that CLI unpacked where the build would have put it.
#   core-job.sh run <script>        platform-config's host environment from `platform instance facts`, then the
#                                   script (one of RUN_SCRIPTS) with SAF_HOST_ENVIRONMENT set; a provisioning script
#                                   also with SAF_ENVIRONMENTS_JSON, the environment list `platform pipeline
#                                   provisioning-names` gives (what Azure DevOps' templates pass as their parameter).
#   core-job.sh view                a website's or an app's job, which has no checkout of platform-config:
#                                   `platform pipeline config-view` writes s/config from the view (env SAF_PLATFORM,
#                                   SAF_PLATFORM_SHA256, ADR-0090 section 8). s/config held only the core.json the job
#                                   wrote for its fetch of core, which goes first: config-view writes into a new folder.
#   core-job.sh names               an app's job build, which runs the app's Dockerfile and never reads the view
#                                   (ADR-0090 section 8; rule W34): `platform pipeline config-view --environment-names`
#                                   writes s/config/instance.yaml with only the instance's environment names, from the
#                                   job check's output (env SAF_ENVIRONMENT_NAMES). SAF_PLATFORM set stops it.
#
# The CLI is built once per run, in the job without credentials, and the jobs with credentials run no npm. What they
# run is byte for byte what validate built from the checked core, or nothing: validate fixes the digest in a step
# that ends before anything reads platform-config's data, and a step's output can't be changed by a later step.
# Env (install): SAF_CLI_SHA256.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# node and bash run here in jobs that hold a credential: nothing in the environment may trace them or inject code (as
# plat_env_guard and prov_env_guard refuse it).
for v in SHELLOPTS BASHOPTS BASH_ENV ENV PS4 BASH_XTRACEFD NODE_OPTIONS; do
  if printenv "$v" > /dev/null; then
    saf_die "$v is set in the environment of core-job.sh; refusing to run"
  fi
done

# The scripts `run` may start, relative to this folder: the platform workflow's and the provisioning workflow's
# (ADR-0090 section 1), Entra's included (section 4).
RUN_SCRIPTS=(platform/validate.sh platform/plan.sh platform/deploy.sh
  provisioning/validate.sh provisioning/plan.sh provisioning/plan-github.sh provisioning/decide.sh provisioning/github.sh
  provisioning/azure.sh provisioning/entra-plan.sh provisioning/entra-changes.sh provisioning/entra.sh
  provisioning/azure-post.sh provisioning/registry.sh provisioning/record.sh provisioning/report.sh)
CLI_DIR="$SAF_CORE/tools/platform-cli"
CLI_PACK="$SAF_OUT/platform_cli/cli.tgz"
CLI_IN="$SAF_WS/in/platform_cli/cli.tgz"

usage() {
  saf_die "usage: core-job.sh build <tool>... | install <tool>... | run <script> | view | names"
}

tools() {
  [ "$#" -ge 1 ] || usage
  bash "$SAF_DELIVERY/scripts/install-tool.sh" "$@"
}

# The CLI from this core: lockfile install without lifecycle scripts, tsc, then packed with its runtime dependencies
# (the build-time ones and the compiled tests stay behind, as provisioning's validate.sh packs it).
cli_build() {
  local digest
  (
    cd "$CLI_DIR"
    node --version
    npm ci --ignore-scripts --omit=optional --no-audit --no-fund
    npm run build
  )
  node "$SAF_CLI" --version
  mkdir -p "$(dirname "$CLI_PACK")"
  tar -czf "$CLI_PACK" -C "$CLI_DIR" --exclude=node_modules/typescript --exclude=node_modules/@types \
    --exclude=node_modules/.bin --exclude=dist/test package.json dist node_modules
  digest="$(sha256sum "$CLI_PACK" | cut -d' ' -f1)"
  [[ $digest =~ ^[0-9a-f]{64}$ ]] || saf_die "no SHA-256 of the packed platform CLI"
  saf_info "Platform CLI packed for the later jobs: $(du -k "$CLI_PACK" | cut -f1) KiB, sha256 $digest."
  saf_ci_output cliSha256 "$digest"
}

# The CLI validate built, only when the file is the one whose digest validate gave. The check comes first, before the
# tools are installed and before anything is unpacked, so nothing of another file is ever extracted or run.
cli_check() {
  local digest
  [[ ${SAF_CLI_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || saf_die "no SHA-256 of the platform CLI from the job validate (SAF_CLI_SHA256)"
  if [ ! -f "$CLI_IN" ] || [ -L "$CLI_IN" ]; then
    saf_die "the artifact platform_cli has no cli.tgz (the job validate packs it)"
  fi
  digest="$(sha256sum "$CLI_IN" | cut -d' ' -f1)"
  [ "$digest" = "$SAF_CLI_SHA256" ] || saf_die "the artifact platform_cli is not the CLI the job validate built (its SHA-256 differs)"
  if [ -e "$CLI_DIR/dist" ] || [ -e "$CLI_DIR/node_modules" ]; then
    saf_die "a platform CLI is there already: this job takes it only from validate's artifact"
  fi
}

cli_unpack() {
  tar -xzf "$CLI_IN" -C "$CLI_DIR" --no-same-owner --no-same-permissions
  node "$SAF_CLI" --version
}

run_script() {
  local script="$1" known=false s host names environments
  for s in "${RUN_SCRIPTS[@]}"; do
    [ "$s" = "$script" ] && known=true
  done
  [ "$known" = true ] || saf_die "core-job.sh run takes one of: ${RUN_SCRIPTS[*]}"
  host="$(saf_cli instance facts --instance "$SAF_CONFIG/instance.yaml" | sed -n 's/^hostEnvironment=//p')"
  [[ $host =~ ^[a-z][a-z0-9]{1,7}$ ]] || saf_die "platform instance facts named no host environment"
  if [[ $script == provisioning/* ]]; then
    names="$(mktemp)"
    saf_cli pipeline provisioning-names --instance "$SAF_CONFIG/instance.yaml" --output "$names" > /dev/null
    environments="$(jq -ce '.environments' "$names")" || saf_die "platform pipeline provisioning-names gave no environment list"
    rm -f "$names"
    SAF_ENVIRONMENTS_JSON="$environments" SAF_HOST_ENVIRONMENT="$host" exec bash "$SAF_DELIVERY/scripts/$script"
  fi
  SAF_HOST_ENVIRONMENT="$host" exec bash "$SAF_DELIVERY/scripts/$script"
}

# The view's configuration (ADR-0090 section 8): s/config held only pipelines/inputs/core.json, which the job wrote for
# its fetch of core (the fetch reads the releases repository there, as in platform-config). Anything else there stops it.
config_clear() {
  rm -f "$SAF_CONFIG/pipelines/inputs/core.json"
  rmdir "$SAF_CONFIG/pipelines/inputs" "$SAF_CONFIG/pipelines" "$SAF_CONFIG" 2> /dev/null \
    || saf_die "s/config holds more than the fetch's pipelines/inputs/core.json: the view's configuration goes into a new folder only"
}

config_view() {
  config_clear
  saf_cli pipeline config-view --config-dir "$SAF_CONFIG"
}

# The build's configuration: the instance's environment names only, never the view (the build runs the app's code).
config_names() {
  if printenv SAF_PLATFORM > /dev/null || printenv SAF_PLATFORM_SHA256 > /dev/null; then
    saf_die "the job build never reads the platform data of the repository (SAF_PLATFORM is set)"
  fi
  [ -n "${SAF_ENVIRONMENT_NAMES:-}" ] || saf_die "no environment names from the job check (SAF_ENVIRONMENT_NAMES)"
  config_clear
  saf_cli pipeline config-view --config-dir "$SAF_CONFIG" --environment-names "$SAF_ENVIRONMENT_NAMES"
}

[ "$#" -ge 1 ] || usage
command="$1"
shift
case "$command" in
  build)
    tools "$@"
    cli_build
    ;;
  install)
    [ "$#" -ge 1 ] || usage
    cli_check
    tools "$@"
    cli_unpack
    ;;
  run)
    [ "$#" -eq 1 ] || usage
    run_script "$1"
    ;;
  view)
    [ "$#" -eq 0 ] || usage
    config_view
    ;;
  names)
    [ "$#" -eq 0 ] || usage
    config_names
    ;;
  *) usage ;;
esac
