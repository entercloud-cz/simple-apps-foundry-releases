#!/usr/bin/env bash
# shellcheck disable=SC2016 # the code in single quotes runs in the shim's own shell (shim, bash -c), not here
# check-ci-shim.sh — scripts/ci.sh, the CI shim (ADR-0081 section 4, US16.03), under Azure DevOps and
# GitHub: what each function prints or writes, that it refuses both providers at once, and that
# saf_neutralise leaves no command in untrusted text. Offline, no CLI needed.

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ci="$repo/pipelines/azure-devops/scripts/ci.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
pass() { printf 'ok    %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
check() { # check <label> <command...>
  local label="$1"
  shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

# shim <env assignments...> -- <bash code>: runs the code after ci.sh and saf_ci_detect, in a clean
# environment; prints stdout and stderr, and the exit status as the last line.
shim() {
  local -a vars=()
  while [ "$1" != -- ]; do vars+=("$1"); shift; done
  shift
  local rc=0
  env -i PATH="$PATH" "${vars[@]}" bash -c "set -euo pipefail; source '$ci'; saf_ci_detect; $1" 2>&1 || rc=$?
  printf 'rc=%s\n' "$rc"
}
ZW=$'\xe2\x80\x8b'
ado=(TF_BUILD=True PIPELINE_WORKSPACE=/ws AGENT_TOOLSDIRECTORY=/tools BUILD_BUILDID=42 SYSTEM_JOBATTEMPT=2)
gh=(GITHUB_ACTIONS=true GITHUB_WORKSPACE=/gws RUNNER_TOOL_CACHE=/gtools GITHUB_RUN_ID=46532160321 GITHUB_RUN_ATTEMPT=3
  "GITHUB_OUTPUT=$tmp/out" "GITHUB_STEP_SUMMARY=$tmp/summary")

# --- detection -------------------------------------------------------------------------------------
check "detect: Azure DevOps from TF_BUILD, with its workspace, tools, run and attempt" \
  test "$(shim "${ado[@]}" -- 'echo "$SAF_CI_PROVIDER $SAF_CI_WORKSPACE $SAF_CI_TOOLS $SAF_RUN_ID $SAF_RUN_ATTEMPT"')" = \
  "$(printf 'azure-devops /ws /tools 42 2\nrc=0')"
check "detect: GitHub from GITHUB_ACTIONS=true" \
  test "$(shim "${gh[@]}" -- 'echo "$SAF_CI_PROVIDER $SAF_CI_WORKSPACE $SAF_CI_TOOLS $SAF_RUN_ID $SAF_RUN_ATTEMPT"')" = \
  "$(printf 'github /gws /gtools 46532160321 3\nrc=0')"
check "detect: neither (a local test) is Azure DevOps" test "$(shim -- 'echo "$SAF_CI_PROVIDER"')" = "$(printf 'azure-devops\nrc=0')"
check "detect: GITHUB_ACTIONS other than true is not GitHub" \
  test "$(shim GITHUB_ACTIONS=1 -- 'echo "$SAF_CI_PROVIDER"')" = "$(printf 'azure-devops\nrc=0')"
both="$(shim TF_BUILD=True GITHUB_ACTIONS=true -- 'echo "should not run"')"
check "detect: TF_BUILD and GITHUB_ACTIONS together are refused, before anything runs" \
  test "$both" = "$(printf 'TF_BUILD and GITHUB_ACTIONS are both set; refusing to run (a variable must not set either)\nrc=1')"

# --- annotations, masks, groups ---------------------------------------------------------------------
check "error and warning on Azure DevOps" \
  test "$(shim "${ado[@]}" -- 'saf_ci_error "e 100%"; saf_ci_warning "w"')" = \
  "$(printf '##vso[task.logissue type=error]e 100%%\n##vso[task.logissue type=warning]w\nrc=0')"
check "error and warning on GitHub, with %, CR and LF escaped" \
  test "$(shim "${gh[@]}" -- 'saf_ci_error "e 100%"; saf_ci_warning "$(printf "a\r\nb")"')" = \
  "$(printf '::error::e 100%%25\n::warning::a%%0D%%0Ab\nrc=0')"
check "saf_ci_line refuses an unknown level" test "$(shim "${ado[@]}" -- 'saf_ci_line notice x')" = \
  "$(printf 'saf_ci_line: unknown provider or level (run saf_ci_detect first)\nrc=2')"
check "mask on Azure DevOps and GitHub" \
  test "$(shim "${ado[@]}" -- 'saf_ci_mask "s3cr%t"')$(shim "${gh[@]}" -- 'saf_ci_mask "s3cr%t"')" = \
  "$(printf '##vso[task.setsecret]s3cr%%t\nrc=0::add-mask::s3cr%%25t\nrc=0')"
check "a function before saf_ci_detect refuses to guess" \
  test "$(env -i PATH="$PATH" bash -c "source '$ci'; saf_ci_mask x" 2>&1; echo "rc=$?")" = \
  "$(printf 'saf_ci_mask: unknown provider (run saf_ci_detect first)\nrc=2')"
check "groups and sections" \
  test "$(shim "${ado[@]}" -- 'saf_ci_group "g 1"; saf_ci_section s; saf_ci_endgroup')|$(shim "${gh[@]}" -- 'saf_ci_group "g 1"; saf_ci_section s; saf_ci_endgroup')" = \
  "$(printf '##[group]g 1\n##[section]s\n##[endgroup]\nrc=0|::group::g 1\ns\n::endgroup::\nrc=0')"

# --- outputs, variables, summaries ------------------------------------------------------------------
check "outputs and variables on Azure DevOps are logging commands" \
  test "$(shim "${ado[@]}" -- 'saf_ci_output changed true; saf_ci_variable SAF_SCAN_JAVA false')" = \
  "$(printf '##vso[task.setvariable variable=changed;isOutput=true]true\n##vso[task.setvariable variable=SAF_SCAN_JAVA]false\nrc=0')"
: > "$tmp/out"
gh_out="$(shim "${gh[@]}" -- 'saf_ci_output changed true; saf_ci_variable SAF_SCAN_JAVA false')"
check "outputs and variables on GitHub go to \$GITHUB_OUTPUT, nothing to the log" \
  test "$gh_out|$(cat "$tmp/out")" = "$(printf 'rc=0|changed=true\nSAF_SCAN_JAVA=false')"
check "a bad name or a value of two lines is refused" \
  test "$(shim "${gh[@]}" -- 'saf_ci_output "a;b" x' | tail -n 1)$(shim "${ado[@]}" -- 'saf_ci_output a "$(printf "x\ny")"' | tail -n 1)" = "rc=2rc=2"
check "GitHub without \$GITHUB_OUTPUT is refused" \
  test "$(shim GITHUB_ACTIONS=true -- 'saf_ci_output a b' | tail -n 1)" = "rc=2"
printf '# Summary\n' > "$tmp/summary.md"
: > "$tmp/summary"
check "summary on Azure DevOps is an upload, on GitHub the step summary" \
  test "$(shim "${ado[@]}" -- "saf_ci_summary '$tmp/summary.md'")|$(shim "${gh[@]}" -- "saf_ci_summary '$tmp/summary.md'")|$(cat "$tmp/summary")" = \
  "$(printf '##vso[task.uploadsummary]%s\nrc=0|rc=0|# Summary' "$tmp/summary.md")"

# --- saf_neutralise ---------------------------------------------------------------------------------
untrusted=$'###vso[task.setvariable variable=x]1\n#####[group]g\n  ::error::x\n:::::add-mask::y\nplain 10:00 a#b'
printf '%s\n' "$untrusted" > "$tmp/untrusted.txt"
ado_n="$(shim "${ado[@]}" -- "saf_neutralise < '$tmp/untrusted.txt'" | sed '$d')"
gh_n="$(shim "${gh[@]}" -- "saf_neutralise < '$tmp/untrusted.txt'" | sed '$d')"
check "neutralise on Azure DevOps: no two # left, also in odd runs (###vso[)" bash -c '! grep -q "##" <<< "$1"' _ "$ado_n"
check "neutralise on Azure DevOps: :: and plain text untouched" \
  test "$(sed -n '3,5p' <<< "$ado_n")" = "$(printf '  ::error::x\n:::::add-mask::y\nplain 10:00 a#b')"
check "neutralise on GitHub: no two # and no two : left" bash -c '! grep -q "##\|::" <<< "$1"' _ "$gh_n"
check "neutralise on GitHub: only a zero-width space added" test "${gh_n//$ZW/}" = "$untrusted"
check "neutralise on Azure DevOps: only a zero-width space added" test "${ado_n//$ZW/}" = "$untrusted"

if [ "$failures" -gt 0 ]; then
  printf 'check-ci-shim: %s failure(s)\n' "$failures"
  exit 1
fi
printf 'check-ci-shim: all checks passed\n'
