#!/bin/sh
# Kept for notes and habits that call the earlier name. The test itself is smoke-local.mjs next to this file, which
# runs the same in every shell (PowerShell, cmd, Git Bash, sh): node .agents/skills/testing-smoke/scripts/smoke-local.mjs
exec node "$(dirname "$0")/smoke-local.mjs" "$@"
