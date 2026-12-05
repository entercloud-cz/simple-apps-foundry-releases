# shellcheck shell=bash
# shellcheck disable=SC2034 # CI_ERROR, CI_WARNING, CI_GROUP, CI_ENDGROUP: read by the tests that source this file
# The CI provider a pipeline test runs the scripts under (scripts/ci.sh; ADR-0081 section 4, US16.03):
# SAF_TEST_CI=azure-devops (the default) or github. Core CI runs check-prov-units.sh, check-prov-scale.sh
# and check-website-delivery.sh under both. Sourced by those tests, never executed.
#
# Core CI itself runs on GitHub, so its GITHUB_ACTIONS=true must never reach a script of an Azure DevOps
# run: the tests start scripts with `env -i` and ci_env, or export ci_export's variables.

SAF_TEST_CI="${SAF_TEST_CI:-azure-devops}"
case "$SAF_TEST_CI" in
  azure-devops | github) ;;
  *)
    echo "SAF_TEST_CI must be azure-devops or github" >&2
    exit 2
    ;;
esac

# ci_env <workspace> <tools> <run id> <outputs file>: the runner's own variables, one NAME=value per line
# (for `env -i`). On GitHub, step outputs go to <outputs file> and the step summary next to it.
ci_env() {
  if [ "$SAF_TEST_CI" = github ]; then
    printf '%s\n' GITHUB_ACTIONS=true "GITHUB_WORKSPACE=$1" "RUNNER_TOOL_CACHE=$2" "GITHUB_RUN_ID=$3" GITHUB_RUN_ATTEMPT=1 \
      "GITHUB_OUTPUT=$4" "GITHUB_STEP_SUMMARY=$4.summary.md"
  else
    printf '%s\n' "PIPELINE_WORKSPACE=$1" "AGENT_TOOLSDIRECTORY=$2" "BUILD_BUILDID=$3" SYSTEM_JOBATTEMPT=1
  fi
}

# ci_export <workspace> <tools> <run id> <outputs file>: the same, exported in this shell, after unsetting
# both providers' variables (core CI's own GITHUB_* included).
ci_export() {
  unset TF_BUILD GITHUB_ACTIONS GITHUB_WORKSPACE RUNNER_TOOL_CACHE GITHUB_RUN_ID GITHUB_RUN_ATTEMPT GITHUB_OUTPUT \
    GITHUB_STEP_SUMMARY GITHUB_ENV GITHUB_PATH PIPELINE_WORKSPACE AGENT_TOOLSDIRECTORY BUILD_BUILDID SYSTEM_JOBATTEMPT
  local kv
  while IFS= read -r kv; do
    export "${kv?}"
  done < <(ci_env "$@")
}

# ci_run_var: the variable that holds the run ID (BUILD_BUILDID, GITHUB_RUN_ID).
ci_run_var() {
  if [ "$SAF_TEST_CI" = github ]; then echo GITHUB_RUN_ID; else echo BUILD_BUILDID; fi
}

# ci_outputs <log file> <outputs file>: the outputs the steps set, as `name=value ` words in order.
ci_outputs() {
  if [ "$SAF_TEST_CI" = github ]; then
    if [ -f "$2" ]; then tr '\n' ' ' < "$2"; fi
  else
    grep '^##vso\[task.setvariable' "$1" | sed 's/^##vso\[task.setvariable variable=\([A-Za-z_]*\);isOutput=true\]\(.*\)$/\1=\2/' | tr '\n' ' '
  fi
}

# The start of an annotation line and the group lines of the log, as fixed strings.
if [ "$SAF_TEST_CI" = github ]; then
  CI_ERROR='::error::'
  CI_WARNING='::warning::'
  CI_GROUP='::group::'
  CI_ENDGROUP='::endgroup::'
else
  CI_ERROR='##vso[task.logissue type=error]'
  CI_WARNING='##vso[task.logissue type=warning]'
  CI_GROUP='##[group]'
  CI_ENDGROUP='##[endgroup]'
fi
export SAF_TEST_CI
