import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { desiredChecksFor } from "../src/ado/plan.js";
import { listApps } from "../src/provisioning/run.js";
import { loadAppFile, loadInstanceFile } from "../src/provisioning/model.js";
import { desiredUnits, parseUnitManifest, planUnits, readAppsDoc } from "../src/provisioning/units.js";
import type { AppFacts, EnvFacts, RunPlan } from "../src/provisioning/units.js";
import { cli, FIXTURES, REPO_ROOT, tmp } from "./helpers.js";

/**
 * Public websites in provisioning (ADR-0080): the website's units (lz, frontdoor, ado; never entra, release
 * or pep), its inputs (website.bicep's landing zone, frontdoor.bicep with the website's generation), what
 * `platform provisioning apps` carries, the plan of a new website, and its decommissioning (the stop is the
 * lz unit's retire). A website runs in one environment (ADR-0080 amended 2026-11-29): here nonprod, whose
 * instance entry has no promoteFrom; prod (which promotes from nonprod for apps) has no units of it.
 */
const P = join(FIXTURES, "provisioning");
const CORE = "v0.1.0-rc.3";
const TODAY = "2026-11-20";
const NOW = Math.floor(Date.parse(`${TODAY}T22:30:00Z`) / 1000);

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The fixture platform-config with apps/demo turned into a website, an instance that offers it and Front Door. */
function config(changeApp?: (a: Doc) => void): { instance: string; apps: string; appFile: string } {
  const dir = join(tmp("pc-website-"), "platform-config");
  cpSync(join(P, "config"), dir, { recursive: true });
  const ip = join(dir, "instance.yaml");
  const ap = join(dir, "apps", "demo", "app.yaml");
  const i = parse(readFileSync(ip, "utf8")) as Doc;
  i.coreVersion = CORE;
  i.dns = { zones: [{ name: "contoso.com", provider: "manual", allowedEnvironments: ["nonprod", "prod"] }] };
  i.frontDoor = { mode: "managed", managed: { profiles: [{ environment: "nonprod" }, { environment: "prod" }] } };
  i.newApps = { ...(i.newApps ?? {}), websites: { enabled: true } };
  writeFileSync(ip, stringify(i));
  const a = parse(readFileSync(ap, "utf8")) as Doc;
  a.kind = "website";
  a.authentication = { mode: "anonymous" };
  a.environments = {
    nonprod: { frontDoor: { hostName: "demo-test.contoso.com" }, budget: { monthlyAmount: 5 } },
  };
  changeApp?.(a);
  writeFileSync(ap, stringify(a));
  const apps = join(dir, "apps.json");
  writeFileSync(apps, JSON.stringify(listApps({ instance: ip, appsDir: join(dir, "apps"), scope: "changed" })));
  return { instance: ip, apps, appFile: ap };
}

describe("provisioning a public website (ADR-0080)", () => {
  it("platform provisioning apps carries the kind, and no network mode or cell", () => {
    const c = config();
    const doc = JSON.parse(readFileSync(c.apps, "utf8")) as Doc;
    const demo = doc.apps.find((x: Doc) => x.slug === "demo");
    assert.equal(demo.kind, "website");
    assert.deepEqual(demo.networkModes, {});
    assert.deepEqual(demo.cells, {});
    assert.deepEqual(demo.frontDoorHosts, { nonprod: "demo-test.contoso.com" });
    assert.equal(readAppsDoc(c.apps).apps[0]!.kind, "website");
  });

  it("its units are lz, frontdoor and ado; never entra, release or pep", () => {
    const d = desiredUnits(config()).apps.demo!;
    assert.deepEqual(d.problems, []);
    assert.deepEqual(Object.keys(d.environments), ["nonprod"], "its one environment");
    assert.deepEqual(Object.keys(d.environments.nonprod!), ["lz", "frontdoor"]);
    assert.match(d.ado!, /^[0-9a-f]{64}$/);
  });

  it("the website's documents and budget change lz only; its host changes frontdoor only", () => {
    const base = desiredUnits(config()).apps.demo!;
    const docs = desiredUnits(config((a) => (a.website = { notFoundDocument: "missing.html" }))).apps.demo!;
    assert.notEqual(docs.environments.nonprod!.lz, base.environments.nonprod!.lz);
    assert.equal(docs.environments.nonprod!.frontdoor, base.environments.nonprod!.frontdoor);
    const host = desiredUnits(config((a) => (a.environments.nonprod.frontDoor.hostName = "news-test.contoso.com"))).apps.demo!;
    assert.equal(host.environments.nonprod!.lz, base.environments.nonprod!.lz);
    assert.notEqual(host.environments.nonprod!.frontdoor, base.environments.nonprod!.frontdoor);
  });

  it("inputs: lz renders website.bicep's inputs; frontdoor names the generation, not a network mode; entra, release and pep are refused", () => {
    const c = config();
    const state = join(tmp(), "state.json");
    writeFileSync(state, JSON.stringify({ ado: null, budgetStartDate: "2026-11-01" }));
    const out = join(tmp(), "lz.json");
    const r = cli(["provisioning", "inputs", "--step", "lz", "--instance", c.instance, "--app", c.appFile, "--env", "nonprod", "--state", state, "--output", out]);
    assert.equal(r.code, 0, r.stderr);
    const lz = JSON.parse(readFileSync(out, "utf8")) as Doc;
    assert.deepEqual(lz.website, { indexDocument: "index.html", notFoundDocument: "404.html" });
    assert.equal(lz.deliveryFederation, null);
    assert.equal(lz.budget.amount, 5);
    for (const k of ["networkMode", "cell", "data", "easyAuthSecretExists", "vaultGeneration"]) assert.ok(!(k in lz), k);
    const fdOut = join(tmp(), "fd.json");
    const f = cli(["provisioning", "inputs", "--step", "frontdoor", "--instance", c.instance, "--app", c.appFile, "--env", "nonprod", "--output", fdOut]);
    assert.equal(f.code, 0, f.stderr);
    const fd = JSON.parse(readFileSync(fdOut, "utf8")) as Doc;
    assert.deepEqual([fd.networkMode, fd.cell, fd.website, fd.hostName], [null, null, { generation: 0 }, "demo-test.contoso.com"]);
    for (const step of ["entra", "release", "portal-endpoint"]) {
      const x = cli(["provisioning", "inputs", "--step", step, "--instance", c.instance, "--app", c.appFile, "--env", "nonprod", ...(step === "portal-endpoint" ? [] : ["--state", state]), ...(step === "release" ? ["--mode", "bootstrap"] : []), "--output", join(tmp(), "x.json")]);
      assert.equal(x.code, 1, step);
      assert.match(x.stderr, /is a public website \(ADR-0080\): it has no/, step);
    }
    const prep = cli(["provisioning", "inputs", "--step", "lz", "--prepare-from", "externalOnly", "--instance", c.instance, "--app", c.appFile, "--env", "nonprod", "--state", state, "--output", out]);
    assert.equal(prep.code, 1);
    assert.match(prep.stderr, /a website, which has no network mode to change/);
  });

  it("the example inputs of hotel-news equal infra/app/provisioning/examples (check-infra.py snapshots them)", () => {
    const ex = join(REPO_ROOT, "infra", "app", "provisioning", "examples");
    const app = join(REPO_ROOT, "config", "examples", "apps", "hotel-news", "app.yaml");
    const inst = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
    for (const [step, env, state] of [["lz", "prod", "hotel-news-prod.state.json"], ["frontdoor", "prod", ""]] as const) {
      const out = join(tmp(), "out.json");
      const r = cli(["provisioning", "inputs", "--step", step, "--env", env, "--instance", inst, "--app", app, ...(state ? ["--state", join(ex, state)] : []), "--output", out]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(readFileSync(out, "utf8"), readFileSync(join(ex, `hotel-news-${env}.${step}.json`), "utf8"), `${step} ${env}: regenerate the example`);
    }
  });

  describe("plan-units", () => {
    const manifest = parseUnitManifest(
      { schemaVersion: 1, units: Object.fromEntries(["lz", "entra", "release", "frontdoor", "pep", "ado"].map((u) => [u, { revision: 1, fingerprint: "a".repeat(64), since: "v0.1.0-rc.1" }])) },
      "units.json",
    );
    const facts = (env: string, over: Partial<AppFacts> = {}): AppFacts => ({
      resourceGroup: `rg-contoso-app-demo-${env}`,
      tags: {},
      lzRecord: "absent",
      federation: false,
      easyAuthInLandingZone: false,
      secret: null,
      frontDoorRecord: false,
      rangesChanged: false,
      entraDeployment: null,
      resourceGroupExists: false,
      containerAppStopped: null,
      ...over,
    });
    const envPlan = (env: string, f: AppFacts): EnvFacts => ({ environment: env, tagsRead: true, apps: { demo: f }, failed: [], ...(env === "prod" ? { entraRecords: [] } : {}) });
    const plan = (c: { instance: string; apps: string }, nonprod: Partial<AppFacts> = {}, prod: Partial<AppFacts> = {}): RunPlan =>
      planUnits({
        inst: loadInstanceFile(c.instance),
        apps: readAppsDoc(c.apps),
        desired: desiredUnits(c),
        manifest,
        plans: { nonprod: envPlan("nonprod", facts("nonprod", nonprod)), prod: envPlan("prod", facts("prod", prod)) },
        upgrades: { minAppVersion: "v0.1.0-rc.1", versions: {} },
        today: TODAY,
        now: NOW,
      });
    const ran = (p: RunPlan): string[] =>
      Object.entries(p.apps.demo!.environments)
        .flatMap(([env, e]) => Object.entries(e.units).filter(([, d]) => d!.run).map(([u, d]) => `${env}.${u}:${d!.action ?? "apply"}`))
        .sort();

    it("a new website runs lz, frontdoor and ado in its one environment, and nothing else", () => {
      const p = plan(config());
      assert.deepEqual(ran(p), ["nonprod.ado:apply", "nonprod.frontdoor:apply", "nonprod.lz:apply"]);
      for (const env of ["nonprod"]) {
        const u = p.apps.demo!.environments[env]!.units;
        assert.equal(u.release, undefined, `${env}: no release`);
        assert.equal(u.entra, undefined, `${env}: no entra`);
        assert.equal(u.pep, undefined, `${env}: no pep`);
      }
      assert.equal(p.stages.entraPlan, false);
    });

    it("decommissioning: the stop is lz's retire (static website off), recorded as the stop; the delete phase as an app's", () => {
      const c = config((a) => (a.decommission = { requestedOn: "2026-11-19", deleteAfter: "2026-12-19", reason: "The news moves to the intranet.", requestedBy: { objectId: "00000000-0000-0000-0000-00000000e001", displayName: "Jane Owner" } }));
      const live = { lzRecord: "ok" as const, federation: true, resourceGroupExists: true };
      const p = plan(c, live, live);
      for (const env of ["nonprod"]) {
        const e = p.apps.demo!.environments[env]!;
        assert.equal(e.units.lz!.run, true, env);
        assert.equal(e.units.lz!.action, "retire", env);
        assert.equal(e.units.release, undefined);
        assert.equal(e.units.frontdoor?.run ?? false, false, `${env}: frontdoor frozen`);
        assert.match(e.retired!.record ?? "", /^\d{8}$/);
      }
      assert.equal(p.apps.demo!.decommission!.phase, "retired");
      assert.equal(p.stages.lz_nonprod, true);
      assert.equal(p.stages.post_nonprod, false, "a website's stop is azure_<env>'s alone");
    });
  });
});

describe("Azure DevOps checks of a public website (ADR-0080 amended 2026-11-29)", () => {
  it("never an Approval, in any environment kind; Branch control with its branch draft on both resources", () => {
    const instPath = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
    const inst = loadInstanceFile(instPath);
    const site = loadAppFile(join(REPO_ROOT, "config", "examples", "apps", "hotel-news", "app.yaml"), instPath);
    const ctx = { approvers: ["00000000-0000-0000-0000-00000000f001"], selfApproval: false, configDefaultBranch: "refs/heads/main" };
    const prod = inst.environments.find((e) => e.kind === "prod")!;
    for (const type of ["environment", "endpoint"] as const) {
      const checks = desiredChecksFor(inst as never, site, prod, type, ctx);
      assert.deepEqual(checks.map((c) => c.label), type === "environment" ? ["Required template", "Exclusive lock", "Branch control"] : ["Required template", "Branch control"], type);
      const branch = checks.find((c) => c.label === "Branch control")!;
      const inputs = (branch.settings as { inputs: { allowedBranches: string } }).inputs;
      assert.deepEqual(inputs.allowedBranches.split(","), ["refs/heads/main", "refs/heads/draft", "refs/tags/v*"]);
    }
    // An app's prod environment keeps its Approval.
    const app = loadAppFile(join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml"), instPath);
    assert.ok(desiredChecksFor(inst as never, app, prod, "environment", ctx).some((c) => c.label === "Approval"));
  });
});
