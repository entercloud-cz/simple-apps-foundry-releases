import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as names from "../src/ado/names.js";
import * as fd from "../src/provisioning/frontdoor-plan.js";
import * as gh from "../src/github/names.js";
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
  [field: string]: unknown;
}
interface Vectors {
  base: Input;
  cases: { input: Input; names: Record<string, string> }[];
  invalid: { label: string; override: Record<string, unknown> }[];
  confusable: { pairs: { label: string; a: Partial<Input>; b: Partial<Input>; collisions: string[] }[] };
}

const vectors = JSON.parse(readFileSync(join(REPO_ROOT, "infra", "tests", "naming-vectors.json"), "utf8")) as Vectors;

/** Each name function of names.ts with the vector key it must reproduce. */
const PORTED: { key: string; fn: unknown; run: (i: Input) => string }[] = [
  { key: "adoServiceConnection", fn: names.adoServiceConnection, run: (i) => names.adoServiceConnection(i.slug, i.env) },
  { key: "adoEnvironment", fn: names.adoEnvironment, run: (i) => names.adoEnvironment(i.slug, i.env) },
  { key: "adoDeliveryPipeline", fn: names.adoDeliveryPipeline, run: (i) => names.adoDeliveryPipeline(i.slug) },
  { key: "adoPlatformPipeline", fn: names.adoPlatformPipeline, run: (i) => names.adoPlatformPipeline(i.env) },
  { key: "adoPlatformEnvironment", fn: names.adoPlatformEnvironment, run: (i) => names.adoPlatformEnvironment(i.env) },
  { key: "identitiesResourceGroup", fn: names.identitiesResourceGroup, run: (i) => names.identitiesResourceGroup(i.prefix, i.env) },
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
      for (const p of PORTED) assert.equal(p.run(c.input), c.names[p.key], p.key);
      assert.equal(names.instanceServiceConnection("entra"), c.names.entraServiceConnection);
    });
  }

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
    { key: "platformResourceGroup", run: (i) => fd.platformResourceGroup(i.prefix, i.env) },
    { key: "frontDoorProfile", run: (i) => fd.frontDoorProfile(i.prefix, i.env) },
    { key: "frontDoorEndpoint", run: (i) => fd.frontDoorEndpoint(i.prefix, i.env) },
    { key: "frontDoorOriginGroup", run: (i) => fd.frontDoorOriginGroup(i.slug, i.env) },
    { key: "frontDoorRoute", run: (i) => fd.frontDoorRoute(i.slug, i.env) },
    { key: "frontDoorDeployment", run: (i) => fd.frontDoorDeployment(i.slug, i.env) },
    { key: "frontDoorCustomDomain", run: (i) => fd.frontDoorCustomDomain(i.host as string) },
    { key: "frontDoorValidationRecord", run: (i) => fd.frontDoorValidationRecord(i.host as string) },
    { key: "dnsHostRecord", run: (i) => fd.dnsRelativeRecordName(i.host as string, zone(i)) },
    { key: "dnsValidationRecord", run: (i) => fd.dnsRelativeRecordName(fd.frontDoorValidationRecord(i.host as string), zone(i)) },
  ];
  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every Front Door name equals the vector`, () => {
      for (const p of FD) assert.equal(p.run(c.input), c.names[p.key], p.key);
    });
  }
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
    { key: "appResourceGroup", fn: pn.appResourceGroup, run: (i) => pn.appResourceGroup(i.prefix, i.slug, i.env) },
    { key: "containerApp", fn: pn.containerApp, run: (i) => pn.containerApp(i.slug) },
    { key: "registryRepository", fn: pn.registryRepository, run: (i) => pn.registryRepository(i.slug) },
    { key: "provisioningDeployment", fn: pn.provisioningDeployment, run: (i) => pn.provisioningDeployment(i.slug, i.env) },
    { key: "releaseDeployment", fn: pn.releaseDeployment, run: (i) => pn.releaseDeployment(i.slug) },
    { key: "frontDoorDeployment", fn: pn.frontDoorDeployment, run: (i) => pn.frontDoorDeployment(i.slug, i.env) },
    { key: "entraDeployment", fn: pn.entraDeployment, run: (i) => pn.entraDeployment(i.slug, i.env) },
    { key: "entraResourceGroup", fn: pn.entraResourceGroup, run: (i) => pn.entraResourceGroup(i.prefix) },
    { key: "entraEnvironmentResourceGroup", fn: pn.entraEnvironmentResourceGroup, run: (i) => pn.entraEnvironmentResourceGroup(i.prefix, i.env) },
    { key: "platformResourceGroup", fn: pn.platformResourceGroup, run: (i) => pn.platformResourceGroup(i.prefix, i.env) },
    // The deployments the onboarding script reads its state from (ADR-0066).
    { key: "platformDeployment", fn: pn.platformDeployment, run: (i) => pn.platformDeployment(i.prefix, i.env) },
    { key: "portalDeployment", fn: pn.portalDeployment, run: (i) => pn.portalDeployment(i.prefix, i.env) },
    { key: "portalEntraDeployment", fn: pn.portalEntraDeployment, run: (i) => pn.portalEntraDeployment(i.env) },
    // The hosted portal demo (ADR-0079): what instance.sh reads and writes.
    { key: "demoDeployment", fn: pn.demoDeployment, run: (i) => pn.demoDeployment(i.prefix, i.env) },
    { key: "demoEntraDeployment", fn: pn.demoEntraDeployment, run: (i) => pn.demoEntraDeployment(i.env) },
    { key: "demoResourceGroup", fn: pn.demoResourceGroup, run: (i) => pn.demoResourceGroup(i.prefix, i.env) },
    { key: "demoContainerApp", fn: pn.demoContainerApp, run: (i) => pn.demoContainerApp(i.prefix, i.env) },
    { key: "demoEasyAuthSecret", fn: pn.demoEasyAuthSecret, run: () => pn.demoEasyAuthSecret() },
    { key: "easyAuthSecret", fn: pn.easyAuthSecret, run: (i) => pn.easyAuthSecret(i.slug) },
    { key: "platformJobKvsetExt", fn: pn.platformJob, run: (i) => pn.platformJob(i.prefix, "kvset", "externalOnly") },
    { key: "caeExt", fn: pn.managedEnvironment, run: (i) => pn.managedEnvironment(i.prefix, "externalOnly", i.env) },
    // ADR-0053: a capacity cell's CAE and jobs (the vectors' cell, else 02), cell 01 keeping the names above.
    { key: "caeHybCell", fn: pn.cellManagedEnvironment, run: (i) => pn.cellManagedEnvironment(i.prefix, "externalHybrid", i.env, (i as { cell?: string }).cell ?? "02") },
    { key: "platformJobKvsetExtCell", fn: pn.cellPlatformJob, run: (i) => pn.cellPlatformJob(i.prefix, "kvset", "externalOnly", (i as { cell?: string }).cell ?? "02") },
    // ADR-0061: the vectors hold incarnation 0 (no key), 1 and 12.
    { key: "entraApplicationUniqueName", fn: pn.entraApplicationUniqueName, run: (i) => pn.entraApplicationUniqueName(i.prefix, i.slug, i.env, typeof i.incarnation === "number" ? i.incarnation : 0) },
    // ADR-0077: role Reader unless the case names one (the vectors hold Abcdefghi.jklmnopqrs at incarnation 12).
    { key: "appGroupUniqueName", fn: pn.appGroupUniqueName, run: (i) => pn.appGroupUniqueName(i.prefix, i.slug, i.envKind as string, typeof i.role === "string" ? i.role : "Reader", typeof i.incarnation === "number" ? i.incarnation : 0) },
    { key: "appGroupDisplayName", fn: pn.appGroupDisplayName, run: (i) => pn.appGroupDisplayName("SAF - App", "Hotel Inventory", i.envKind as string, "Reader") },
  ];
  it("every name function of names.ts is in the table", () => {
    for (const fn of Object.values(pn).filter((v) => typeof v === "function")) assert.ok(PLAN.some((p) => p.fn === fn), `${(fn as { name: string }).name} has no vector`);
  });
  for (const c of vectors.cases) {
    it(`${c.input.prefix}/${c.input.env}/${c.input.slug}: every plan name equals the vector`, () => {
      for (const p of PLAN) assert.equal(p.run(c.input), c.names[p.key], p.key);
      assert.equal(pn.platformJob(c.input.prefix, "kvset", "externalHybrid"), c.names.platformJobKvsetHyb);
      assert.equal(pn.platformJob(c.input.prefix, "dbinit", "externalOnly"), c.names.platformJobDbinitExt);
      assert.equal(pn.managedEnvironment(c.input.prefix, "externalHybrid", c.input.env), c.names.caeHyb);
      assert.equal(pn.cellManagedEnvironment(c.input.prefix, "externalOnly", c.input.env, "01"), c.names.caeExt, "cell 01 is today's name");
      assert.equal(pn.cellPlatformJob(c.input.prefix, "kvset", "externalOnly", "01"), c.names.platformJobKvsetExtCell01);
    });
  }
  it("refuses the inputs naming.bicep refuses", () => {
    for (const v of vectors.invalid) {
      const i = { ...vectors.base, ...v.override } as Input;
      if (!("prefix" in v.override || "slug" in v.override || "env" in v.override)) continue;
      assert.throws(() => {
        pn.appResourceGroup(i.prefix, i.slug, i.env);
      }, /naming:/, v.label);
    }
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
    for (const c of vectors.cases) {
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
    for (const c of vectors.cases) assert.equal(frontDoorCustomDomainName(c.input.host as string), c.names.frontDoorCustomDomain);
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
      for (const g of GH) assert.equal(g.run(c.input), c.names[g.key], g.key);
    });
  }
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
    for (const v of vectors.invalid.filter((x) => "prefix" in x.override || "slug" in x.override || "env" in x.override)) {
      const i = { ...vectors.base, ...v.override } as Input;
      assert.throws(() => {
        gh.githubRepository(i.prefix, i.slug);
        gh.githubAppEnvironment(i.env);
      }, /naming:/, v.label);
    }
  });
});
