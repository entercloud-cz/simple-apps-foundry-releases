import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { check, cli, errorIds, tmp, write } from "./helpers.js";
import { UsageError } from "../src/allowlist.js";
import { runChecks } from "../src/run.js";
import { explainCheck } from "../src/explanations.js";
import { RULES } from "../src/rules.js";

/**
 * `platform check` of a public website's repository (ADR-0080): the group website (PC070-PC073), and the groups
 * that don't apply (Dockerfile, access policy, runtime) skipped without failing --strict.
 */
const PLATFORM = `schemaVersion: "1.0-draft"\napp: hotel-news\nkind: website\nwebsite:\n  build: none\n`;

function website(files: Record<string, string> = {}, platformYaml = PLATFORM): string {
  const dir = tmp("pc-website-check-");
  const all: Record<string, string> = {
    "platform.yaml": platformYaml,
    "README.md": "# Hotel News\n",
    "CHANGELOG.md": "# Changelog\n",
    "AGENTS.md": "# AGENTS.md\n",
    "CLAUDE.md": "@AGENTS.md\n",
    "public/index.html": "<!doctype html><title>Hotel News</title>\n",
    "public/404.html": "<!doctype html><title>Not found</title>\n",
    "public/css/site.css": "body{}\n",
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) write(dir, rel, body);
  return dir;
}

const only = ["website" as const];
const ruleIds = async (dir: string): Promise<string[]> => errorIds(await check(dir, { only }));

describe("platform check: a public website (ADR-0080)", () => {
  it("a good website passes; the container and access groups are skipped and --strict accepts it", async () => {
    const dir = website();
    const r = await check(dir);
    assert.deepEqual(errorIds(r), []);
    assert.deepEqual(r.results.find((x) => x.group === "website")?.notes, ["3 file(s) in public/ checked (website.build none)."]);
    for (const g of ["dockerfile", "access", "runtime"]) {
      const res = r.results.find((x) => x.group === g);
      assert.ok(res?.skipped?.strictExempt, `${g} skipped, exempt from --strict`);
    }
    const strict = await runChecks({ dir, skipRuntime: false, strict: true, maxFileMb: 5, gitleaks: "off", smokeTimeoutSec: 60 });
    assert.equal(strict.exitCode, 0, JSON.stringify(strict.findings));
  });

  it("an app's repository never runs the website group", async () => {
    const dir = tmp("pc-app-not-website-");
    write(dir, "platform.yaml", `schemaVersion: "1.0-draft"\napp: orders\n`);
    const r = await check(dir);
    assert.ok(!r.results.some((x) => x.group === "website"));
  });

  it("PC070: the published folder is missing, outside the repository, or the repository itself", async () => {
    const missing = website({}, PLATFORM.replace("build: none", "build: none\n  output: site"));
    assert.deepEqual(await ruleIds(missing), ["PC070"]);
    const root = website({}, PLATFORM.replace("build: none", "build: none\n  output: ."));
    assert.deepEqual(await ruleIds(root), ["PC070"]);
  });

  it("PC071: index.html and 404.html at the folder's top", async () => {
    const noPages = tmp("pc-website-nopages-");
    write(noPages, "platform.yaml", PLATFORM);
    write(noPages, "public/about/index.html", "<p>x</p>\n");
    const r = await check(noPages, { only });
    assert.deepEqual(errorIds(r), ["PC071", "PC071"]);
    assert.deepEqual(r.findings.map((f) => f.file), ["public/index.html", "public/404.html"]);
  });

  it("PC072: hidden files, files that aren't web files, odd names and links are refused", async () => {
    const dir = website({ "public/.env": "KEY=1\n", "public/data/guests.csv": "a,b\n", "public/Team Photo.jpg": "j", "public/.well-known/security.txt": "Contact: mailto:security@contoso.com\n" });
    symlinkSync("/etc/hostname", join(dir, "public", "link.txt"));
    const r = await check(dir, { only });
    assert.deepEqual(errorIds(r).sort(), ["PC072", "PC072", "PC072", "PC072"]);
    const files = r.findings.map((f) => f.file ?? f.message);
    assert.ok(files.includes("public/.env"), files.join(", "));
    assert.ok(files.includes("public/data/guests.csv"));
    assert.ok(files.includes("public/link.txt"));
    assert.ok(files.some((f) => f.startsWith("Team Photo.jpg: use only letters")), "a name with a space has no file field");
  });

  it("PC073: website.build npm needs package.json with a build script and a lockfile; the built folder is checked once it exists", async () => {
    const npm = PLATFORM.replace("build: none", "build: npm");
    const none = website({}, npm);
    assert.deepEqual(await ruleIds(none), ["PC073", "PC073"]);
    const noScript = website({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "package-lock.json": "{}\n" }, npm);
    assert.deepEqual(await ruleIds(noScript), ["PC073"]);
    const ok = website({ "package.json": JSON.stringify({ scripts: { build: "vite build" } }), "package-lock.json": "{}\n" }, npm);
    const r = await check(ok, { only });
    assert.deepEqual(errorIds(r), []);
    assert.match(r.results[0]?.notes?.[0] ?? "", /dist\/ doesn't exist yet: run npm run build/);
    write(ok, "dist/index.html", "<p>built</p>\n");
    write(ok, "dist/assets/index-B7x2kQ9a.js", "x\n");
    assert.deepEqual(await ruleIds(ok), ["PC071"], "the built folder lacks 404.html");
  });

  it("--image is a usage error for a website; the new rules have explanations", async () => {
    await assert.rejects(() => runChecks({ dir: website(), skipRuntime: false, strict: false, maxFileMb: 5, gitleaks: "off", smokeTimeoutSec: 60, image: "saf/candidate:build" }), UsageError);
    const c = cli(["check", website(), "--image", "saf/candidate:build"]);
    assert.equal(c.code, 2, c.stderr);
    for (const id of ["PC070", "PC071", "PC072", "PC073"]) {
      assert.equal(RULES.find((r) => r.id === id)?.group, "website", id);
      assert.ok(explainCheck(id), id);
    }
  });
});
