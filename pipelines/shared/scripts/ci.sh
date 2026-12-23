# shellcheck shell=bash
# The CI shim (ADR-0081 section 4, US16.03): everything a pipeline script says to the CI system, and
# where it runs, for Azure Pipelines and GitHub Actions. Sourced by lib.sh, and earlier by prov-lib.sh
# and plat-lib.sh (their environment guards report through it) and by report.sh (its EXIT trap warns
# through it); never executed. No other script writes a logging or workflow command (tests/check-templates.py T37).
#
#   saf_ci_detect          sets SAF_CI_PROVIDER, SAF_CI_WORKSPACE, SAF_CI_TOOLS, SAF_RUN_ID and
#                          SAF_RUN_ATTEMPT (Azure DevOps: the job's attempt; GitHub: the run's)
#   saf_ci_error|warning   an annotation of the run (fixed text from checked values only)
#   saf_ci_line            the same line on stdout, for a caller that prints it itself (prov_say)
#   saf_ci_mask            hides a secret in the rest of the run's log
#   saf_ci_output          an output of this step for later jobs
#   saf_ci_variable        a variable for the later steps of this job
#   saf_ci_summary         a Markdown file for the run's summary page
#   saf_ci_group|endgroup  a foldable block of the log; saf_ci_section a heading in it
#   saf_neutralise         untrusted text, made unable to act as a command (a filter)
#
# The provider comes from the runner's own variables: an Azure Pipelines agent sets TF_BUILD=True, a
# GitHub runner sets GITHUB_ACTIONS=true (a workflow can't override GITHUB_* variables). Both at once
# means a variable pretends to be the other provider. A mask in the wrong provider's syntax would
# print the secret in clear, so saf_ci_detect refuses. Neither: a local test, which gets Azure DevOps
# unless it sets GITHUB_ACTIONS=true.

set -euo pipefail

saf_ci_detect() {
  if [ -n "${TF_BUILD:-}" ] && [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '%s\n' "TF_BUILD and GITHUB_ACTIONS are both set; refusing to run (a variable must not set either)" >&2
    return 1
  fi
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    SAF_CI_PROVIDER=github
    SAF_CI_WORKSPACE="${GITHUB_WORKSPACE:-}"
    SAF_CI_TOOLS="${RUNNER_TOOL_CACHE:-}"
    SAF_RUN_ID="${GITHUB_RUN_ID:-}"
    SAF_RUN_ATTEMPT="${GITHUB_RUN_ATTEMPT:-}"
  else
    SAF_CI_PROVIDER=azure-devops
    SAF_CI_WORKSPACE="${PIPELINE_WORKSPACE:-}"
    SAF_CI_TOOLS="${AGENT_TOOLSDIRECTORY:-}"
    SAF_RUN_ID="${BUILD_BUILDID:-}"
    SAF_RUN_ATTEMPT="${SYSTEM_JOBATTEMPT:-}"
  fi
  export SAF_CI_PROVIDER SAF_CI_WORKSPACE SAF_CI_TOOLS SAF_RUN_ID SAF_RUN_ATTEMPT
}

# GitHub reads a workflow command up to the end of its line and decodes %25, %0D and %0A in it, as
# its own toolkit encodes them.
saf_ci_escape() {
  local s="$1"
  s="${s//'%'/%25}"
  s="${s//$'\r'/%0D}"
  s="${s//$'\n'/%0A}"
  printf '%s' "$s"
}

# saf_ci_line error|warning <message>: the annotation line on stdout.
saf_ci_line() {
  case "${SAF_CI_PROVIDER:-}:$1" in
    azure-devops:error | azure-devops:warning) printf '##vso[task.logissue type=%s]%s\n' "$1" "$2" ;;
    github:error | github:warning) printf '::%s::%s\n' "$1" "$(saf_ci_escape "$2")" ;;
    *)
      printf '%s\n' "saf_ci_line: unknown provider or level (run saf_ci_detect first)" >&2
      return 2
      ;;
  esac
}

saf_ci_error() {
  saf_ci_line error "$*"
}

saf_ci_warning() {
  saf_ci_line warning "$*"
}

# saf_ci_mask <secret>: call it right after the secret is read, before any other use.
saf_ci_mask() {
  case "${SAF_CI_PROVIDER:-}" in
    azure-devops) printf '##vso[task.setsecret]%s\n' "$1" ;;
    github) printf '::add-mask::%s\n' "$(saf_ci_escape "$1")" ;;
    *)
      printf '%s\n' "saf_ci_mask: unknown provider (run saf_ci_detect first)" >&2
      return 2
      ;;
  esac
}

# saf_ci_output <name> <value>: Azure DevOps reads it as
# dependencies.<stage>.outputs['<job>.<step>.<name>'], GitHub as steps.<id>.outputs.<name>.
saf_ci_output() {
  saf_ci_set "$1" "$2" output
}

# saf_ci_variable <name> <value>: Azure DevOps reads it as $(<name>) in the later steps of the job,
# GitHub as steps.<id>.outputs.<name>: never through $GITHUB_ENV (ADR-0081 section 4).
saf_ci_variable() {
  saf_ci_set "$1" "$2" variable
}

saf_ci_set() {
  if [[ ! "$1" =~ ^[A-Za-z_][A-Za-z0-9_]{0,99}$ ]] || [[ "$2" == *$'\n'* ]] || [[ "$2" == *$'\r'* ]]; then
    printf '%s\n' "saf_ci_set: a variable name of letters, digits and underscores, and a value of one line" >&2
    return 2
  fi
  case "${SAF_CI_PROVIDER:-}:$3" in
    azure-devops:output) printf '##vso[task.setvariable variable=%s;isOutput=true]%s\n' "$1" "$2" ;;
    azure-devops:variable) printf '##vso[task.setvariable variable=%s]%s\n' "$1" "$2" ;;
    github:output | github:variable)
      [ -n "${GITHUB_OUTPUT:-}" ] || { printf '%s\n' "saf_ci_set: GITHUB_OUTPUT is not set" >&2; return 2; }
      printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"
      ;;
    *)
      printf '%s\n' "saf_ci_set: unknown provider (run saf_ci_detect first)" >&2
      return 2
      ;;
  esac
}

# saf_ci_summary <file>: the file is Markdown the script wrote itself.
saf_ci_summary() {
  case "${SAF_CI_PROVIDER:-}" in
    azure-devops) printf '##vso[task.uploadsummary]%s\n' "$1" ;;
    github)
      [ -n "${GITHUB_STEP_SUMMARY:-}" ] || { printf '%s\n' "saf_ci_summary: GITHUB_STEP_SUMMARY is not set" >&2; return 2; }
      cat -- "$1" >> "$GITHUB_STEP_SUMMARY"
      ;;
    *)
      printf '%s\n' "saf_ci_summary: unknown provider (run saf_ci_detect first)" >&2
      return 2
      ;;
  esac
}

# saf_ci_group <title> ... saf_ci_endgroup: a foldable block of the log.
saf_ci_group() {
  case "${SAF_CI_PROVIDER:-}" in
    github) printf '::group::%s\n' "$(saf_ci_escape "$1")" ;;
    *) printf '##[group]%s\n' "$1" ;;
  esac
}

saf_ci_endgroup() {
  case "${SAF_CI_PROVIDER:-}" in
    github) printf '::endgroup::\n' ;;
    *) printf '##[endgroup]\n' ;;
  esac
}

# saf_ci_section <title>: a heading in the log (GitHub has none: a plain line).
saf_ci_section() {
  case "${SAF_CI_PROVIDER:-}" in
    github) printf '%s\n' "$1" ;;
    *) printf '##[section]%s\n' "$1" ;;
  esac
}

# Puts a zero-width space between every two `#`, so Azure DevOps never reads untrusted text as a
# logging or formatting command (the platform CLI's rule: `##vso[` -> `#<ZWSP>#vso[`). GitHub reads
# `::` at the start of a line and the legacy `##[`, so on GitHub every two `:` get one too. Each
# loop replaces one pair at a time until none is left: a plain `s/##/.../g` left `###vso[` as
# `#<ZWSP>##vso[`, still a command.
saf_neutralise() {
  case "${SAF_CI_PROVIDER:-}" in
    github) sed -e ':h' -e 's/##/#\xe2\x80\x8b#/' -e 'th' -e ':c' -e 's/::/:\xe2\x80\x8b:/' -e 'tc' ;;
    *) sed -e ':h' -e 's/##/#\xe2\x80\x8b#/' -e 'th' ;;
  esac
}
