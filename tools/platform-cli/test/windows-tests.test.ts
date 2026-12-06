import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PKG_ROOT } from "./helpers.js";

// scripts/windows-tests.json names the test files the Windows job of core CI leaves out, each with its reason (US16.28).
interface Group {
  reason: string;
  files: string[];
}
const list = JSON.parse(readFileSync(join(PKG_ROOT, "scripts", "windows-tests.json"), "utf8")) as { notOnWindows: Group[] };

describe("the test files the Windows job leaves out (scripts/windows-tests.json)", () => {
  it("every group has a reason, and every file it names exists once and in one group", () => {
    const seen = new Set<string>();
    for (const g of list.notOnWindows) {
      assert.ok(g.reason.length >= 40, `a reason that says why: ${g.files.join(", ")}`);
      assert.ok(g.files.length > 0);
      for (const f of g.files) {
        assert.ok(existsSync(join(PKG_ROOT, "test", `${f}.test.ts`)), `test/${f}.test.ts exists`);
        assert.ok(!seen.has(f), `${f} is in one group only`);
        seen.add(f);
      }
    }
  });

  it("keeps what an app developer depends on: the checks, the starters, the agent files, the preview, the sign-in", () => {
    const left = new Set(list.notOnWindows.flatMap((g) => g.files));
    for (const f of ["agent-files", "agentfiles", "repo-render", "repo-render-website", "preview", "preview-serve", "portal", "secrets", "runtime", "shell-commands", "template-manifest", "validate-app", "website-check", "report"]) {
      assert.ok(!left.has(f), `${f} runs on Windows`);
    }
  });
});
