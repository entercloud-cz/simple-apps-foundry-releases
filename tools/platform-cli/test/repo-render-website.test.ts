import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse, stringify } from "yaml";
import { check, cli, REPO_ROOT, tmp, write } from "./helpers.js";
import { CheckFailed, UsageError } from "../src/pipeline/common.js";
import { agentFilesBehind, cmdAgentFiles } from "../src/repo/agent-files.js";
import { loadManifest, renderAppRepo, renderRepoFiles, repoRenderScope } from "../src/repo/render.js";
import type { RepoRender } from "../src/repo/render.js";
import { parseInstanceText } from "../src/provisioning/model.js";
import { validateData } from "../src/schema.js";
import { BUILT_IN_APP_THEMES, themeCss } from "../src/themes.js";
import type { AppData } from "../src/validate-app.js";
import { toolVersion } from "../src/version.js";

/**
 * The website starter (ADR-0080): `platform repo render` of a public website (app.yaml kind website) writes the
 * static stack and the website's own agent files, docs and theme location; an app's set is unchanged (repo-render.test.ts).
 */
const TEMPLATES = join(REPO_ROOT, "templates");
const MANIFEST = join(TEMPLATES, "app", "manifest.json");
const INSTANCE = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
const WEBSITE = join(REPO_ROOT, "config", "examples", "apps", "hotel-news", "app.yaml");
const APP = join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml");
const DATE = "2026-11-29";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const instanceText = readFileSync(INSTANCE, "utf8");
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { files: { source?: string; target: string; kind?: string; when?: string; type?: string }[]; onboarding: string[] };

function websiteText(mutate?: (d: Doc) => void): string {
  const d = parse(readFileSync(WEBSITE, "utf8")) as Doc;
  mutate?.(d);
  return stringify(d);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else out.push(relative(dir, join(d, e.name)).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

const stackTargets = (): string[] => listFiles(join(TEMPLATES, "stacks", "static")).map((p) => p.replace(/\.tmpl$/, ""));
const websiteSkills = (prefix: string): string[] => listFiles(join(TEMPLATES, "app", "agent-files", "website-skills")).map((p) => `${prefix}/${p}`);

const asText = (r: RepoRender, path: string): string => {
  const f = r.files.find((x) => x.path === path);
  assert.ok(f, `${path} rendered`);
  return f.content.toString("utf8");
};

function render(text = websiteText(), opts: { template?: "static" | "byo"; existing?: Map<string, Buffer> } = {}): RepoRender {
  return renderAppRepo(instanceText, text, { templatesDir: TEMPLATES, date: DATE, ...opts });
}

/** The agent files and docs of a website: no .dockerignore, no .platform/roles.json, no docs/ (the website's own set). */
const WEBSITE_ENTRIES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/settings.json",
  ".gemini/settings.json",
  ".github/copilot-instructions.md",
  ".gitattributes",
  ".gitignore",
  ".editorconfig",
  ".platform/cli-version",
  "platform.yaml",
  "README.md",
  "CHANGELOG.md",
];

describe("platform repo render: a public website (ADR-0080)", () => {
  it("static: the stack, the website's agent files and docs, the theme inside public/, passes platform check --strict", async () => {
    const r = render();
    assert.equal(r.template, "static");
    assert.equal(r.kind, "website");
    assert.equal(r.theme, "fjord");
    const paths = r.files.map((f) => f.path);
    const want = new Set([...stackTargets(), ...WEBSITE_ENTRIES, ...websiteSkills(".agents/skills"), ...websiteSkills(".claude/skills"), "public/theme/theme.css", "theme/theme.json", "theme/README.md"]);
    assert.deepEqual(paths, [...want].sort());
    for (const notForWebsite of [".dockerignore", ".platform/roles.json", "docs/architecture.md", "theme/theme.css", "Dockerfile"]) assert.ok(!paths.includes(notForWebsite), notForWebsite);
    // The theme replaces the stack's neutral public/theme/theme.css (mode managed), published with the site.
    assert.equal(asText(r, "public/theme/theme.css"), themeCss(BUILT_IN_APP_THEMES.find((t) => t.id === "fjord")!));
    for (const f of r.files) if (/\.(md|html|json|yaml|css|js)$/.test(f.path)) assert.doesNotMatch(f.content.toString("utf8"), /\{\{[A-Z_]+\}\}/, f.path);

    const agents = asText(r, "AGENTS.md");
    assert.match(agents, /^# AGENTS\.md — Hotel News$/m);
    assert.match(agents, /\| Kind \| a \*\*public website\*\*/);
    assert.match(agents, /\| Stack \| Public website \(HTML, CSS and JavaScript; optional Vite build\) \(`static`\) \|/);
    assert.match(agents, /\| Agent files \| template v0\.1\.0; repository created 2026-11-29 \|/);
    assert.match(agents, /<!-- app-notes:start/);
    assert.ok(Buffer.byteLength(agents) < 32 * 1024, "AGENTS.md under 32 KiB");
    assert.doesNotMatch(agents, /auth-entra|Dockerfile|DATABASE_HOST/, "nothing of an app's container");

    const platform = parse(asText(r, "platform.yaml")) as Doc;
    assert.deepEqual({ app: platform.app, kind: platform.kind, website: platform.website }, { app: "hotel-news", kind: "website", website: { build: "none" } });
    assert.deepEqual(validateData("manifest", platform), [], "platform.yaml is a valid website manifest");
    assert.match(asText(r, "public/index.html"), /<title>Hotel News<\/title>/);
    assert.match(asText(r, "public/404.html"), /href="\/css\/site\.css"/, "the 404 page's links are root-relative");
    assert.match(asText(r, "package.json"), /"name": "hotel-news"/);
    assert.match(asText(r, "package-lock.json"), /^ {2}"name": "hotel-news",$/m);

    const out = join(tmp("pc-website-"), "hotel-news");
    const c = cli(["repo", "render", "--instance", INSTANCE, "--app", WEBSITE, "--out", out, "--date", DATE]);
    assert.equal(c.code, 0, c.stderr);
    assert.match(c.stdout, /^OK {2}static starter of hotel-news with the fjord theme rendered into /m);
    assert.deepEqual(listFiles(out), paths);
    const report = await check(out, { agentManifestPath: MANIFEST, strict: true, skipRuntime: false });
    const problems = report.findings.filter((f) => f.severity !== "note").map((f) => `${f.ruleId} ${f.file ?? ""} ${f.message}`);
    assert.deepEqual(problems, [], "platform check --strict on the rendered website");
    assert.deepEqual(
      report.results.filter((x) => x.skipped).map((x) => x.group).sort(),
      ["access", "dockerfile", "docs", "runtime"],
      "the container and access groups don't apply (docs: no git base here)",
    );
  });

  it("no theme: the stack's neutral public/theme/theme.css stays, no theme/ folder", () => {
    const r = render(websiteText((d) => (d.ui = { theme: "none" })));
    assert.equal(r.theme, "none");
    assert.match(asText(r, "public/theme/theme.css"), /created without one, so the neutral defaults/);
    assert.ok(!r.files.some((f) => f.path.startsWith("theme/")));
  });

  it("byo: the website's onboarding set (no .dockerignore, no roles file), labelled as a website of its own", () => {
    const r = render(websiteText((d) => (d.repository.template = "byo")));
    assert.equal(r.template, "byo");
    assert.equal(r.kind, "website");
    const paths = r.files.map((f) => f.path);
    const want = manifest.onboarding.filter((t) => ![".dockerignore", ".platform/roles.json", ".agents/skills", ".claude/skills"].includes(t));
    assert.deepEqual(paths, [...want, ...websiteSkills(".agents/skills"), ...websiteSkills(".claude/skills")].sort());
    assert.match(asText(r, "AGENTS.md"), /\| Stack \| Bring your own website \(`byo`\) \|/);
    assert.equal((parse(asText(r, "platform.yaml")) as Doc).kind, "website");
    // The scope of a byo render covers both kinds' onboarding paths.
    assert.deepEqual(repoRenderScope("byo", { templatesDir: TEMPLATES }).dirs, [".agents/skills", ".claude/skills"]);
  });

  it("an app's starter is never a website's, nor the other way round", () => {
    const inst = parseInstanceText(instanceText);
    const site = parse(websiteText()) as AppData;
    const app = parse(readFileSync(APP, "utf8")) as AppData;
    assert.throws(() => renderRepoFiles(site, inst, { templatesDir: TEMPLATES, date: DATE, template: "node-ts" }), (e: unknown) => e instanceof UsageError && /node-ts starter is for an app, and hotel-news is a website/.test(e.message));
    assert.throws(() => renderRepoFiles(app, inst, { templatesDir: TEMPLATES, date: DATE, template: "static" }), (e: unknown) => e instanceof UsageError && /static starter is for a website, and hotel-inventory is an app/.test(e.message));
    assert.throws(
      () => renderRepoFiles({ ...app, repository: { ...app.repository, template: "static" } }, inst, { templatesDir: TEMPLATES, date: DATE }),
      (e: unknown) => e instanceof CheckFailed && /static starter is for a website/.test(e.problems.join("\n")),
    );
    // The schema refuses the pairs in app.yaml already, so the portal's request never gets here.
    const bad = render.bind(null, websiteText((d) => (d.repository.template = "node-ts")));
    assert.throws(bad, (e: unknown) => e instanceof CheckFailed && /repository\.template/.test(e.problems.join("\n")));
  });

  it("the manifest's kinds: known values, never on a mirror, one entry per target and kind", () => {
    const m = JSON.parse(readFileSync(MANIFEST, "utf8")) as Doc;
    assert.equal(loadManifest(TEMPLATES).stacks.static?.kind, "website");
    const dir = tmp("pc-manifest-kind-");
    const variant = (files: Doc[]): string => {
      write(dir, "app/manifest.json", JSON.stringify({ ...m, files }));
      return dir;
    };
    assert.throws(() => loadManifest(variant([...m.files, { source: "app/x", target: "x", mode: "create", kind: "service" }])), /has an unknown "kind" "service"/);
    assert.throws(() => loadManifest(variant(m.files.map((f: Doc) => (f.type === "mirror" ? { ...f, kind: "app" } : f)))), /a mirror serves every kind/);
    assert.throws(() => loadManifest(variant([...m.files, { source: "app/x", target: "README.md", mode: "create", kind: "website" }])), /two entries write README\.md for kind website/);
  });
});

describe("platform agent-files update: a website repository (ADR-0080)", () => {
  function renderedWebsite(): string {
    const inst = parse(instanceText) as Doc;
    inst.coreVersion = `v${toolVersion()}`;
    const r = renderAppRepo(stringify(inst), websiteText(), { date: DATE, templatesDir: TEMPLATES });
    const dir = tmp("pc-website-agent-files-");
    for (const f of r.files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    return dir;
  }

  it("is current right after the render, and an update renders the website's files, never an app's", async () => {
    const dir = renderedWebsite();
    assert.deepEqual(agentFilesBehind(dir), []);
    // An older core's skill text and a lost AGENTS.md line: the update writes the website's versions back.
    const skill = join(dir, ".agents/skills/website-content/SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/## The two special pages[\s\S]*?(?=## )/, ""));
    writeFileSync(join(dir, ".claude/skills/website-content/SKILL.md"), readFileSync(skill));
    const md = join(dir, "AGENTS.md");
    writeFileSync(md, readFileSync(md, "utf8").replace("<!-- app-notes:end -->", "Our note: the events page changes every Monday.\n<!-- app-notes:end -->").replace(/^## Never do this$/m, "## Never"));
    const behind = agentFilesBehind(dir) ?? [];
    assert.deepEqual(behind.sort(), [".agents/skills/website-content/SKILL.md", ".claude/skills/website-content/SKILL.md", "AGENTS.md"]);
    const lines: string[] = [];
    assert.equal(await cmdAgentFiles(["update", dir, "--offline"], { out: (s) => void lines.push(s) }), 0);
    assert.deepEqual(agentFilesBehind(dir), []);
    assert.match(readFileSync(md, "utf8"), /Our note: the events page changes every Monday\./);
    assert.match(readFileSync(md, "utf8"), /^## Never do this$/m);
    assert.ok(!listFiles(join(dir, ".agents/skills")).some((p) => p.startsWith("auth-entra/")), "no app skill arrives");
    assert.equal(readdirSync(join(dir, ".platform")).join(","), "cli-version", "no roles file");
  });
});
