import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, cli, errorIds, tmp, write } from "./helpers.js";
import { UsageError } from "../src/allowlist.js";
import { runChecks } from "../src/run.js";
import { canonicalRuleId, RULES } from "../src/rules.js";
import { checkAiPrompt, explainCheck } from "../src/explanations.js";
import { NEEDS_SYMLINKS } from "./symlinks.js";

/**
 * `platform check` of a public website's repository (ADR-0080, amended 2026-11-30): the group website (PC070-PC072, and
 * PC074 for the retired website.build), only the groups that apply to a website (no Dockerfile, docs, access policy or
 * container test, and nothing printed about them), the agent files as warnings, and 50 MB a file.
 */
const PLATFORM = `schemaVersion: "1.0-draft"\napp: hotel-news\nkind: website\n`;

function website(files: Record<string, string> = {}, platformYaml = PLATFORM): string {
  const dir = tmp("pc-website-check-");
  const all: Record<string, string> = {
    "platform.yaml": platformYaml,
    "README.md": "# Hotel News\n",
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
  it("a good website passes; only the groups that apply run, and --strict accepts it", async () => {
    const dir = website();
    const r = await check(dir);
    assert.deepEqual(errorIds(r), []);
    assert.deepEqual(r.results.find((x) => x.group === "website")?.notes, ["3 file(s) in public/ checked."]);
    assert.deepEqual(r.results.map((x) => x.group), ["manifest", "website", "secrets", "forbidden-files", "agent-files"], "no Dockerfile, docs, access or runtime");
    assert.ok(!r.results.some((x) => x.skipped), "nothing skipped, so nothing printed about it");
    const strict = await runChecks({ dir, skipRuntime: false, strict: true, gitleaks: "off", smokeTimeoutSec: 60 });
    assert.equal(strict.exitCode, 0, JSON.stringify(strict.findings));
  });

  it("an app's repository never runs the website group", async () => {
    const dir = tmp("pc-app-not-website-");
    write(dir, "platform.yaml", `schemaVersion: "1.0-draft"\napp: orders\n`);
    const r = await check(dir);
    assert.ok(!r.results.some((x) => x.group === "website"));
  });

  it("PC070: the folder public/ is missing", async () => {
    const dir = tmp("pc-website-nofolder-");
    write(dir, "platform.yaml", PLATFORM);
    write(dir, "site/index.html", "<p>x</p>\n");
    assert.deepEqual(await ruleIds(dir), ["PC070"]);
  });

  it("PC071: index.html and 404.html at the folder's top", async () => {
    const noPages = tmp("pc-website-nopages-");
    write(noPages, "platform.yaml", PLATFORM);
    write(noPages, "public/about/index.html", "<p>x</p>\n");
    const r = await check(noPages, { only });
    assert.deepEqual(errorIds(r), ["PC071", "PC071"]);
    assert.deepEqual(r.findings.map((f) => f.file), ["public/index.html", "public/404.html"]);
  });

  it("PC072: hidden files, files that aren't web files, odd names and links are refused", NEEDS_SYMLINKS, async () => {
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

  it("PC074: a retired website block warns when it changes nothing (an rc.20 starter keeps publishing), and stops an npm build or another folder", async () => {
    const harmless = await check(website({}, `${PLATFORM}website:\n  build: none\n  output: public/\n`), { only });
    assert.deepEqual(errorIds(harmless), []);
    assert.deepEqual(harmless.findings.map((f) => `${f.ruleId} ${f.severity}`), ["PC074 warning"]);
    assert.deepEqual(await ruleIds(website({}, `${PLATFORM}website:\n  build: npm\n`)), ["PC074"]);
    assert.deepEqual(await ruleIds(website({}, `${PLATFORM}website:\n  output: dist\n`)), ["PC074"]);
    // The npm build's own rule resolves to PC074 for reports written before.
    assert.equal(canonicalRuleId("PC073"), "PC074");
  });

  it("a website's own words: 50 MB a file, agent files only warn, no word about gitleaks", async () => {
    const dir = website({ "AGENTS.md": "" });
    writeFileSync(join(dir, "public", "brochure.pdf"), Buffer.alloc(6 * 1024 * 1024));
    const r = await check(dir, { gitleaks: "auto" });
    assert.ok(!r.findings.some((f) => f.ruleId === "PC032"), "6 MB is fine on a website (50 MB a file)");
    assert.ok(r.findings.filter((f) => f.group === "agent-files").every((f) => f.severity !== "error"), "agent files never stop a website's publish");
    assert.ok(!(r.results.find((x) => x.group === "secrets")?.notes ?? []).some((n) => /gitleaks/.test(n)));
    const big = website();
    writeFileSync(join(big, "public", "film.mp4"), Buffer.alloc(51 * 1024 * 1024));
    const pc032 = (await check(big)).findings.find((f) => f.ruleId === "PC032");
    assert.match(pc032?.message ?? "", /limit 50 MB/);
    assert.match(pc032?.aiPrompt ?? "", /the limit for one file of a website/);
    const secret = website({ "public/js/site.js": 'const key = "AKIAIOSFODNN7EXAMPLE1";\n' });
    const s = (await check(secret)).findings.find((f) => f.group === "secrets");
    if (s) assert.match(s.aiPrompt, /a website has no server and no secret values/);
  });

  it("--image is a usage error for a website; the website rules and checks have explanations", async () => {
    await assert.rejects(() => runChecks({ dir: website(), skipRuntime: false, strict: false, gitleaks: "off", smokeTimeoutSec: 60, image: "saf/candidate:build" }), UsageError);
    const c = cli(["check", website(), "--image", "saf/candidate:build"]);
    assert.equal(c.code, 2, c.stderr);
    for (const id of ["PC070", "PC071", "PC072", "PC074"]) {
      assert.equal(RULES.find((r) => r.id === id)?.group, "website", id);
      assert.ok(explainCheck(id), id);
    }
    for (const id of ["website-secret", "website-not-ready", "website-content", "website-publish"]) {
      const prompt = checkAiPrompt(id, "cs", { app: "hotel-news", kind: "website", environment: "prod" }) ?? "";
      assert.match(prompt, /u webu hotel-news/, id);
      assert.doesNotMatch(prompt, /prostředí|CHANGELOG/, `${id}: a website's prompt names no environment and no CHANGELOG`);
    }
    assert.notEqual(explainCheck("PC020", "website")?.text.en, explainCheck("PC020")?.text.en, "a website's own secret text");
  });
});
