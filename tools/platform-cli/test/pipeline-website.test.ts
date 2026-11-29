import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { REPO_ROOT, tmp } from "./helpers.js";
import { pipe, readJsonFile } from "./pipeline-helpers.js";
import { renderDelivery } from "../src/provisioning/generate.js";
import { loadAppFile, loadInstanceFile } from "../src/provisioning/model.js";

/**
 * The delivery's helpers for a public website (ADR-0080 section 8): validate-run's kind, website-app,
 * website-inputs, website-manifest, website-verify, website-release-manifest, website-secrets,
 * website-upload-plan, and the website's delivery.yml from `platform generate`.
 */
const EXAMPLES = join(REPO_ROOT, "config", "examples");
const WEBSITE_YAML = join(EXAMPLES, "apps", "hotel-news", "app.yaml");
const APP_YAML = join(EXAMPLES, "apps", "hotel-inventory", "app.yaml");
const INSTANCE = join(EXAMPLES, "instance.example.yaml");
const CORE_REF = "refs/tags/v0.1.0";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A platform-config: instance.yaml and apps/<slug>/app.yaml copied from the examples. */
function platformConfig(apps: Record<string, string>): string {
  const dir = tmp("pc-web-config-");
  copyFileSync(INSTANCE, join(dir, "instance.yaml"));
  for (const [slug, file] of Object.entries(apps)) {
    mkdirSync(join(dir, "apps", slug), { recursive: true });
    copyFileSync(file, join(dir, "apps", slug, "app.yaml"));
  }
  return dir;
}

function writeTree(dir: string, files: Record<string, string>): string {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

/** A website repository with platform.yaml and its public/ folder. */
function websiteRepo(manifest: Doc = {}, files: Record<string, string> = { "public/index.html": "<h1>News</h1>", "public/404.html": "missing" }): string {
  const dir = tmp("pc-web-repo-");
  writeFileSync(join(dir, "platform.yaml"), stringify({ schemaVersion: "1.0-draft", app: "hotel-news", kind: "website", ...manifest }));
  return writeTree(dir, files);
}

const params = (kind?: string) => ({
  app: { slug: "hotel-news", defaultBranch: "refs/heads/main", ...(kind ? { kind } : {}) },
  environments: [
    { name: "nonprod", kind: "nonprod", promoteFrom: "" },
    { name: "prod", kind: "prod", promoteFrom: "nonprod" },
  ],
  action: "deliver",
  targetEnvironment: "none",
  sourceRunId: 0,
});

function validateRun(config: string, p: unknown) {
  return pipe(["validate-run", "--instance", join(config, "instance.yaml")], { SAF_PARAMS_JSON: JSON.stringify(p), RESOURCES_REPOSITORIES_CORE_REF: CORE_REF });
}

describe("pipeline validate-run: the kind (ADR-0080)", () => {
  it("accepts kind website for a website and no kind for an app", () => {
    const config = platformConfig({ "hotel-news": WEBSITE_YAML, "hotel-inventory": APP_YAML });
    const w = validateRun(config, params("website"));
    assert.equal(w.code, 0, w.stderr);
    assert.match(w.stdout, /^OK {2}deliver: website hotel-news /);
    const a = validateRun(config, { ...params(), app: { slug: "hotel-inventory", defaultBranch: "refs/heads/main" } });
    assert.equal(a.code, 0, a.stderr);
    assert.match(a.stdout, /^OK {2}deliver: app hotel-inventory /);
  });

  it("refuses a kind that differs from app.yaml, an unknown kind, and a website without its definition", () => {
    const config = platformConfig({ "hotel-news": WEBSITE_YAML, "hotel-inventory": APP_YAML });
    const asApp = validateRun(config, params());
    assert.equal(asApp.code, 1);
    assert.match(asApp.stderr, /parameters\.app\.kind is app, but apps\/hotel-news\/app\.yaml is a website/);
    const appAsWebsite = validateRun(config, { ...params("website"), app: { slug: "hotel-inventory", defaultBranch: "refs/heads/main", kind: "website" } });
    assert.equal(appAsWebsite.code, 1);
    assert.match(appAsWebsite.stderr, /parameters\.app\.kind is website, but apps\/hotel-inventory\/app\.yaml is an app/);
    const odd = validateRun(config, params("function"));
    assert.equal(odd.code, 1);
    assert.match(odd.stderr, /parameters\.app\.kind must be "app" or "website"/);
    const missing = validateRun(platformConfig({}), params("website"));
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no apps\/hotel-news\/app\.yaml next to instance\.yaml/);
  });
});

describe("pipeline website-app and website-inputs", () => {
  it("reads a website's generation and documents, and refuses an app", () => {
    const out = join(tmp(), "app.json");
    const r = pipe(["website-app", "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--output", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readJsonFile(out), { slug: "hotel-news", generation: 0, indexDocument: "index.html", notFoundDocument: "404.html" });
    const app = pipe(["website-app", "--app-yaml", APP_YAML, "--slug", "hotel-inventory", "--output", out]);
    assert.equal(app.code, 1);
    assert.match(app.stderr, /is an app \(kind app\), not a website/);
    const other = pipe(["website-app", "--app-yaml", WEBSITE_YAML, "--slug", "other-site", "--output", out]);
    assert.equal(other.code, 1);
    assert.match(other.stderr, /is the definition of hotel-news, not other-site/);
  });

  it("resolves the build, the output folder and the deploy branches", () => {
    const out = join(tmp(), "inputs.json");
    const repo = websiteRepo({ deploy: { branches: ["main"] } });
    const r = pipe(["website-inputs", "--manifest", join(repo, "platform.yaml"), "--app-dir", repo, "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--output", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readJsonFile(out), {
      schemaVersion: 1,
      kind: "website",
      slug: "hotel-news",
      build: "none",
      output: "public",
      documents: { indexDocument: "index.html", notFoundDocument: "404.html" },
      generation: 0,
      deployBranches: ["main"],
    });
  });

  it("refuses an app's platform.yaml, an output outside the repository and npm without its lockfile", () => {
    const out = join(tmp(), "inputs.json");
    const run = (repo: string) => pipe(["website-inputs", "--manifest", join(repo, "platform.yaml"), "--app-dir", repo, "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--output", out]);
    const app = tmp("pc-web-app-");
    writeFileSync(join(app, "platform.yaml"), stringify({ schemaVersion: "1.0-draft", app: "hotel-news" }));
    assert.match(run(app).stderr, /must say kind: website/);
    assert.match(run(websiteRepo({ website: { output: "../x" } })).stderr, /website\.output: has an invalid format|must be a folder inside the repository/);
    assert.match(run(websiteRepo({ website: { output: "docs" } })).stderr, /is not a folder of the repository/);
    const npm = run(websiteRepo({ website: { build: "npm" } }, { "package.json": "{}" }));
    assert.equal(npm.code, 1);
    assert.match(npm.stderr, /package-lock\.json is missing/);
  });
});

/** website-inputs + website-manifest of a content folder: [inputs, site-files.json, content]. */
function manifestOf(files: Record<string, string>, build: "none" | "npm" = "none"): { inputs: string; siteFiles: string; content: string; r: ReturnType<typeof pipe> } {
  const w = tmp("pc-web-m-");
  const inputs = join(w, "inputs.json");
  writeFileSync(inputs, JSON.stringify({ schemaVersion: 1, kind: "website", slug: "hotel-news", build, output: "public", documents: { indexDocument: "index.html", notFoundDocument: "404.html" }, generation: 0, deployBranches: ["*"] }));
  const content = writeTree(join(w, "content"), files);
  const siteFiles = join(w, "site-files.json");
  return { inputs, siteFiles, content, r: pipe(["website-manifest", "--content", content, "--inputs", inputs, "--output", siteFiles]) };
}

const SITE = { "index.html": "<h1>News</h1>", "404.html": "missing", "assets/index-B7x2kQ9a.js": "x()", "css/site.css": "a{}" };

describe("pipeline website-manifest and website-verify", () => {
  it("writes site-files.json with the content hash", () => {
    const m = manifestOf(SITE, "npm");
    assert.equal(m.r.code, 0, m.r.stderr);
    const f = readJsonFile(m.siteFiles) as Doc;
    assert.equal(f.count, 4);
    assert.match(f.contentHash, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(f.files.map((x: Doc) => x.path), ["404.html", "assets/index-B7x2kQ9a.js", "css/site.css", "index.html"]);
    assert.equal(f.files[1].cacheControl, "public, max-age=31536000, immutable");
  });

  it("refuses content without the 404 document and content with a hidden file", () => {
    const no404 = manifestOf({ "index.html": "x" });
    assert.equal(no404.r.code, 1);
    assert.match(no404.r.stderr, /404\.html is missing at the top of the website/);
    const env = manifestOf({ ...SITE, ".env": "KEY=1" });
    assert.equal(env.r.code, 1);
    assert.match(env.r.stderr, /\.env: hidden files/);
  });

  it("verifies extracted content against site-files.json, the manifest's hash and today's documents", () => {
    const m = manifestOf(SITE);
    const hash = (readJsonFile(m.siteFiles) as Doc).contentHash as string;
    const w = tmp("pc-web-v-");
    const manifest = join(w, "release-manifest.json");
    writeFileSync(manifest, JSON.stringify({ kind: "website", contentHash: hash, digest: hash }));
    const app = join(w, "app.json");
    writeFileSync(app, JSON.stringify({ slug: "hotel-news", generation: 0, indexDocument: "index.html", notFoundDocument: "404.html" }));
    const verify = (content: string, mf = manifest, a = app) => pipe(["website-verify", "--content", content, "--files", m.siteFiles, "--manifest", mf, "--app", a]);
    assert.equal(verify(m.content).code, 0, verify(m.content).stderr);
    writeFileSync(join(m.content, "css", "site.css"), "a{color:red}");
    assert.match(verify(m.content).stderr, /css\/site\.css differs from site-files\.json/);
    writeFileSync(join(m.content, "css", "site.css"), "a{}");
    writeFileSync(join(m.content, "extra.html"), "x");
    assert.match(verify(m.content).stderr, /extra\.html is in the content but not in site-files\.json/);
    const other = join(w, "other.json");
    writeFileSync(other, JSON.stringify({ kind: "website", contentHash: `sha256:${"0".repeat(64)}`, digest: `sha256:${"0".repeat(64)}` }));
    assert.match(verify(m.content, other).stderr, /not the content the release manifest names/);
    const moved = join(w, "moved.json");
    writeFileSync(moved, JSON.stringify({ slug: "hotel-news", generation: 0, indexDocument: "start.html", notFoundDocument: "404.html" }));
    assert.match(verify(m.content, manifest, moved).stderr, /start\.html is missing at the top of the website/);
  });
});

describe("pipeline website-release-manifest, website-secrets and website-upload-plan", () => {
  it("writes a website's release manifest with the content hash as its digest", () => {
    const m = manifestOf(SITE);
    const w = tmp("pc-web-r-");
    const verdict = join(w, "verdict.json");
    writeFileSync(verdict, JSON.stringify({ provider: "trivy", gate: { blockOn: "critical", onlyWithAvailableFix: true }, counts: {}, blocking: [], pass: true }));
    const meta = join(w, "metadata.json");
    writeFileSync(meta, JSON.stringify({ UpdatedAt: "2026-11-28T06:00:00Z" }));
    const out = join(w, "release-manifest.json");
    const r = pipe(
      ["website-release-manifest", "--site-files", m.siteFiles, "--inputs", m.inputs, "--verdict", verdict, "--trivy-db-metadata", meta, "--core-version", "v0.1.0", "--output", out],
      { RESOURCES_REPOSITORIES_APP_VERSION: COMMIT, RESOURCES_REPOSITORIES_APP_REF: "refs/heads/main", BUILD_BUILDID: "4711" },
    );
    assert.equal(r.code, 0, r.stderr);
    const rm = readJsonFile(out) as Doc;
    const hash = (readJsonFile(m.siteFiles) as Doc).contentHash;
    assert.equal(rm.kind, "website");
    assert.equal(rm.digest, hash);
    assert.equal(rm.contentHash, hash);
    assert.equal(rm.runId, 4711);
    assert.equal(rm.files, 4);
    assert.equal(rm.commit, COMMIT);
  });

  it("fails on a secret in the content without printing it", () => {
    const w = tmp("pc-web-s-");
    const report = join(w, "trivy-secrets.json");
    writeFileSync(report, JSON.stringify({ SchemaVersion: 2, Results: [{ Target: "assets/app.js", Secrets: [{ RuleID: "aws-access-key-id", Title: "AWS Access Key ID", StartLine: 3, Match: "AKIA-FAKE-NOT-A-KEY" }] }] }));
    const r = pipe(["website-secrets", "--trivy", report, "--output", join(w, "out.json")]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /a secret \(aws-access-key-id: AWS Access Key ID\) in assets\/app\.js line 3/);
    assert.doesNotMatch(r.stderr + r.stdout, /AKIA-FAKE/);
    writeFileSync(report, JSON.stringify({ SchemaVersion: 2, Results: [{ Target: "index.html" }] }));
    assert.equal(pipe(["website-secrets", "--trivy", report, "--output", join(w, "out.json")]).code, 0);
  });

  it("stages one batch per type and cache class, HTML last, and lists the stale blobs to delete", () => {
    const m = manifestOf(SITE, "npm");
    const w = tmp("pc-web-p-");
    const existing = join(w, "existing.json");
    writeFileSync(existing, JSON.stringify(["index.html", "old.html", "assets/index-OLD12345.js", "odd name.txt"]));
    const out = join(w, "plan.json");
    const r = pipe(["website-upload-plan", "--content", m.content, "--files", m.siteFiles, "--existing", existing, "--stage", join(w, "stage"), "--output", out]);
    assert.equal(r.code, 0, r.stderr);
    const plan = readJsonFile(out) as Doc;
    assert.deepEqual(plan.batches.map((b: Doc) => [b.contentType, b.html, b.files]), [
      ["text/css; charset=utf-8", false, 1],
      ["text/javascript; charset=utf-8", false, 1],
      ["text/html; charset=utf-8", true, 2],
    ]);
    assert.equal(readFileSync(join(plan.batches[2].dir, "index.html"), "utf8"), "<h1>News</h1>");
    assert.deepEqual(plan.delete, ["assets/index-OLD12345.js", "old.html"]);
    assert.equal(plan.ignored, 1);
  });
});

describe("platform generate: a website's delivery.yml (ADR-0080)", () => {
  it("names the kind and reserves no capacity; an app's delivery.yml is unchanged", () => {
    const inst = loadInstanceFile(INSTANCE);
    const site = renderDelivery(loadAppFile(WEBSITE_YAML, INSTANCE), inst);
    assert.match(site, /\n {4}app:\n {6}slug: hotel-news\n {6}defaultBranch: refs\/heads\/main\n {6}kind: website\n/);
    assert.doesNotMatch(site, /capacity/);
    const app = renderDelivery(loadAppFile(APP_YAML, INSTANCE), inst);
    assert.doesNotMatch(app, /kind: website/);
    assert.match(app, /capacity:/);
    const doc = parse(site) as Doc;
    assert.equal(doc.extends.parameters.app.kind, "website");
  });
});
