#!/usr/bin/env node
// Runs the compiled tests (dist/test/**/*.test.js) with Node's own runner, on every system. `npm test` calls it after the
// build. A CI system's variables are taken out first: the CLI formats its findings for Azure DevOps or GitHub when it
// sees them, and the tests assert the plain form. (`env -u`, which did this before, exists on Linux and macOS only.)
//
//   node scripts/run-tests.mjs [node --test options]
//   node scripts/run-tests.mjs --windows [node --test options]   the files an app developer on Windows depends on: every file
//                                                                but those listed with a reason in scripts/windows-tests.json
//                                                                (the Windows job of core CI, US16.28)
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env };
for (const name of Object.keys(env)) if (["GITHUB_ACTIONS", "TF_BUILD"].includes(name.toUpperCase())) delete env[name];

let args = process.argv.slice(2);
let files = ["dist/test/**/*.test.js"];
if (args.includes("--windows")) {
  args = args.filter((a) => a !== "--windows");
  const notOnWindows = new Set(JSON.parse(readFileSync(join(root, "scripts", "windows-tests.json"), "utf8")).notOnWindows.flatMap((g) => g.files));
  files = readdirSync(join(root, "dist", "test"))
    .filter((f) => f.endsWith(".test.js") && !notOnWindows.has(f.slice(0, -".test.js".length)))
    .sort()
    .map((f) => join("dist", "test", f));
  console.log(`run-tests: ${files.length} test files, ${notOnWindows.size} left out for Windows (scripts/windows-tests.json)`);
}
// Reporters: the spec reporter unless the caller names its own (CI adds a junit file: --test-reporter=spec --test-reporter-destination=stdout ...).
const reporters = args.some((a) => a.startsWith("--test-reporter")) ? [] : ["--test-reporter=spec"];
const r = spawnSync(process.execPath, ["--test", ...reporters, ...args, ...files], { cwd: root, env, stdio: "inherit" });
if (r.error) throw r.error;
process.exit(r.status ?? 1);
