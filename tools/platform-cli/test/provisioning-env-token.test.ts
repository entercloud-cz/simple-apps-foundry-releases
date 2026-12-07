import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { cleanupPlan } from "../src/provisioning/frontdoor-plan.js";
import { provisioningInputs } from "../src/provisioning/inputs.js";
import { listApps, buildState } from "../src/provisioning/run.js";
import { environmentToken, instanceEnv, loadInstanceFile } from "../src/provisioning/model.js";
import { cellManagedEnvironment } from "../src/provisioning/names.js";
import { planFacts, planNames } from "../src/provisioning/plan-facts.js";
import { leftInEnvironment, parseAppFacts } from "../src/provisioning/units.js";
import { FIXTURES, REPO_ROOT, tmp } from "./helpers.js";

// ADR-0084 section 3 (W4): an app environment whose token differs from its name. The names of Azure resources of the
// environment (the app resource group, the lz- and fd- records, the route and the origin group, the CAE) carry the TOKEN;
// the names of the shared scopes (Entra records, the tags, the artifact files, the messages) keep the LOGICAL name. Every
// other provisioning test runs a legacy instance, where the two are the same word, so a helper that passes the wrong one
// passes them. This instance has nonprod with the token dev and prod with the token live.
const P = join(FIXTURES, "provisioning");
const SUB = "00000000-0000-0000-0000-00000000a001";
const NOW = Date.parse("2026-11-11T12:00:00Z") / 1000;
const IMAGES = join(REPO_ROOT, "images", "images.json");
const DIGEST = (JSON.parse(readFileSync(IMAGES, "utf8")) as { images: Record<string, { digest: string }> }).images["saf-jobs"]!.digest;

const RG = "rg-contoso-app-demo-dev";
const PLATFORM_RG = "rg-contoso-apps-dev";

type Doc = Record<string, unknown>;

/** The provisioning fixture with the platform environment and role-convention tokens that differ from the names. */
function instanceWithTokens(): { dir: string; instance: string } {
  const dir = tmp("pc-token-");
  cpSync(join(P, "config"), join(dir, "config"), { recursive: true });
  const instance = join(dir, "config", "instance.yaml");
  let y = readFileSync(instance, "utf8");
  const swap = (from: string, to: string): void => {
    assert.ok(y.includes(from), `the fixture no longer contains ${JSON.stringify(from)}`);
    y = y.replace(from, to);
  };
  swap(
    "environments:\n  - name: nonprod\n    kind: nonprod\n    subscriptionId: 00000000-0000-0000-0000-00000000a001\n    networkModes:\n      externalOnly:\n        network: managed\n",
    [
      "environments:",
      "  - name: platform",
      "    kind: prod",
      "    subscriptionId: 00000000-0000-0000-0000-00000000a002",
      "    networkModes: {}",
      "    azureNames: { convention: role, token: plat }",
      "  - name: nonprod",
      "    kind: nonprod",
      "    subscriptionId: 00000000-0000-0000-0000-00000000a001",
      "    networkModes:",
      "      externalOnly:",
      "        network: managed",
      "    azureNames: { convention: role, token: dev }",
      "",
    ].join("\n"),
  );
  swap("        privateEndpointSubnetPrefix: 10.20.0.128/26\n", "        privateEndpointSubnetPrefix: 10.20.0.128/26\n    azureNames: { convention: role, token: live }\n");
  swap("hostEnvironment: prod", "hostEnvironment: platform");
  writeFileSync(instance, y);
  return { dir, instance };
}

describe("ADR-0084 W4: an app environment whose token differs from its name", () => {
  it("environmentToken: the token of the role convention, the name of the legacy one", () => {
    const { instance } = instanceWithTokens();
    const inst = loadInstanceFile(instance);
    assert.deepEqual(["platform", "nonprod", "prod"].map((n) => environmentToken(instanceEnv(inst, n))), ["plat", "dev", "live"]);
    const legacy = loadInstanceFile(join(P, "config", "instance.yaml"));
    assert.deepEqual(["nonprod", "prod"].map((n) => environmentToken(instanceEnv(legacy, n))), ["nonprod", "prod"]);
  });

  it("plan-names: the app groups and landing-zone records by token, the Entra records groups by name, none for the platform environment", () => {
    const { dir, instance } = instanceWithTokens();
    const doc = listApps({ instance, appsDir: join(dir, "config", "apps"), scope: "changed" });
    const apps = join(dir, "apps.json");
    writeFileSync(apps, JSON.stringify(doc));
    const n = planNames(instance, "nonprod", apps) as Record<string, unknown>;
    assert.equal(n.platformResourceGroup, PLATFORM_RG);
    assert.deepEqual(n.appResourceGroups, { demo: RG });
    assert.deepEqual(n.landingZoneRecords, { demo: "lz-demo-dev" });
    assert.deepEqual(n.entraResourceGroups, { nonprod: "rg-contoso-entra-nonprod", prod: "rg-contoso-entra-prod" }, "the logical name, and no group for the platform environment");
    const host = planNames(instance, "platform") as Record<string, unknown>;
    assert.equal(host.platformResourceGroup, "rg-contoso-platform-plat");
  });

  it("plan-facts: the app's group, records and CAE are found by token; the files, the tags and the Entra record keep the name", () => {
    const { dir, instance } = instanceWithTokens();
    const doc = listApps({ instance, appsDir: join(dir, "config", "apps"), scope: "changed" });
    const apps = join(dir, "apps.json");
    writeFileSync(apps, JSON.stringify(doc));
    const bulk = join(dir, "bulk");
    mkdirSync(join(bulk, "secrets"), { recursive: true });
    mkdirSync(join(bulk, "revisions"), { recursive: true });
    const put = (name: string, v: Doc[]): void => writeFileSync(join(bulk, name), JSON.stringify(v));
    const cae = `/subscriptions/${SUB}/resourceGroups/${PLATFORM_RG}/providers/Microsoft.App/managedEnvironments/${cellManagedEnvironment("contoso", "externalOnly", "dev", "01")}`;
    put("groups.json", [{ name: RG, tags: { "saf-u-lz": "v0.1.0-rc.3 0123456789ab 20261101", "saf-env": "nonprod" } }]);
    put("lz-records.json", [{
      name: "lz-demo-dev",
      properties: {
        provisioningState: "Succeeded",
        parameters: { deliveryFederation: { value: { issuer: "i", subject: "s" } }, easyAuthSecretExists: { value: true }, networkMode: { value: "externalOnly" } },
        outputs: { environmentKeyVaultName: { value: "kv-contoso-dev" }, containerAppFqdn: { value: "ca-demo.example.io" } },
      },
    }]);
    put("fd-records.json", [{ name: "fd-demo-dev", properties: { provisioningState: "Succeeded", parameters: {}, outputs: {} } }]);
    put("container-apps.json", [{ id: `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.App/containerApps/ca-demo`, tags: {}, properties: { environmentId: cae }, systemData: { lastModifiedAt: "2026-11-01T00:00:00Z" } }]);
    put("jobs.json", [{ id: `/subscriptions/${SUB}/resourceGroups/${PLATFORM_RG}/providers/Microsoft.App/jobs/caj-contoso-kvset-ext`, properties: { template: { containers: [{ image: `reg.example/saf-jobs@${DIGEST}` }] } } }]);
    put("fd-domains.json", []);
    writeFileSync(join(bulk, "secrets", "kv-contoso-dev.json"), JSON.stringify([{ name: "easyauth-demo", properties: { attributes: { created: NOW - 86_400, exp: NOW + 100 * 86_400 } } }]));
    const out = join(dir, "plan_nonprod");
    const r = planFacts({ instance, apps, env: "nonprod", bulk, images: IMAGES, out, now: NOW, runId: "7" });
    assert.deepEqual([r.apps, r.ok, r.failed], [1, 1, []], JSON.stringify(r));
    const f = parseAppFacts(JSON.parse(readFileSync(join(out, "facts", "demo.json"), "utf8")) as Doc, "facts");
    assert.equal(f.resourceGroup, RG);
    assert.deepEqual([f.lzRecord, f.frontDoorRecord, f.entraDeployment], ["ok", true, "entra-demo-nonprod"], "lz-demo-dev and fd-demo-dev found; the Entra record is named by the logical name");
    assert.deepEqual(f.tags, { "saf-u-lz": "v0.1.0-rc.3 0123456789ab 20261101", "saf-env": "nonprod" });
    const status = JSON.parse(readFileSync(join(out, "status", "demo.nonprod.json"), "utf8")) as Doc;
    assert.deepEqual([status.status, status.environment], ["ok", "nonprod"]);
    const live = JSON.parse(readFileSync(join(out, "facts", "demo.json"), "utf8")) as Doc;
    assert.equal(live.containerAppMode, "externalOnly", "the Container App runs in cae-contoso-eo-dev of rg-contoso-apps-dev: the CAE index is by token");
  });

  it("decommission: what is left of an app names the records by token and the Entra record by name", () => {
    const f = parseAppFacts({ resourceGroup: RG, resourceGroupExists: false, lzRecord: "ok", federation: true, easyAuthInLandingZone: true, frontDoorRecord: true, rangesChanged: false, tags: {} }, "facts");
    assert.deepEqual(leftInEnvironment("demo", "nonprod", "dev", { ...f, resourceGroupExists: false }, new Set(["entra-demo-nonprod"])), [
      "the landing-zone record lz-demo-dev",
      "the custom domain's record fd-demo-dev",
      "the Entra registration's record entra-demo-nonprod",
    ]);
  });

  it("fd-cleanup: the record, the route and the origin group are named by token; the plan keeps the name", () => {
    const { dir, instance } = instanceWithTokens();
    const record = join(dir, "fd-record.json");
    writeFileSync(record, JSON.stringify({
      name: "fd-demo-dev",
      properties: {
        provisioningState: "Succeeded",
        parameters: { hostName: { value: "demo.contoso.com" }, dnsZoneId: { value: "" }, retainedHostName: { value: "" }, retainedDnsZoneId: { value: "" } },
        outputs: { endpointHostName: { value: "fde-contoso-dev-abc123.z01.azurefd.net" }, frontDoorId: { value: "00000000-0000-0000-0000-0000000000f1" } },
      },
    }));
    const p = cleanupPlan({ instance, app: join(dir, "config", "apps", "demo", "app.yaml"), env: "nonprod", before: record });
    const profile = `/subscriptions/${SUB}/resourceGroups/${PLATFORM_RG}/providers/Microsoft.Cdn/profiles/afd-contoso-apps-dev`;
    assert.deepEqual([p.environmentName, p.deployment, p.resourceGroup], ["nonprod", "fd-demo-dev", PLATFORM_RG]);
    assert.equal(p.routeId, `${profile}/afdEndpoints/fde-contoso-apps-dev/routes/route-demo-dev`);
    assert.equal(p.originGroupId, `${profile}/originGroups/og-demo-dev`);
    // The record the plan reads is the one named by the token: a record under the logical name is refused.
    writeFileSync(record, readFileSync(record, "utf8").replace("fd-demo-dev", "fd-demo-nonprod"));
    assert.throws(() => cleanupPlan({ instance, app: join(dir, "config", "apps", "demo", "app.yaml"), env: "nonprod", before: record }), /expected fd-demo-dev/);
  });

  it("state: the landing-zone and custom-domain records are read by token", () => {
    const { dir, instance } = instanceWithTokens();
    const app = join(dir, "config", "apps", "demo", "app.yaml");
    const rec = (name: string): string => {
      const f = join(dir, `${name}.json`);
      writeFileSync(f, JSON.stringify({ name, properties: { provisioningState: "Succeeded", parameters: {}, outputs: { runtimeIdentityClientId: { value: "00000000-0000-0000-0000-00000000d001" }, containerAppFqdn: { value: "ca-demo.example.io" } } } }));
      return f;
    };
    const args = { instance, app, env: "nonprod", coreDir: REPO_ROOT, today: "2026-11-17" };
    const ok = buildState({ ...args, lzRecord: rec("lz-demo-dev") });
    assert.equal(ok.containerAppFqdn, "ca-demo.example.io");
    assert.throws(() => buildState({ ...args, lzRecord: rec("lz-demo-nonprod") }), /expected lz-demo-dev/);
    assert.throws(() => buildState({ ...args, fdRecord: rec("fd-demo-nonprod") }), /expected fd-demo-dev/);
  });
});

// The instance that carries the platform environment (config/examples/instance.platform.example.yaml) and the example app
// hotel-inventory, with an anonymous custom domain in nonprod. The example's tokens equal the names; `east` and `west`
// separate them again for the tests that need an environment whose token differs from its name.
describe("ADR-0084 W4: the platform example instance", () => {
  const EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.platform.example.yaml");

  function example(tokens = false): { dir: string; instance: string; app: string } {
    const dir = tmp("pc-platform-example-");
    const apps = join(dir, "apps", "hotel-inventory");
    mkdirSync(apps, { recursive: true });
    const a = parse(readFileSync(join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml"), "utf8")) as Doc & { environments: Record<string, Doc> };
    a.authentication = { mode: "anonymous" };
    a.environments.nonprod!.frontDoor = { hostName: "hotel-inventory-test.contoso.com" };
    a.environments.prod!.networkMode = "externalOnly"; // the example's prod has no externalHybrid
    writeFileSync(join(apps, "app.yaml"), stringify(a));
    let y = readFileSync(EXAMPLE, "utf8");
    if (tokens) {
      y = y.replace("    azureNames:\n      convention: role\n      token: nonprod\n", "    azureNames:\n      convention: role\n      token: east\n");
      y = y.replace("    azureNames:\n      convention: role\n      token: prod            # the same token", "    azureNames:\n      convention: role\n      token: west            # the same token");
    }
    const i = parse(y) as Doc & { authentication: Doc };
    i.authentication.enforcement = "ownerChoice";
    writeFileSync(join(dir, "instance.yaml"), stringify(i));
    return { dir, instance: join(dir, "instance.yaml"), app: join(apps, "app.yaml") };
  }

  it("plan-names reads an instance with a platform environment: no Entra records group for it, the others by name", () => {
    const { dir, instance } = example();
    const doc = listApps({ instance, appsDir: join(dir, "apps"), scope: "changed" });
    const apps = join(dir, "apps.json");
    writeFileSync(apps, JSON.stringify(doc));
    for (const env of ["nonprod", "prod"]) {
      const n = planNames(instance, env, apps) as Record<string, unknown>;
      assert.deepEqual(n.entraResourceGroups, { nonprod: "rg-contoso-entra-nonprod", prod: "rg-contoso-entra-prod" }, `${env}: the platform environment has none`);
    }
    const host = planNames(instance, "platform") as Record<string, unknown>;
    assert.equal(host.platformResourceGroup, "rg-contoso-platform-prod");
  });

  it("an apps environment whose token (east) differs from its name: plan-names, the records and the custom domain's record", () => {
    const { dir, instance, app } = example(true);
    const doc = listApps({ instance, appsDir: join(dir, "apps"), scope: "changed" });
    const apps = join(dir, "apps.json");
    writeFileSync(apps, JSON.stringify(doc));
    const n = planNames(instance, "nonprod", apps) as Record<string, unknown>;
    assert.equal((n.appResourceGroups as Record<string, string>)["hotel-inventory"], "rg-contoso-app-hotel-inventory-east");
    assert.equal((n.landingZoneRecords as Record<string, string>)["hotel-inventory"], "lz-hotel-inventory-east");
    assert.equal(n.platformResourceGroup, "rg-contoso-apps-east");
    const rec = (name: string): string => {
      const f = join(dir, `${name}.json`);
      writeFileSync(f, JSON.stringify({
        name,
        properties: {
          provisioningState: "Succeeded",
          parameters: { hostName: { value: "hotel-inventory-test.contoso.com" }, dnsZoneId: { value: "" }, retainedHostName: { value: "" }, retainedDnsZoneId: { value: "" } },
          outputs: { runtimeIdentityClientId: { value: "00000000-0000-0000-0000-00000000d001" }, containerAppFqdn: { value: "ca-hotel-inventory.example.io" }, endpointHostName: { value: "fde-contoso-east-abc123.z01.azurefd.net" } },
        },
      }));
      return f;
    };
    const args = { instance, app, env: "nonprod", coreDir: REPO_ROOT, today: "2026-11-17" };
    // The state of the apps: the record named by the token is read, one named by the logical name is refused (B2).
    assert.equal(buildState({ ...args, lzRecord: rec("lz-hotel-inventory-east") }).containerAppFqdn, "ca-hotel-inventory.example.io");
    assert.throws(() => buildState({ ...args, lzRecord: rec("lz-hotel-inventory-nonprod") }), /expected lz-hotel-inventory-east/);
    assert.throws(() => buildState({ ...args, fdRecord: rec("fd-hotel-inventory-nonprod") }), /expected fd-hotel-inventory-east/);
    // The custom domain's inputs read the last record by the token too (frontdoor.bicep names it with it).
    const inputs = (fdRecord: string): Record<string, unknown> => provisioningInputs({ step: "frontdoor", instance, app, env: "nonprod", fdRecord });
    assert.equal(inputs(rec("fd-hotel-inventory-east")).hostName, "hotel-inventory-test.contoso.com");
    assert.throws(() => inputs(rec("fd-hotel-inventory-nonprod")), /expected fd-hotel-inventory-east/);
  });
});
