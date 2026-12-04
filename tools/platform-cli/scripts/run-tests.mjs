#!/usr/bin/env node
// Runs the compiled tests (dist/test/**/*.test.js) with Node's own runner, on every system. `npm test` calls it after the
// build. A CI system's variables are taken out first: the CLI formats its findings for Azure DevOps or GitHub when it
// sees them, and the tests assert the plain form. (`env -u`, which did this before, exists on Linux and macOS only.)
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env };
for (const name of Object.keys(env)) if (["GITHUB_ACTIONS", "TF_BUILD"].includes(name.toUpperCase())) delete env[name];
const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...process.argv.slice(2), "dist/test/**/*.test.js"], { cwd: root, env, stdio: "inherit" });
if (r.error) throw r.error;
process.exit(r.status ?? 1);
