import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { REPO_ROOT, tmp } from "./helpers.js";
import { instanceFile } from "./pipeline-helpers.js";
import { appKind, compareWithBase, isWebsite, validateApp, validateAppText, websiteDocuments, websiteOfferedChecks, websiteShapeChecks } from "../src/validate-app.js";
import type { AppData, AppValidateResult } from "../src/validate-app.js";
import { validateFile } from "../src/validate.js";
import { validateData } from "../src/schema.js";

/**
 * Public websites (ADR-0080): the kind in app.yaml and platform.yaml, what a website may set, the instance switch
 * newApps.websites.enabled (check website-offered), the kind that never changes (check kind-fixed), and (amended
 * 2026-11-29) its one environment (check website-one-environment), its draft branch (website-draft-branch) and its build.
 */
const WEBSITE = join(REPO_ROOT, "config", "examples", "apps", "hotel-news", "app.yaml");
const APP = join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml");
const INSTANCE = join(REPO_ROOT, "config", "examples", "instance.example.yaml");

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function website(mutate?: (d: Doc) => void): Doc {
  const d = parse(readFileSync(WEBSITE, "utf8")) as Doc;
  mutate?.(d);
  return d;
}

function appFile(d: Doc): string {
  const dir = join(tmp("pc-website-"), "apps", String(d.slug));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.yaml"), stringify(d));
  return join(dir, "app.yaml");
}

const msgs = (r: AppValidateResult): string => [...r.problems.map((p) => `${p.path}: ${p.message}`), ...r.checks.map((c) => `${c.path}: ${c.message}`)].join("\n");

describe("platform validate app: websites (ADR-0080)", () => {
  it("accepts the Contoso website with the example instance", () => {
    const r = validateApp(WEBSITE, { instance: INSTANCE });
    assert.equal(msgs(r), "");
    assert.equal(r.ok, true);
  });

  it("knows the kind and the documents' defaults", () => {
    const d = website() as unknown as AppData;
    assert.equal(appKind(d), "website");
    assert.equal(isWebsite(d), true);
    assert.equal(appKind({}), "app");
    assert.deepEqual(websiteDocuments({}), { indexDocument: "index.html", notFoundDocument: "404.html" });
    assert.deepEqual(websiteDocuments({ website: { notFoundDocument: "missing.html" } }), { indexDocument: "index.html", notFoundDocument: "missing.html" });
  });

  it("check website-one-environment: exactly one environment, whichever kind", () => {
    const two = website((d) => (d.environments.nonprod = { frontDoor: { hostName: "hotel-news-test.contoso.com" } }));
    const r = validateApp(appFile(two), { instance: INSTANCE });
    const c = r.checks.find((x) => x.checkId === "website-one-environment");
    assert.ok(c, msgs(r));
    assert.equal(c.path, "environments");
    assert.match(c.message, /exactly one environment/);
    // Its one environment may be of kind nonprod too, with no promoteFrom rule (prod promotes from nonprod in the instance).
    const nonprod = website((d) => {
      d.environments = { nonprod: { frontDoor: { hostName: "hotel-news-test.contoso.com" } } };
    });
    const ok = validateApp(appFile(nonprod), { instance: INSTANCE });
    assert.equal(ok.ok, true, msgs(ok));
    assert.equal(websiteShapeChecks(parse(readFileSync(APP, "utf8")) as AppData).length, 0, "apps never");
  });

  it("check website-draft-branch: the default branch is never draft; website.build is retired (none only)", () => {
    const r = validateApp(appFile(website((d) => (d.repository.defaultBranch = "draft"))), { instance: INSTANCE });
    const c = r.checks.find((x) => x.checkId === "website-draft-branch");
    assert.ok(c, msgs(r));
    assert.equal(c.path, "repository.defaultBranch");
    // A definition written before 2026-11-30 may still say none; nothing builds a website any more.
    const none = validateApp(appFile(website((d) => (d.website.build = "none"))), { instance: INSTANCE });
    assert.equal(none.ok, true, msgs(none));
    assert.match(msgs(validateApp(appFile(website((d) => (d.website.build = "npm"))))), /^website\.build: must be one of: "none"/m);
  });

  it("refuses what a website can't have: data, a network mode, sign-in roles, an app starter, no address", () => {
    const r = validateApp(
      appFile(
        website((d) => {
          d.data = { storage: {} };
          d.environments.prod.networkMode = "externalOnly";
          d.environments.prod.cell = "01";
          d.authentication = { mode: "required", roles: [{ value: "Reader", displayName: "Reader" }] };
          d.repository.template = "node-ts";
          delete d.environments.prod.frontDoor;
        }),
      ),
    );
    const text = msgs(r);
    assert.equal(r.ok, false);
    for (const expected of [
      /^data: uses a value that is not allowed here/m,
      /^environments\.prod\.networkMode: unknown property "networkMode"/m,
      /^environments\.prod\.cell: unknown property "cell"/m,
      /^authentication\.mode: must be "anonymous"/m,
      /^authentication\.roles: must NOT have more than 0 items/m,
      /^repository\.template: must be one of: "static", "byo"/m,
      /^environments\.prod: missing required property "frontDoor"/m,
    ]) {
      assert.match(text, expected);
    }
    assert.doesNotMatch(text, /must match "(then|else)" schema/);
  });

  it("keeps apps as they were: no website block, no static starter, a network mode in every environment", () => {
    const d = parse(readFileSync(APP, "utf8")) as Doc;
    d.website = { indexDocument: "index.html" };
    d.repository.template = "static";
    delete d.environments.nonprod.networkMode;
    const text = msgs(validateApp(appFile(d)));
    assert.match(text, /^website: uses a value that is not allowed here/m);
    assert.match(text, /^repository\.template: uses a value that is not allowed here/m);
    assert.match(text, /^environments\.nonprod: missing required property "networkMode"/m);
    const kindApp = parse(readFileSync(APP, "utf8")) as Doc;
    kindApp.kind = "app";
    const ok = validateApp(appFile(kindApp), { instance: INSTANCE });
    assert.equal(ok.ok, true, msgs(ok));
  });

  it("a website is public whatever authentication.enforcement says, and needs the managed Front Door", () => {
    const required = instanceFile((d) => ((d.authentication as Doc).enforcement = "required"));
    const r = validateApp(appFile(website()), { instance: required });
    assert.equal(r.ok, true, msgs(r));
    const noProfile = instanceFile((d) => {
      (d.frontDoor as Doc).managed.profiles = (d.frontDoor as Doc).managed.profiles.filter((p: Doc) => p.environment !== "prod");
    });
    assert.match(msgs(validateApp(appFile(website()), { instance: noProfile })), /environment prod has no managed Front Door profile/);
    const outside = validateApp(appFile(website((d) => (d.environments.prod.frontDoor.hostName = "hotel-news.fabrikam.com"))), { instance: INSTANCE });
    assert.match(msgs(outside), /is not inside a DNS zone of this instance/);
  });

  it("check website-offered: a new website needs newApps.websites.enabled; a merged one stays valid", () => {
    const off = instanceFile((d) => ((d.newApps as Doc).websites = { enabled: false }));
    const text = stringify(website());
    const file = appFile(website());
    const offData = parse(readFileSync(off, "utf8")) as Doc;
    const fresh = validateAppText(text, { file, instance: { file: off, data: offData as never }, base: { ref: "main", read: () => undefined } });
    const c = fresh.checks.find((x) => x.checkId === "website-offered");
    assert.ok(c, msgs(fresh));
    assert.equal(c.path, "kind");
    const merged = validateAppText(text, { file, instance: { file: off, data: offData as never }, base: { ref: "main", read: () => text } });
    assert.equal(merged.ok, true, msgs(merged));
    assert.equal(websiteOfferedChecks(website() as unknown as AppData, { newApps: { websites: { enabled: true } } }).length, 0);
    assert.equal(websiteOfferedChecks(parse(readFileSync(APP, "utf8")) as AppData, {}).length, 0, "apps never");
  });

  it("check kind-fixed: an app never becomes a website or back", () => {
    const app = parse(readFileSync(APP, "utf8")) as AppData;
    const site = website() as unknown as AppData;
    const toWebsite = compareWithBase(app, { ...site, slug: app.slug });
    assert.ok(toWebsite.checks.some((x) => x.checkId === "kind-fixed" && x.path === "kind"), JSON.stringify(toWebsite.checks));
    const toApp = compareWithBase(site, { ...app, slug: site.slug });
    assert.ok(toApp.checks.some((x) => x.checkId === "kind-fixed" && x.path === "slug"), JSON.stringify(toApp.checks));
    assert.equal(compareWithBase(app, { ...app, kind: "app" }).checks.length, 0, "an explicit app is the same kind");
  });
});

describe("platform validate instance: newApps.websites (ADR-0080)", () => {
  it("is off by default and needs the managed Front Door when on", () => {
    assert.equal(validateFile("instance", INSTANCE).ok, true);
    const external = instanceFile((d) => {
      (d.frontDoor as Doc) = { mode: "external", external: { profiles: [{ name: "corp" }] } };
      (d.newApps as Doc).websites = { enabled: true };
    });
    const r = validateFile("instance", external);
    assert.equal(r.ok, false);
    assert.ok((r.checks ?? []).some((c) => c.path === "newApps.websites.enabled" && /frontDoor\.mode external/.test(c.message)), JSON.stringify(r.checks));
    const offExternal = instanceFile((d) => {
      (d.frontDoor as Doc) = { mode: "external", external: { profiles: [{ name: "corp" }] } };
      (d.newApps as Doc).websites = { enabled: false };
    });
    assert.ok(!(validateFile("instance", offExternal).checks ?? []).some((c) => c.path.startsWith("newApps.websites")));
  });
});

describe("platform.yaml of a website (app-manifest.schema.json, ADR-0080)", () => {
  it("has three lines and nothing of a container; the retired website block still parses (PC074 judges it)", () => {
    assert.deepEqual(validateData("manifest", { schemaVersion: "1.0-draft", app: "hotel-news", kind: "website" }), []);
    assert.deepEqual(validateData("manifest", { schemaVersion: "1.0-draft", app: "hotel-news", kind: "website", website: { build: "npm", output: "dist" } }), []);
    // A website's branches are fixed (amended 2026-11-29): the default branch live, draft its draft.
    const branches = validateData("manifest", { schemaVersion: "1.0-draft", app: "hotel-news", kind: "website", deploy: { branches: ["main"] } });
    assert.match(branches.map((p) => `${p.path}: ${p.message}`).join("\n"), /^deploy: uses a value that is not allowed here/m);
    const bad = validateData("manifest", { schemaVersion: "1.0-draft", app: "hotel-news", kind: "website", build: { dockerfile: "Dockerfile" }, runtime: { port: 8080 }, secrets: ["x"], website: { output: "../etc" } });
    const paths = bad.map((p) => `${p.path}: ${p.message}`).join("\n");
    assert.match(paths, /^build: uses a value that is not allowed here/m);
    assert.match(paths, /^runtime: uses a value that is not allowed here/m);
    assert.match(paths, /^secrets: uses a value that is not allowed here/m);
    assert.match(paths, /^website\.output: has an invalid format/m);
    const app = validateData("manifest", { schemaVersion: "1.0-draft", app: "orders", website: { build: "none" } });
    assert.match(app.map((p) => `${p.path}: ${p.message}`).join("\n"), /^website: uses a value that is not allowed here/m);
  });
});
