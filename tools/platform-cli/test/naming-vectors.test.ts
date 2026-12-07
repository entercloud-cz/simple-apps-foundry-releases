import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as names from "../src/ado/names.js";
import * as fd from "../src/provisioning/frontdoor-plan.js";
import * as gh from "../src/github/names.js";
import { azureNamesOf, hostsApps, type AzureNames } from "../src/hosts-apps.js";
import { REFUSED_NAME_WORDS } from "../src/naming-guards.js";
import * as pn from "../src/provisioning/names.js";
import { frontDoorCustomDomainName } from "../src/validate-app.js";
import { REPO_ROOT } from "./helpers.js";

/**
 * src/ado/names.ts against the shared naming test vectors (infra/tests/naming-vectors.json, ADR-0020,
 * US03.02). infra/tests/check-naming.py evaluates naming.bicep for the same inputs and compares every
 * name with the same file, so the names the CLI computes equal the Bicep module's.
 */
interface Input {
  prefix: string;
  env: string;
  slug: string;
  /** The environment's naming input (ADR-0084): absent = a legacy environment that hosts apps, whose name is its token. */
  azureNames?: AzureNames;
  [field: string]: unknown;
}
interface Vectors {
  base: Input;
  cases: { input: Input; names: Record<string, string> }[];
  invalid: { label: string; override: Record<string, unknown> }[];
  confusable: { pairs: { label: string; a: Partial<Input>; b: Partial<Input>; collisions: string[] }[] };
}

const vectors = JSON.parse(readFileSync(join(REPO_ROOT, "infra", "tests", "naming-vectors.json"), "utf8")) as Vectors;

/**
 * Which value a name follows (ADR-0084 section 5; infra/tests/check-naming.py CLASSIFICATION holds the same classes):
 * the environment's own names take its naming input (`nameOf`), an app's and the portal's, the demo's and the network
 * modes' take its token (`tokenOf`), and the names in scopes the environments share take the logical name (`i.env`).
 * A plain string is a legacy environment's name, which is its token.
 */
const nameOf = (i: Input): AzureNames | string => i.azureNames ?? i.env;
const tokenOf = (i: Input): string => i.azureNames?.token ?? i.env;
/** A case's names that the vector doesn't hold (the platform environment has no app, mode or demo) are not compared. */
const has = (c: { names: Record<string, string> }, key: string): boolean => c.names[key] !== undefined;
/** Every key of a table is in the names of at least one case: a function whose vector no case holds tests nothing. */
function everyKeyIsTested(keys: string[]): void {
  for (const key of keys) assert.ok(vectors.cases.some((c) => has(c, key)), `no case of the vectors holds ${key}`);
}

/** Each name function of names.ts with the vector key it must reproduce. */
const PORTED: { key: string; fn: unknown; run: (i: Input) => string }[] = [
  { key: "adoServiceConnection", fn: names.adoServiceConnection, run: (i) => names.adoServiceConnection(i.slug, i.env) },
  { key: "adoEnvironment", fn: names.adoEnvironment, run: (i) => names.adoEnvironment(i.slug, i.env) },
  { key: "adoDeliveryPipeline", fn: names.adoDeliveryPipeline, run: (i) => names.adoDeliveryPipeline(i.slug) },
  { key: "adoPlatformPipeline", fn: names.adoPlatformPipeline, run: (i) => names.adoPlatformPipeline(i.env) },
  { key: "adoPlatformEnvironment", fn: names.adoPlatformEnvironment, run: (i) => names.adoPlatformEnvironment(i.env) },
  { key: "environmentIdentitiesResourceGroup", fn: names.identitiesResourceGroup, run: (i) => names.identitiesResourceGroup(i.prefix, nameOf(i)) },
  { key: "identitiesLock", fn: names.identitiesLock, run: (i) => names.identitiesLock(i.prefix) },
  { key: "provisioningServiceConnection", fn: names.provisioningServiceConnection, run: (i) => names.provisioningServiceConnection(i.env) },
  // The instance service connection for the default purpose ado, and for entra (vector keys instanceServiceConnection and entraServiceConnection).
  { key: "instanceServiceConnection", fn: names.instanceServiceConnection, run: () => names.instanceServiceConnection("ado") },
];

describe("names.ts against the shared naming vectors", () => {
  it("every name function of names.ts is in the table", () => {
    const exported = Object.values(names).filter((v) => typeof v === "function");
    for (const fn of exported) assert.ok(PORTED.some((p) => p.fn === fn), `${(fn as { name: string }).name} has no vector`);
  });

  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every name equals the vector`, () => {
      for (const p of PORTED.filter((x) => has(c, x.key))) assert.equal(p.run(c.input), c.names[p.key], p.key);
      assert.equal(names.instanceServiceConnection("entra"), c.names.entraServiceConnection);
    });
  }
  it("every key of the table is in a case of the vectors", () => everyKeyIsTested(PORTED.map((p) => p.key)));

  it("the platform environment's shared names don't repeat its word (ADR-0084 section 7)", () => {
    assert.equal(names.adoPlatformPipeline("platform"), "environment");
    assert.equal(names.adoPlatformEnvironment("platform"), "platform");
    assert.equal(names.provisioningServiceConnection("platform"), "sc-platform-provisioning");
    assert.equal(names.adoPlatformPipeline("prod"), "platform-prod");
    assert.equal(names.provisioningServiceConnection("prod"), "sc-platform-provisioning-prod");
  });

  it("rejects the instance service connection purposes the vectors list as invalid", () => {
    const purposes = vectors.invalid.map((v) => v.override.scPurpose).filter((p): p is string => typeof p === "string");
    assert.ok(purposes.length >= 2);
    for (const purpose of purposes) assert.throws(() => names.instanceServiceConnection(purpose as "ado"), /unknown purpose/, purpose);
  });
});

/**
 * The Front Door names provisioning's cleanup computes (src/provisioning/frontdoor-plan.ts, ADR-0010
 * amended 2026-11-11) against the same vectors.
 */
describe("frontdoor-plan.ts names against the shared naming vectors", () => {
  const zone = (i: Input): string => (typeof i.dnsZone === "string" ? i.dnsZone : "contoso.com");
  const FD: { key: string; run: (i: Input) => string }[] = [
    { key: "environmentResourceGroup", run: (i) => fd.platformResourceGroup(i.prefix, nameOf(i)) },
    { key: "environmentFrontDoorProfile", run: (i) => fd.frontDoorProfile(i.prefix, nameOf(i)) },
    { key: "environmentFrontDoorEndpoint", run: (i) => fd.frontDoorEndpoint(i.prefix, nameOf(i)) },
    { key: "frontDoorOriginGroup", run: (i) => fd.frontDoorOriginGroup(i.slug, tokenOf(i)) },
    { key: "frontDoorRoute", run: (i) => fd.frontDoorRoute(i.slug, tokenOf(i)) },
    { key: "frontDoorDeployment", run: (i) => fd.frontDoorDeployment(i.slug, tokenOf(i)) },
    { key: "frontDoorCustomDomain", run: (i) => fd.frontDoorCustomDomain(i.host as string) },
    { key: "frontDoorValidationRecord", run: (i) => fd.frontDoorValidationRecord(i.host as string) },
    { key: "dnsHostRecord", run: (i) => fd.dnsRelativeRecordName(i.host as string, zone(i)) },
    { key: "dnsValidationRecord", run: (i) => fd.dnsRelativeRecordName(fd.frontDoorValidationRecord(i.host as string), zone(i)) },
  ];
  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every Front Door name equals the vector`, () => {
      for (const p of FD.filter((x) => has(c, x.key))) assert.equal(p.run(c.input), c.names[p.key], p.key);
    });
  }
  it("every key of the table is in a case of the vectors", () => everyKeyIsTested(FD.map((p) => p.key)));
  it("refuses a record at the zone apex or outside the zone, as naming.bicep does", () => {
    assert.throws(() => fd.dnsRelativeRecordName("contoso.com", "contoso.com"), /not below the DNS zone/);
    assert.throws(() => fd.dnsRelativeRecordName("app.fabrikam.com", "contoso.com"), /not below the DNS zone/);
  });
});

/**
 * The names the provisioning plan computes for every app of an environment (src/provisioning/names.ts,
 * ADR-0050) against the same vectors, and the invalid inputs naming.bicep refuses.
 */
describe("provisioning/names.ts against the shared naming vectors", () => {
  const PLAN: { key: string; fn: unknown; run: (i: Input) => string }[] = [
    { key: "appResourceGroup", fn: pn.appResourceGroup, run: (i) => pn.appResourceGroup(i.prefix, i.slug, tokenOf(i)) },
    { key: "containerApp", fn: pn.containerApp, run: (i) => pn.containerApp(i.slug) },
    { key: "registryRepository", fn: pn.registryRepository, run: (i) => pn.registryRepository(i.slug) },
    { key: "provisioningDeployment", fn: pn.provisioningDeployment, run: (i) => pn.provisioningDeployment(i.slug, tokenOf(i)) },
    { key: "releaseDeployment", fn: pn.releaseDeployment, run: (i) => pn.releaseDeployment(i.slug) },
    { key: "frontDoorDeployment", fn: pn.frontDoorDeployment, run: (i) => pn.frontDoorDeployment(i.slug, tokenOf(i)) },
    { key: "entraDeployment", fn: pn.entraDeployment, run: (i) => pn.entraDeployment(i.slug, i.env) },
    { key: "entraResourceGroup", fn: pn.entraResourceGroup, run: (i) => pn.entraResourceGroup(i.prefix) },
    { key: "entraEnvironmentResourceGroup", fn: pn.entraEnvironmentResourceGroup, run: (i) => pn.entraEnvironmentResourceGroup(i.prefix, i.env) },
    // The environment's own names take its naming input (ADR-0084 R1, R2).
    { key: "environmentResourceGroup", fn: pn.platformResourceGroup, run: (i) => pn.platformResourceGroup(i.prefix, nameOf(i)) },
    // The deployments the onboarding script reads its state from (ADR-0066).
    { key: "environmentDeployment", fn: pn.platformDeployment, run: (i) => pn.platformDeployment(i.prefix, nameOf(i)) },
    { key: "bootstrapDeployment", fn: pn.bootstrapDeployment, run: (i) => pn.bootstrapDeployment(i.prefix, nameOf(i)) },
    { key: "entraAuditDeployment", fn: pn.entraAuditDeployment, run: (i) => pn.entraAuditDeployment(i.prefix) },
    { key: "dnsZoneResourceGroup", fn: pn.dnsZoneResourceGroup, run: (i) => pn.dnsZoneResourceGroup(i.prefix) },
    { key: "portalDeployment", fn: pn.portalDeployment, run: (i) => pn.portalDeployment(i.prefix, tokenOf(i)) },
    // The portal registration's record takes the host's naming input (the case is the host); section 9.
    { key: "hostPortalEntraDeployment", fn: pn.portalEntraDeployment, run: (i) => pn.portalEntraDeployment(nameOf(i)) },
    // The hosted portal demo (ADR-0079): what instance.sh reads and writes. The case's environment is the demo's too.
    { key: "demoDeployment", fn: pn.demoDeployment, run: (i) => pn.demoDeployment(i.prefix, tokenOf(i)) },
    { key: "hostDemoEntraDeployment", fn: pn.demoEntraDeployment, run: (i) => pn.demoEntraDeployment(i.env, nameOf(i)) },
    { key: "demoResourceGroup", fn: pn.demoResourceGroup, run: (i) => pn.demoResourceGroup(i.prefix, tokenOf(i)) },
    { key: "demoContainerApp", fn: pn.demoContainerApp, run: (i) => pn.demoContainerApp(i.prefix, tokenOf(i)) },
    { key: "demoEasyAuthSecret", fn: pn.demoEasyAuthSecret, run: () => pn.demoEasyAuthSecret() },
    { key: "easyAuthSecret", fn: pn.easyAuthSecret, run: (i) => pn.easyAuthSecret(i.slug) },
    { key: "platformJobKvsetExt", fn: pn.platformJob, run: (i) => pn.platformJob(i.prefix, "kvset", "externalOnly") },
    { key: "caeExt", fn: pn.managedEnvironment, run: (i) => pn.managedEnvironment(i.prefix, "externalOnly", tokenOf(i)) },
    // ADR-0053: a capacity cell's CAE and jobs (the vectors' cell, else 02), cell 01 keeping the names above.
    { key: "caeHybCell", fn: pn.cellManagedEnvironment, run: (i) => pn.cellManagedEnvironment(i.prefix, "externalHybrid", tokenOf(i), (i as { cell?: string }).cell ?? "02") },
    { key: "platformJobKvsetExtCell", fn: pn.cellPlatformJob, run: (i) => pn.cellPlatformJob(i.prefix, "kvset", "externalOnly", (i as { cell?: string }).cell ?? "02") },
    // ADR-0061: the vectors hold incarnation 0 (no key), 1 and 12.
    { key: "entraApplicationUniqueName", fn: pn.entraApplicationUniqueName, run: (i) => pn.entraApplicationUniqueName(i.prefix, i.slug, i.env, typeof i.incarnation === "number" ? i.incarnation : 0) },
    // ADR-0077: role Reader unless the case names one (the vectors hold Abcdefghi.jklmnopqrs at incarnation 12).
    { key: "appGroupUniqueName", fn: pn.appGroupUniqueName, run: (i) => pn.appGroupUniqueName(i.prefix, i.slug, i.envKind as string, typeof i.role === "string" ? i.role : "Reader", typeof i.incarnation === "number" ? i.incarnation : 0) },
    { key: "appGroupDisplayName", fn: pn.appGroupDisplayName, run: (i) => pn.appGroupDisplayName("SAF - App", "Hotel Inventory", i.envKind as string, "Reader") },
  ];
  // No naming.bicep twin, so no vector key of its own: the bootstrap record from before ADR-0084, which instance.sh looks for and
  // never writes. For a legacy environment it equals naming.bicep's bootstrapDeployment (checked below, against the vectors).
  const TS_ONLY: unknown[] = [pn.legacyBootstrapDeployment];
  it("every name function of names.ts is in the table", () => {
    for (const fn of Object.values(pn).filter((v) => typeof v === "function")) assert.ok(PLAN.some((p) => p.fn === fn) || TS_ONLY.includes(fn), `${(fn as { name: string }).name} has no vector`);
  });
  it("the bootstrap record from before ADR-0084 is the legacy environment's bootstrapDeployment, and holds for the name platform too", () => {
    const legacy = vectors.cases.filter((c) => c.input.azureNames === undefined && has(c, "bootstrapDeployment"));
    assert.ok(legacy.length > 0, "the vectors have a legacy case");
    for (const c of legacy) assert.equal(pn.legacyBootstrapDeployment(c.input.prefix, c.input.env), c.names.bootstrapDeployment, `${c.input.prefix}/${c.input.env}`);
    assert.equal(pn.legacyBootstrapDeployment("contoso", "platform"), "bootstrap-contoso-platform");
  });
  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every plan name equals the vector`, () => {
      for (const p of PLAN.filter((x) => has(c, x.key))) assert.equal(p.run(c.input), c.names[p.key], p.key);
      assert.equal(pn.platformJob(c.input.prefix, "kvset", "externalHybrid"), c.names.platformJobKvsetHyb);
      assert.equal(pn.platformJob(c.input.prefix, "dbinit", "externalOnly"), c.names.platformJobDbinitExt);
      if (has(c, "caeHyb")) {
        assert.equal(pn.managedEnvironment(c.input.prefix, "externalHybrid", tokenOf(c.input)), c.names.caeHyb);
        assert.equal(pn.cellManagedEnvironment(c.input.prefix, "externalOnly", tokenOf(c.input), "01"), c.names.caeExt, "cell 01 is today's name");
      }
      assert.equal(pn.cellPlatformJob(c.input.prefix, "kvset", "externalOnly", "01"), c.names.platformJobKvsetExtCell01);
    });
  }
  it("every key of the table is in a case of the vectors", () => everyKeyIsTested(PLAN.map((p) => p.key)));
  it("refuses the inputs naming.bicep refuses", () => {
    for (const v of vectors.invalid) {
      const i = { ...vectors.base, ...v.override } as Input;
      if (!("prefix" in v.override || "slug" in v.override || "env" in v.override || "azureNames" in v.override)) continue;
      assert.throws(() => {
        // An environment's naming input is refused by its own names; the platform environment named for an app environment has no Entra records group.
        if ("azureNames" in v.override) {
          pn.platformResourceGroup(i.prefix, nameOf(i));
          pn.bootstrapDeployment(i.prefix, nameOf(i));
          pn.entraEnvironmentResourceGroup(i.prefix, i.env);
        } else pn.appResourceGroup(i.prefix, i.slug, i.env);
      }, /naming:/, v.label);
    }
    assert.throws(() => pn.entraEnvironmentResourceGroup("contoso", "platform"), /no Entra records group/);
    assert.throws(() => pn.platformResourceGroup("contoso", { convention: "legacy", role: "platform", token: "prod" }), /never in the legacy convention/);
    assert.throws(() => pn.platformResourceGroup("contoso", { convention: "role", role: "apps", token: "Prod" }), /invalid environment token/);
    assert.throws(() => pn.platformJob("contoso", "kvset", "internal"), /unknown network mode/);
    const negative = vectors.invalid.find((v) => v.override.incarnation !== undefined);
    assert.ok(negative, "the vectors list a negative incarnation");
    assert.throws(() => pn.entraApplicationUniqueName("contoso", "hotel-inventory", "nonprod", negative.override.incarnation as number), /naming: incarnation/);
    for (const v of vectors.invalid.filter((x) => x.override.role !== undefined || x.override.envKind !== undefined)) {
      const i = { ...vectors.base, ...v.override } as Input;
      assert.throws(() => pn.appGroupUniqueName(i.prefix, i.slug, i.envKind as string, typeof i.role === "string" ? i.role : "Reader", 0), /naming:/, v.label);
    }
  });
  it("the uniqueName's shape (ENTRA_UNIQUE_NAME_RE) matches every vector, and only an incarnation above 0 has --", () => {
    for (const c of vectors.cases.filter((x) => has(x, "entraApplicationUniqueName"))) {
      const name = c.names.entraApplicationUniqueName!;
      assert.match(name, pn.ENTRA_UNIQUE_NAME_RE);
      assert.equal(name.includes("--"), typeof c.input.incarnation === "number" && c.input.incarnation > 0, name);
    }
    for (const bad of ["contoso-demo-dev--i0", "contoso-demo-dev--i01", "contoso-demo-dev--x1", "contoso-demo--dev", "contoso-demo-dev--i"]) assert.doesNotMatch(bad, pn.ENTRA_UNIQUE_NAME_RE, bad);
  });
});

/**
 * The custom-domain name `platform validate app` compares across apps (src/validate-app.ts, ADR-0052):
 * equal to naming.bicep for every vector, and equal for a confusable pair exactly when check-naming.py
 * finds frontDoorCustomDomain among the pair's collisions.
 */
describe("validate-app.ts frontDoorCustomDomainName against the shared naming vectors", () => {
  it("equals frontDoorCustomDomain of every vector", () => {
    for (const c of vectors.cases.filter((x) => has(x, "frontDoorCustomDomain"))) assert.equal(frontDoorCustomDomainName(c.input.host as string), c.names.frontDoorCustomDomain);
  });
  it("collides for exactly the confusable pairs that list it", () => {
    const host = (x: Partial<Input>): string => (x.host ?? vectors.base.host) as string;
    for (const p of vectors.confusable.pairs) {
      assert.equal(frontDoorCustomDomainName(host(p.a)) === frontDoorCustomDomainName(host(p.b)), p.collisions.includes("frontDoorCustomDomain"), p.label);
    }
  });
});

/**
 * The GitHub names (ADR-0081 section 3, US16.06): src/github/names.ts against the same vectors, and the inputs
 * naming.bicep refuses for them (the slugs core and platform-config, an unknown App role).
 */
describe("github/names.ts against the shared naming vectors", () => {
  const GH: { key: string; fn: unknown; run: (i: Input) => string }[] = [
    { key: "githubRepository", fn: gh.githubRepository, run: (i) => gh.githubRepository(i.prefix, i.slug) },
    { key: "githubAppTeam", fn: gh.githubAppTeam, run: (i) => gh.githubAppTeam(i.prefix, i.slug) },
    { key: "githubPlatformConfigRepository", fn: gh.githubPlatformConfigRepository, run: (i) => gh.githubPlatformConfigRepository(i.prefix) },
    { key: "githubCoreRepository", fn: gh.githubCoreRepository, run: (i) => gh.githubCoreRepository(i.prefix) },
    { key: "githubPlatformTeam", fn: gh.githubPlatformTeam, run: (i) => gh.githubPlatformTeam(i.prefix) },
    { key: "githubAppEnvironment", fn: gh.githubAppEnvironment, run: (i) => gh.githubAppEnvironment(i.env) },
    { key: "githubPlatformEnvironment", fn: gh.githubPlatformEnvironment, run: (i) => gh.githubPlatformEnvironment(i.env) },
    { key: "githubPlatformPlanEnvironment", fn: gh.githubPlatformPlanEnvironment, run: (i) => gh.githubPlatformPlanEnvironment(i.env) },
    { key: "githubEntraEnvironment", fn: gh.githubEntraEnvironment, run: (i) => gh.githubEntraEnvironment(i.env) },
    { key: "githubPlatformCredential", fn: gh.githubPlatformCredential, run: (i) => gh.githubPlatformCredential(i.env) },
    { key: "githubPlatformPlanCredential", fn: gh.githubPlatformPlanCredential, run: (i) => gh.githubPlatformPlanCredential(i.env) },
    { key: "githubWorkflowsRuleset", fn: gh.githubWorkflowsRuleset, run: (i) => gh.githubWorkflowsRuleset(i.prefix) },
    { key: "githubPlatformConfigRuleset", fn: gh.githubPlatformConfigRuleset, run: (i) => gh.githubPlatformConfigRuleset(i.prefix) },
    { key: "githubPlatformConfigReviewRuleset", fn: gh.githubPlatformConfigReviewRuleset, run: (i) => gh.githubPlatformConfigReviewRuleset(i.prefix) },
    { key: "githubCoreTagsRuleset", fn: gh.githubCoreTagsRuleset, run: (i) => gh.githubCoreTagsRuleset(i.prefix) },
    { key: "githubCoreTagCreationRuleset", fn: gh.githubCoreTagCreationRuleset, run: (i) => gh.githubCoreTagCreationRuleset(i.prefix) },
    { key: "githubCallerFile", fn: gh.githubCallerFile, run: () => gh.githubCallerFile() },
    { key: "githubInstanceProperty", fn: gh.githubInstanceProperty, run: () => gh.githubInstanceProperty() },
    { key: "githubAppAutomation", fn: gh.githubApp, run: (i) => gh.githubApp(String(i.githubOrganization ?? "contoso-it"), i.prefix, "automation") },
    { key: "githubAppPortal", fn: gh.githubApp, run: (i) => gh.githubApp(String(i.githubOrganization ?? "contoso-it"), i.prefix, "portal") },
    { key: "githubAppAutomationLongOrganization", fn: gh.githubApp, run: (i) => gh.githubApp("Contoso-EU-Holding-West", i.prefix, "automation") },
    { key: "githubAppPortalLongOrganization", fn: gh.githubApp, run: (i) => gh.githubApp("Contoso-EU-Holding-West", i.prefix, "portal") },
    { key: "githubAppKeyAutomation", fn: gh.githubAppKey, run: () => gh.githubAppKey("automation") },
    { key: "githubAppKeyPortal", fn: gh.githubAppKey, run: () => gh.githubAppKey("portal") },
  ];
  it("every name function of github/names.ts is in the table", () => {
    for (const fn of Object.values(gh).filter((v) => typeof v === "function")) assert.ok(GH.some((g) => g.fn === fn), `${(fn as { name: string }).name} has no vector`);
  });
  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every GitHub name equals the vector`, () => {
      for (const g of GH.filter((x) => has(c, x.key))) assert.equal(g.run(c.input), c.names[g.key], g.key);
    });
  }
  it("every key of the table is in a case of the vectors", () => everyKeyIsTested(GH.map((p) => p.key)));
  it("the platform environment has the shared names without its doubled word, and no Entra environment", () => {
    assert.deepEqual(
      [gh.githubPlatformEnvironment("platform"), gh.githubPlatformPlanEnvironment("platform"), gh.githubPlatformCredential("platform"), gh.githubPlatformPlanCredential("platform")],
      ["platform", "platform-plan", "github-platform", "github-platform-plan"],
    );
    assert.throws(() => gh.githubEntraEnvironment("platform"), /no Entra environment/);
  });
  it("refuses the inputs naming.bicep refuses", () => {
    const slugs = vectors.invalid.map((v) => (v.override as { githubSlug?: unknown }).githubSlug).filter((x): x is string => typeof x === "string");
    assert.deepEqual(slugs.sort(), [...gh.GITHUB_RESERVED_SLUGS].sort(), "the vectors list exactly the slugs GitHub reserves");
    for (const slug of slugs) {
      assert.throws(() => gh.githubRepository("contoso", slug), /naming: the app slug .* is reserved on GitHub/);
      assert.throws(() => gh.githubAppTeam("contoso", slug), /reserved on GitHub/);
    }
    const roles = vectors.invalid.map((v) => (v.override as { githubAppRole?: unknown }).githubAppRole).filter((x): x is string => typeof x === "string");
    assert.ok(roles.length > 0, "the vectors list an unknown App role");
    for (const r of roles) {
      assert.throws(() => gh.githubApp("contoso-it", "contoso", r), /naming: unknown GitHub App role/);
      assert.throws(() => gh.githubAppKey(r), /unknown GitHub App role/);
    }
    const orgs = vectors.invalid.map((v) => (v.override as { githubOrganization?: unknown }).githubOrganization).filter((x): x is string => typeof x === "string");
    assert.ok(orgs.length > 0, "the vectors list an invalid organisation");
    for (const o of orgs) assert.throws(() => gh.githubApp(o, "contoso", "portal"), /naming: invalid GitHub organisation/);
    for (const v of vectors.invalid.filter((x) => ("prefix" in x.override || "slug" in x.override || "env" in x.override) && !("azureNames" in x.override))) {
      const i = { ...vectors.base, ...v.override } as Input;
      assert.throws(() => {
        gh.githubRepository(i.prefix, i.slug);
        gh.githubAppEnvironment(i.env);
      }, /naming:/, v.label);
    }
  });
});

/**
 * The environment's naming input (ADR-0084 sections 1 and 2) and the refused words (section 4). The platform environment
 * is `!hostsApps(env)`: the role follows the modes, never the name.
 */
describe("azureNamesOf and the refused words", () => {
  const apps = { externalOnly: {} };
  it("a missing azureNames is the legacy convention with the environment's name as its token", () => {
    assert.deepEqual(azureNamesOf({ name: "prod", networkModes: apps }), { convention: "legacy", role: "apps", token: "prod" });
    assert.deepEqual(azureNamesOf({ name: "prod", networkModes: apps, azureNames: { convention: "legacy" } }), { convention: "legacy", role: "apps", token: "prod" });
  });
  it("the role convention carries its token, and the role follows the modes", () => {
    assert.deepEqual(azureNamesOf({ name: "staging", networkModes: apps, azureNames: { convention: "role", token: "east" } }), { convention: "role", role: "apps", token: "east" });
    assert.deepEqual(azureNamesOf({ name: "platform", networkModes: {}, azureNames: { convention: "role", token: "prod" } }), { convention: "role", role: "platform", token: "prod" });
    assert.equal(hostsApps({ networkModes: {} }), false);
    assert.throws(() => azureNamesOf({ name: "prod", networkModes: apps, azureNames: { convention: "role" } }), /needs a token/);
  });
  it("the vectors' cases are their own naming input", () => {
    for (const c of vectors.cases) {
      const env = { name: c.input.env, networkModes: c.input.azureNames?.role === "platform" ? {} : apps, azureNames: c.input.azureNames };
      assert.deepEqual(azureNamesOf(env), c.input.azureNames ?? { convention: "legacy", role: "apps", token: c.input.env }, c.input.env);
    }
  });
  it("the CLI's refused words are the schema's, never saf, prod or nonprod", () => {
    const schema = JSON.parse(readFileSync(join(REPO_ROOT, "config", "schema", "instance.schema.json"), "utf8")) as { $defs: { refusedWords: { enum: string[] } } };
    assert.deepEqual([...REFUSED_NAME_WORDS].sort(), [...schema.$defs.refusedWords.enum].sort());
    for (const word of ["saf", "prod", "nonprod"]) assert.ok(!REFUSED_NAME_WORDS.includes(word), word);
    for (const word of ["platform", "apps", "portal", "demo", "rg", "kv", "c01", "c99"]) assert.ok(REFUSED_NAME_WORDS.includes(word), word);
  });
});
