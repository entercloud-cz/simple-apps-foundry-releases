import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { REPO_ROOT, tmp } from "./helpers.js";
import { pipe, readJsonFile } from "./pipeline-helpers.js";
import { renderDelivery } from "../src/provisioning/generate.js";
import { loadAppFile, loadInstanceFile } from "../src/provisioning/model.js";

/**
 * The delivery's helpers for a public website (ADR-0080 section 8, amended 2026-11-29 and 2026-11-30): validate-run's kind
 * and one environment (and a delivery.yml that still names a build), website-app, website-inputs, website-manifest, website-verify,
 * website-release-manifest, website-secrets, website-upload-plan (only what changed), verify-source-run of a
 * website, and the website's delivery.yml from `platform generate`.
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

const params = (kind?: string, build?: string) => ({
  app: { slug: "hotel-news", defaultBranch: "refs/heads/main", ...(kind ? { kind } : {}), ...(build ? { build } : {}) },
  // A website's one environment, published directly (no promoteFrom); an app's list as the instance has it.
  environments:
    kind === "website"
      ? [{ name: "prod", kind: "prod", promoteFrom: "" }]
      : [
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

  it("a website: one environment without promoteFrom; a delivery.yml that still names a build is refused at run time", () => {
    const config = platformConfig({ "hotel-news": WEBSITE_YAML, "hotel-inventory": APP_YAML });
    const two = validateRun(config, { ...params("website"), environments: params().environments });
    assert.equal(two.code, 1);
    assert.match(two.stderr, /a website is published in exactly one environment \(got 2\)/);
    assert.match(two.stderr, /"prod" has promoteFrom "nonprod", but a website promotes nothing/);
    for (const build of ["npm", "none"]) {
      const old = validateRun(config, params("website", build));
      assert.equal(old.code, 1, build);
      assert.match(old.stderr, /parameters\.app\.build: a website publishes the plain files of public\/ and builds nothing; run `platform generate`/);
    }
    const appBuild = validateRun(config, { ...params(), app: { slug: "hotel-inventory", defaultBranch: "refs/heads/main", build: "npm" } });
    assert.equal(appBuild.code, 1);
    assert.match(appBuild.stderr, /parameters\.app\.build/);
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

  it("takes the folder public/, as it is; the retired website block changes nothing unless it asks for a build or another folder", () => {
    const out = join(tmp(), "inputs.json");
    const run = (r: string) => pipe(["website-inputs", "--manifest", join(r, "platform.yaml"), "--app-dir", r, "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--output", out]);
    const r = run(websiteRepo());
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readJsonFile(out), {
      schemaVersion: 1,
      kind: "website",
      slug: "hotel-news",
      build: "none",
      output: "public",
      documents: { indexDocument: "index.html", notFoundDocument: "404.html" },
      generation: 0,
    });
    // An rc.20 starter's platform.yaml (website.build none, website.output public) keeps publishing.
    assert.equal(run(websiteRepo({ website: { build: "none", output: "public/" } })).code, 0);
    assert.match(run(websiteRepo({ website: { build: "npm" } })).stderr, /builds nothing\. Put the built pages into public\//);
    assert.match(run(websiteRepo({ website: { output: "dist" } })).stderr, /a website publishes public\//);
    assert.match(run(websiteRepo({}, { "site/index.html": "x" })).stderr, /the website's folder public\/ is missing/);
    assert.match(pipe(["website-inputs", "--manifest", "x", "--app-dir", ".", "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--build", "npm", "--output", out]).stderr, /--build/);
  });

  it("refuses an app's platform.yaml", () => {
    const out = join(tmp(), "inputs.json");
    const app = tmp("pc-web-app-");
    writeFileSync(join(app, "platform.yaml"), stringify({ schemaVersion: "1.0-draft", app: "hotel-news" }));
    const r = pipe(["website-inputs", "--manifest", join(app, "platform.yaml"), "--app-dir", app, "--app-yaml", WEBSITE_YAML, "--slug", "hotel-news", "--output", out]);
    assert.match(r.stderr, /must say kind: website/);
  });
});

/** website-inputs + website-manifest of a content folder: [inputs, site-files.json, content]. */
function manifestOf(files: Record<string, string>): { inputs: string; siteFiles: string; content: string; r: ReturnType<typeof pipe> } {
  const w = tmp("pc-web-m-");
  const inputs = join(w, "inputs.json");
  writeFileSync(inputs, JSON.stringify({ schemaVersion: 1, kind: "website", slug: "hotel-news", build: "none", output: "public", documents: { indexDocument: "index.html", notFoundDocument: "404.html" }, generation: 0 }));
  const content = writeTree(join(w, "content"), files);
  const siteFiles = join(w, "site-files.json");
  return { inputs, siteFiles, content, r: pipe(["website-manifest", "--content", content, "--inputs", inputs, "--output", siteFiles]) };
}

const SITE = { "index.html": "<h1>News</h1>", "404.html": "missing", "assets/index-B7x2kQ9a.js": "x()", "css/site.css": "a{}" };

describe("pipeline website-manifest and website-verify", () => {
  it("writes site-files.json with the content hash", () => {
    const m = manifestOf(SITE);
    assert.equal(m.r.code, 0, m.r.stderr);
    const f = readJsonFile(m.siteFiles) as Doc;
    assert.equal(f.count, 4);
    assert.equal(f.build, "none");
    assert.match(f.contentHash, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(f.files.map((x: Doc) => x.path), ["404.html", "assets/index-B7x2kQ9a.js", "css/site.css", "index.html"]);
    // Every file, HTML included, is no-cache: Front Door doesn't cache it, and nothing is built (amended 2026-11-30).
    assert.deepEqual(f.files.map((x: Doc) => x.cacheControl), ["no-cache", "no-cache", "no-cache", "no-cache"]);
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
  it("writes a website's release manifest with its target and the content hash as its digest", () => {
    const env = { RESOURCES_REPOSITORIES_APP_VERSION: COMMIT, RESOURCES_REPOSITORIES_APP_REF: "refs/heads/main", BUILD_BUILDID: "4711" };
    const w = tmp("pc-web-r-");
    const secrets = join(w, "secrets.json");
    writeFileSync(secrets, JSON.stringify({ count: 0, findings: [] }));
    const out = join(w, "release-manifest.json");
    // No library scan, so no verdict (kept null so earlier runs' manifests read the same).
    const none = manifestOf(SITE);
    const r = pipe(["website-release-manifest", "--site-files", none.siteFiles, "--inputs", none.inputs, "--secrets", secrets, "--target", "draft", "--core-version", "v0.1.0", "--output", out], env);
    assert.equal(r.code, 0, r.stderr);
    const rm = readJsonFile(out) as Doc;
    const hash = (readJsonFile(none.siteFiles) as Doc).contentHash;
    assert.deepEqual([rm.kind, rm.target, rm.digest, rm.contentHash, rm.runId, rm.files, rm.commit, rm.verdict, rm.secrets], ["website", "draft", hash, hash, 4711, 4, COMMIT, null, { count: 0 }]);
    assert.deepEqual([rm.build, rm.dbUpdatedAt], ["none", null]);
    assert.match(pipe(["website-release-manifest", "--site-files", none.siteFiles, "--inputs", none.inputs, "--secrets", secrets, "--verdict", secrets, "--target", "live", "--core-version", "v0.1.0", "--output", out], env).stderr, /--verdict/);
    // A secret found, or another target, never makes a manifest.
    writeFileSync(secrets, JSON.stringify({ count: 1, findings: [] }));
    assert.equal(pipe(["website-release-manifest", "--site-files", none.siteFiles, "--inputs", none.inputs, "--secrets", secrets, "--target", "live", "--core-version", "v0.1.0", "--output", out], env).code, 1);
    writeFileSync(secrets, JSON.stringify({ count: 0, findings: [] }));
    assert.match(pipe(["website-release-manifest", "--site-files", none.siteFiles, "--inputs", none.inputs, "--secrets", secrets, "--target", "prod", "--core-version", "v0.1.0", "--output", out], env).stderr, /--target must be live or draft/);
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

  it("uploads only what changed, one batch per type and cache class, HTML last, and lists the stale blobs to delete", () => {
    const m = manifestOf(SITE);
    const w = tmp("pc-web-p-");
    const md5 = (text: string): string => createHash("md5").update(text).digest("base64");
    const blob = (name: string, text: string | null, contentType: string | null, cacheControl: string | null) => ({ name, md5: text === null ? null : md5(text), contentType, cacheControl, size: text === null ? null : Buffer.byteLength(text) });
    const existing = join(w, "existing.json");
    writeFileSync(
      existing,
      JSON.stringify([
        // Unchanged: same bytes, type and cache class.
        blob("css/site.css", "a{}", "text/css; charset=utf-8", "no-cache"),
        // The same bytes with the old five-minute cache class: uploaded again.
        blob("404.html", "missing", "text/html; charset=utf-8", "public, max-age=300"),
        // Changed bytes.
        blob("index.html", "<h1>Old</h1>", "text/html; charset=utf-8", "no-cache"),
        // No Content-MD5 (put in blocks): uploaded again.
        { name: "assets/index-B7x2kQ9a.js", md5: null, contentType: "text/javascript; charset=utf-8", cacheControl: "no-cache", size: 3 },
        blob("old.html", "x", "text/html; charset=utf-8", "no-cache"),
        blob("assets/index-OLD12345.js", "y", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable"),
        blob("odd name.txt", "z", "text/plain", null),
      ]),
    );
    const out = join(w, "plan.json");
    const r = pipe(["website-upload-plan", "--content", m.content, "--files", m.siteFiles, "--existing", existing, "--stage", join(w, "stage"), "--output", out]);
    assert.equal(r.code, 0, r.stderr);
    const plan = readJsonFile(out) as Doc;
    assert.deepEqual(plan.batches.map((b: Doc) => [b.contentType, b.html, b.files]), [
      ["text/javascript; charset=utf-8", false, 1],
      ["text/html; charset=utf-8", true, 2],
    ]);
    assert.equal(readFileSync(join(plan.batches[1].dir, "index.html"), "utf8"), "<h1>News</h1>");
    assert.deepEqual([plan.uploaded, plan.unchanged], [3, 1]);
    assert.equal(plan.files.find((f: Doc) => f.path === "css/site.css").upload, false);
    assert.equal(plan.files.find((f: Doc) => f.path === "index.html").md5, md5("<h1>News</h1>"));
    assert.deepEqual(plan.delete, ["assets/index-OLD12345.js", "old.html"]);
    assert.equal(plan.ignored, 1);
    // A hex MD5 counts as well; a listing of bare names is no listing.
    writeFileSync(existing, JSON.stringify([{ name: "css/site.css", md5: createHash("md5").update("a{}").digest("hex"), contentType: "text/css; charset=utf-8", cacheControl: "no-cache", size: 3 }]));
    const hex = pipe(["website-upload-plan", "--content", m.content, "--files", m.siteFiles, "--existing", existing, "--stage", join(w, "stage2"), "--output", out]);
    assert.equal(hex.code, 0, hex.stderr);
    assert.equal((readJsonFile(out) as Doc).unchanged, 1);
    writeFileSync(existing, JSON.stringify(["index.html"]));
    assert.equal(pipe(["website-upload-plan", "--content", m.content, "--files", m.siteFiles, "--existing", existing, "--stage", join(w, "stage3"), "--output", out]).code, 1);
  });
});

describe("platform generate: a website's delivery.yml (ADR-0080)", () => {
  it("names the kind, its one environment and its two branches, and reserves no capacity; an app's delivery.yml is unchanged", () => {
    const inst = loadInstanceFile(INSTANCE);
    const site = renderDelivery(loadAppFile(WEBSITE_YAML, INSTANCE), inst);
    assert.match(site, /\n {4}app:\n {6}slug: hotel-news\n {6}defaultBranch: refs\/heads\/main\n {6}kind: website\n {4}environments:/);
    assert.doesNotMatch(site, /capacity/);
    const app = renderDelivery(loadAppFile(APP_YAML, INSTANCE), inst);
    assert.doesNotMatch(app, /kind: website/);
    assert.match(app, /capacity:/);
    assert.deepEqual((parse(app) as Doc).resources.repositories[0].trigger.branches.include, ["*"]);
    const doc = parse(site) as Doc;
    assert.equal(doc.extends.parameters.app.kind, "website");
    assert.equal(doc.extends.parameters.app.build, undefined);
    // Its one environment, published directly: prod has promoteFrom nonprod in the instance, but not here.
    assert.deepEqual(doc.extends.parameters.environments, [{ name: "prod", kind: "prod", promoteFrom: "" }]);
    assert.deepEqual(doc.parameters.find((x: Doc) => x.name === "targetEnvironment").values, ["none", "prod"]);
    assert.deepEqual(doc.resources.repositories[0].trigger.branches.include, ["refs/heads/main", "refs/heads/draft"]);
    // A definition written before 2026-11-30 may still say build none: delivery.yml never names a build.
    const oldFile = join(tmp("pc-web-gen-"), "apps", "hotel-news", "app.yaml");
    mkdirSync(dirname(oldFile), { recursive: true });
    const old = parse(readFileSync(WEBSITE_YAML, "utf8")) as Doc;
    old.website.build = "none";
    writeFileSync(oldFile, stringify(old));
    const oldDoc = parse(renderDelivery(loadAppFile(oldFile, INSTANCE), inst)) as Doc;
    assert.equal(oldDoc.extends.parameters.app.build, undefined);
  });
});
