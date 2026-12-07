import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { cli, git, REPO_ROOT, tmp } from "./helpers.js";
import { pipe, readJsonFile } from "./pipeline-helpers.js";
import { validateAppDefinition, validateInstanceDefinition } from "../src/index.js";
import type { AppDefinitionProblem } from "../src/index.js";
import { onboardingInstance, planContextOf } from "../src/instance/onboarding.js";
import { loadInstanceFile } from "../src/provisioning/model.js";
import { renderGenerated } from "../src/provisioning/generate.js";
import { instanceProblems, validateAppText } from "../src/validate-app.js";
import type { AppData, InstanceInput } from "../src/validate-app.js";
import { INSTANCE_CHECK_IDS, DEFINITION_CHECK_IDS } from "../src/explanations.js";
import { azureNamesOf, tryAzureNamesOf } from "../src/hosts-apps.js";
import type { AzureNames } from "../src/hosts-apps.js";
import { nameNaming } from "../src/naming-guards.js";
import { platformResourceGroupName } from "../src/network-request.js";
import { bootstrapDeployment, demoEntraDeployment, legacyBootstrapDeployment, platformDeployment, platformResourceGroup, portalEntraDeployment } from "../src/provisioning/names.js";

// ADR-0084 W2: the platform environment and an environment's names in Azure in the CLI: the checks of `platform validate`,
// the facts and plan of `platform instance`, `platform generate`'s file names and `platform pipeline platform-names`.
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const EXAMPLES = join(REPO_ROOT, "config", "examples");
const LEGACY = readFileSync(join(EXAMPLES, "instance.example.yaml"), "utf8");
const PLATFORM = readFileSync(join(EXAMPLES, "instance.platform.example.yaml"), "utf8");
const GITHUB = readFileSync(join(EXAMPLES, "instance.github.example.yaml"), "utf8");
const APP = readFileSync(join(EXAMPLES, "apps", "hotel-inventory", "app.yaml"), "utf8");

const doc = (text: string, mutate?: (d: Doc) => void): Doc => {
  const d = parse(text) as Doc;
  mutate?.(d);
  return d;
};
const text = (d: Doc): string => stringify(d);
const env = (d: Doc, name: string): Doc => (d.environments as Doc[]).find((e) => e.name === name)!;
const write = (name: string, content: string): string => {
  const f = join(tmp("pc-w2-"), name);
  writeFileSync(f, content);
  return f;
};

/** The checks (errors and warnings) of an instance.yaml, with their IDs, optionally against a base. */
function findings(d: Doc, base?: Doc): { ok: boolean; errors: AppDefinitionProblem[]; warnings: AppDefinitionProblem[] } {
  const r = validateInstanceDefinition(text(d), base ? { instanceYamlText: text(base), appYamlTexts: [] } : undefined);
  return { ok: r.ok, errors: r.problems, warnings: r.warnings };
}
const idsOf = (list: AppDefinitionProblem[]): (string | undefined)[] => list.map((p) => p.checkId);
const only = (list: AppDefinitionProblem[], id: string): AppDefinitionProblem => {
  const hits = list.filter((p) => p.checkId === id);
  assert.equal(hits.length, 1, `${id}: ${JSON.stringify(list.map((p) => [p.checkId, p.path, p.message.slice(0, 80)]))}`);
  return hits[0]!;
};

describe("the checks of ADR-0084 are explained (EN and CS) and the examples stay valid", () => {
  it("every ID the validation reports is in the catalogue", () => {
    for (const id of [
      "platform-environment-name",
      "platform-environment-host",
      "platform-environment-role-convention",
      "platform-environment-subscription",
      "environment-token-unique",
      "environment-token-prefix",
      "name-refused-word",
      "prefix-refused-word",
      "environment-naming-new-role",
      "environment-naming-fixed",
      "environment-naming-legacy-to-role",
      "demo-environment-hosts-apps",
    ]) {
      assert.ok((INSTANCE_CHECK_IDS as readonly string[]).includes(id), id);
    }
    assert.ok((DEFINITION_CHECK_IDS as readonly string[]).includes("reserved-subdomain-demo"));
  });

  it("the examples are valid, without findings", () => {
    for (const t of [LEGACY, PLATFORM, GITHUB]) {
      const r = validateInstanceDefinition(t);
      assert.deepEqual(r.problems, []);
      assert.deepEqual(r.warnings, []);
    }
  });
});

describe("an environment without network modes is the platform environment (platform-environment-name, -host, -role-convention)", () => {
  it("is named platform, and the name goes with no network mode", () => {
    const d = doc(LEGACY, (x) => {
      x.environments.push({ name: "spare", kind: "nonprod", subscriptionId: "00000000-0000-0000-0000-00000000a009", networkModes: {}, azureNames: { convention: "role", token: "spare" } });
    });
    const r = findings(d);
    const name = only(r.errors, "platform-environment-name");
    assert.equal(name.path, "environments[2].name");
    assert.match(name.message, /offers no network mode, so it is the platform environment .* must be named platform/);
    // It is not the portal's host either (a second check, the earlier ADR-0082 rule).
    assert.match(only(r.errors, "platform-environment-host").message, /only the portal's host/);
    // As the host it is only the name.
    d.portal.hostEnvironment = "spare";
    assert.deepEqual(idsOf(findings(d).errors), ["platform-environment-name"]);
  });

  it("the name platform is for the environment that hosts no app", () => {
    const d = doc(PLATFORM, (x) => {
      // With network modes it is an environment that hosts apps, which promotes from a build environment.
      env(x, "platform").networkModes = { externalOnly: { network: "managed" } };
      env(x, "platform").promoteFrom = "nonprod";
    });
    const name = only(findings(d).errors, "platform-environment-name");
    assert.equal(name.path, "environments[0].name");
    assert.match(name.message, /offers network modes, but the name platform is reserved/);
  });

  it("always has the role convention: no azureNames, or the legacy convention, is the schema's rule with its check ID", () => {
    for (const change of [(e: Doc) => delete e.azureNames, (e: Doc) => (e.azureNames = { convention: "legacy" })]) {
      const r = findings(doc(PLATFORM, (x) => change(env(x, "platform"))));
      const hit = r.errors.find((p) => p.checkId === "platform-environment-role-convention");
      assert.ok(hit, JSON.stringify(r.errors));
      assert.match(hit.message, /always has the role convention/);
    }
  });
});

describe("no app environment in the platform environment's subscription (platform-environment-subscription)", () => {
  it("names the environment and the subscription it shares", () => {
    const d = doc(PLATFORM, (x) => (env(x, "prod").subscriptionId = env(x, "platform").subscriptionId));
    const hit = only(findings(d).errors, "platform-environment-subscription");
    assert.equal(hit.path, "environments[2].subscriptionId");
    assert.match(hit.message, /environment "prod" hosts apps, but it is in the subscription of the platform environment "platform"/);
  });

  it("is quiet when the app environments share a subscription of their own, and without a platform environment", () => {
    assert.deepEqual(findings(doc(PLATFORM)).errors, []);
    assert.deepEqual(findings(doc(LEGACY)).errors, []);
  });
});

describe("the tokens of the app environments (environment-token-unique, environment-token-prefix, name-refused-word)", () => {
  it("are unique across the app environments, a legacy environment's name being its token", () => {
    const same = doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "prod"));
    const hit = only(findings(same).errors, "environment-token-unique");
    assert.equal(hit.path, "environments[2].azureNames.token");
    assert.match(hit.message, /the token of environment "prod" in Azure names is "prod", and environment "nonprod" already has it/);
    const legacy = doc(LEGACY, (x) => {
      x.environments.push({ name: "east", kind: "nonprod", subscriptionId: "00000000-0000-0000-0000-00000000a009", networkModes: { externalOnly: {} }, azureNames: { convention: "role", token: "prod" } });
    });
    assert.equal(only(findings(legacy).errors, "environment-token-unique").path, "environments[2].azureNames.token");
  });

  it("may be the platform environment's own: the role keeps their names apart", () => {
    // instance.platform.example.yaml: the platform environment and the app environment prod both have the token prod.
    assert.equal(env(doc(PLATFORM), "platform").azureNames.token, env(doc(PLATFORM), "prod").azureNames.token);
    assert.deepEqual(findings(doc(PLATFORM)).errors, []);
  });

  it("are never the instance prefix", () => {
    const d = doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "contoso"));
    assert.match(only(findings(d).errors, "environment-token-prefix").message, /the token "contoso" of environment "nonprod" is the instance prefix/);
  });

  it("are no refused word, nor is the name of an environment in the role convention (the schema's rule, with its check ID); a legacy name is exempt", () => {
    const token = findings(doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "plan")));
    assert.match(only(token.errors, "name-refused-word").message, /"plan" is a word that the names of Azure resources already contain .* naming token/);
    const entra = (azureNames?: Doc): Doc =>
      doc(LEGACY, (x) => {
        x.environments.push({ name: "entra", kind: "nonprod", subscriptionId: "00000000-0000-0000-0000-00000000a009", networkModes: { externalOnly: {} }, ...(azureNames ? { azureNames } : {}) });
      });
    const named = findings(entra({ convention: "role", token: "entra2" }));
    assert.match(only(named.errors, "name-refused-word").message, /"entra" .* can't be the name of an environment in the role convention/);
    // A legacy environment is exempt: names already in Azure can't change (and a new one is refused for not being role, with a base).
    assert.deepEqual(findings(entra()).errors, []);
    assert.deepEqual(findings(entra({ convention: "legacy" })).errors, []);
    assert.equal(only(findings(entra(), doc(LEGACY)).errors, "environment-naming-new-role").path, "environments[2]");
    // The allowed words: prod, nonprod and saf are never refused.
    assert.deepEqual(findings(doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "saf"))).errors, []);
  });

  it("the prefix is only warned about (prefix-refused-word): a running instance keeps its prefix", () => {
    const r = findings(doc(LEGACY, (x) => (x.naming.prefix = "kv")));
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
    const w = only(r.warnings, "prefix-refused-word");
    assert.equal(w.path, "naming.prefix");
    assert.match(w.message, /"kv" is a word that the names of Azure resources already contain .* shouldn't be the instance prefix .* onboarding refuses it before the first bootstrap/);
    assert.deepEqual(findings(doc(LEGACY, (x) => (x.naming.prefix = "saf"))).warnings, []);
    // On the command line it is a warning that exits 0, with the check to explain.
    const file = write("instance.yaml", text(doc(LEGACY, (x) => (x.naming.prefix = "portal"))));
    const out = cli(["validate", "instance", file]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /Warnings:[\s\S]*naming\.prefix: "portal" is a word .*prefix-refused-word/);
  });

  it("print the check to explain on the command line", () => {
    const file = write("instance.yaml", text(doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "plan"))));
    const r = cli(["validate", "instance", file]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /azureNames\.token: .*\(platform rules --explain name-refused-word\)/);
    const e = cli(["rules", "--explain", "name-refused-word", "--lang", "cs"]);
    assert.equal(e.code, 0, e.stderr);
    assert.match(e.stdout, /token/);
  });
});

describe("the hosted demo runs in an app environment (demo-environment-hosts-apps)", () => {
  it("refuses demo.environment naming the platform environment, and the default host when it is the platform environment", () => {
    const named = findings(doc(PLATFORM, (x) => (x.demo = { enabled: true, environment: "platform" })));
    assert.equal(only(named.errors, "demo-environment-hosts-apps").path, "demo.environment");
    const byDefault = findings(doc(PLATFORM, (x) => (x.demo = { enabled: true })));
    assert.equal(only(byDefault.errors, "demo-environment-hosts-apps").path, "demo.enabled");
    assert.deepEqual(findings(doc(PLATFORM, (x) => (x.demo = { enabled: true, environment: "prod" }))).errors, []);
  });
});

describe("against the base: names in Azure never change (environment-naming-new-role, -fixed, -legacy-to-role)", () => {
  const added = (d: Doc, azureNames?: Doc): void => {
    d.environments.push({ name: "east", kind: "nonprod", subscriptionId: "00000000-0000-0000-0000-00000000a009", networkModes: { externalOnly: {} }, ...(azureNames ? { azureNames } : {}) });
  };

  it("an added environment is in the role convention", () => {
    const hit = only(findings(doc(LEGACY, (x) => added(x)), doc(LEGACY)).errors, "environment-naming-new-role");
    assert.equal(hit.path, "environments[2]");
    assert.deepEqual(findings(doc(LEGACY, (x) => added(x, { convention: "role", token: "east" })), doc(LEGACY)).errors, []);
    // Without a base nothing is compared: a legacy environment is not an error by itself.
    assert.deepEqual(findings(doc(LEGACY, (x) => added(x))).errors, []);
  });

  it("the convention and the token don't change", () => {
    const token = findings(doc(PLATFORM, (x) => (env(x, "nonprod").azureNames.token = "test")), doc(PLATFORM));
    const fixed = only(token.errors, "environment-naming-fixed");
    assert.equal(fixed.path, "environments[1].azureNames");
    assert.match(fixed.message, /convention role, token nonprod on the target branch, convention role, token test now/);
    const back = findings(doc(PLATFORM, (x) => delete env(x, "nonprod").azureNames), doc(PLATFORM));
    assert.match(only(back.errors, "environment-naming-fixed").message, /convention role, token nonprod on the target branch, convention legacy now/);
  });

  it("the role (platform or apps, from the network modes) doesn't change", () => {
    const r = findings(
      doc(PLATFORM, (x) => {
        env(x, "platform").networkModes = { externalOnly: { network: "managed" } };
        env(x, "platform").promoteFrom = "nonprod";
      }),
      doc(PLATFORM),
    );
    const hit = r.errors.find((p) => p.checkId === "environment-naming-fixed" && p.path === "environments[0].networkModes");
    assert.ok(hit, JSON.stringify(r.errors));
    assert.match(hit.message, /hosts no app \(role platform\) on the target branch and hosts apps \(role apps\) now/);
  });

  it("legacy to role is a warning, for an environment that was never bootstrapped", () => {
    const r = findings(doc(LEGACY, (x) => (env(x, "nonprod").azureNames = { convention: "role", token: "np" })), doc(LEGACY));
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
    const w = only(r.warnings, "environment-naming-legacy-to-role");
    assert.equal(w.path, "environments[0].azureNames");
    assert.match(w.message, /rg-\{prefix\}-platform-nonprod becomes rg-\{prefix\}-apps-np/);
  });

  it("an unchanged environment, and one that is gone, are not compared", () => {
    assert.deepEqual(findings(doc(PLATFORM), doc(PLATFORM)), { ok: true, errors: [], warnings: [] });
    const gone = doc(PLATFORM, (x) => x.environments.splice(1, 1));
    assert.ok(!idsOf(findings(gone, doc(PLATFORM)).errors).includes("environment-naming-fixed"));
  });
});

describe("the reserved subdomain demo of the default list spares the hosts that exist (reserved-subdomain-demo)", () => {
  const instanceText = (reserved?: string[]): string => {
    const d = doc(LEGACY, (x) => {
      if (reserved) x.dns.reservedSubdomains = reserved;
      else delete x.dns.reservedSubdomains;
    });
    return text(d);
  };
  const app = (host: string): string => text(doc(APP, (a) => (a.environments.prod.frontDoor = { hostName: host })));
  const run = (instance: string, appYaml: string, base?: { read: () => string | undefined }): AppDefinitionProblem[] | string[] => {
    const iv = instanceProblems(instance);
    assert.ok(iv.data, JSON.stringify(iv.problems));
    const r = validateAppText(appYaml, { file: "apps/hotel-inventory/app.yaml", instance: { file: "instance.yaml", data: iv.data as InstanceInput["data"] }, ...(base ? { base: { ref: "main", ...base } } : {}) });
    return r.checks.map((c) => `${c.checkId ?? "-"} ${c.path} ${c.message.slice(0, 60)}`);
  };
  const demo = (list: string[] | AppDefinitionProblem[]): string[] => (list as string[]).filter((l) => /demo/.test(l) && /reserved/.test(l));

  it("refuses a new app's demo. host, and a changed one", () => {
    const newApp = demo(run(instanceText(), app("demo.contoso.com"), { read: () => undefined }));
    assert.equal(newApp.length, 1, newApp.join("\n"));
    assert.match(newApp[0]!, /^reserved-subdomain-demo environments\.prod\.frontDoor\.hostName/);
    const changed = demo(run(instanceText(), app("demo.contoso.com"), { read: () => app("orders.contoso.com") }));
    assert.equal(changed.length, 1);
  });

  it("keeps an app's demo. host that the base already has, and a run with no base to compare (provisioning, generate) refuses none", () => {
    assert.deepEqual(demo(run(instanceText(), app("demo.contoso.com"), { read: () => app("demo.contoso.com") })), []);
    assert.deepEqual(demo(run(instanceText(), app("demo.contoso.com"))), []);
  });

  it("a list the instance wrote itself decides for itself: demo in it is always refused, the others as before", () => {
    const explicit = demo(run(instanceText(["www", "demo"]), app("demo.contoso.com")));
    assert.equal(explicit.length, 1);
    assert.match(explicit[0]!, /^- environments\.prod\.frontDoor\.hostName "demo" is a reserved subdomain of this instance/);
    assert.deepEqual(demo(run(instanceText(["www"]), app("demo.contoso.com"), { read: () => undefined })), []);
    const www = run(instanceText(), app("www.contoso.com"), { read: () => app("www.contoso.com") }) as string[];
    assert.ok(www.some((l) => /"www" is a reserved subdomain/.test(l) || /www.*reserved/.test(l)), www.join("\n"));
  });

  it("the library gives a new request the finding with its check ID", () => {
    const r = validateAppDefinition(instanceText(), app("demo.contoso.com"), { baseAppYamlText: app("orders.contoso.com") });
    assert.deepEqual(
      r.problems.map((p) => p.checkId),
      ["reserved-subdomain-demo"],
    );
    assert.deepEqual(validateAppDefinition(instanceText(), app("demo.contoso.com")).problems, []);
    const same: AppData = parse(app("demo.contoso.com")) as AppData;
    assert.equal(same.slug, "hotel-inventory");
  });
});

describe("platform instance facts (ADR-0084 sections 3, 5 and 7)", () => {
  const facts = (instanceText: string): Record<string, string> => {
    const r = cli(["instance", "facts", "--instance", write("instance.yaml", instanceText)]);
    assert.equal(r.code, 0, r.stderr);
    return Object.fromEntries(r.stdout.trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };

  it("a legacy instance has the names it always had, and says which environments those are", () => {
    const f = facts(LEGACY);
    assert.equal(f["env.prod.bootstrapDeployment"], "bootstrap-contoso-prod");
    assert.equal(f["env.prod.platformDeployment"], "platform-contoso-prod");
    assert.equal(f["env.nonprod.identitiesResourceGroup"], "rg-contoso-identities-nonprod");
    assert.equal(f.portalDeployment, "portal-contoso-prod");
    assert.equal(f.registrationDeployment, "entra-portal-prod");
    assert.equal(f["env.prod.namingConvention"], "legacy");
    assert.equal(f["env.prod.namingRole"], "apps");
    assert.equal(f["env.prod.namingToken"], "prod");
    assert.equal(f["env.prod.hostsApps"], "true");
    assert.equal(f["env.prod.resourceGroup"], "rg-contoso-platform-prod");
    assert.equal(f["env.prod.entraEnvironmentResourceGroup"], "rg-contoso-entra-prod");
    assert.equal(f.platformEnvironment, "");
    assert.equal(f.appEnvironments, "nonprod prod");
    // The audit alert's record: the old name stays in auditAlertDeployment, the new one has its own key.
    assert.equal(f.auditAlertDeployment, "entra-audit-alert");
    assert.equal(f.entraAuditDeployment, "entra-audit-contoso");
  });

  it("an instance with a platform environment names each environment's own resources by its naming input", () => {
    const f = facts(PLATFORM);
    assert.equal(f.hostEnvironment, "platform");
    assert.equal(f.platformEnvironment, "platform");
    assert.equal(f.appEnvironments, "nonprod prod");
    assert.deepEqual(
      [
        f["env.platform.namingConvention"],
        f["env.platform.namingRole"],
        f["env.platform.namingToken"],
        f["env.platform.hostsApps"],
        f["env.platform.bootstrapDeployment"],
        f["env.platform.legacyBootstrapDeployment"],
        f["env.platform.platformDeployment"],
        f["env.platform.identitiesResourceGroup"],
        f["env.platform.resourceGroup"],
        f["env.platform.entraEnvironmentResourceGroup"],
      ],
      ["role", "platform", "prod", "false", "bootstrap-contoso-platform-prod", "bootstrap-contoso-platform", "environment-contoso-platform-prod", "rg-contoso-identities-platform-prod", "rg-contoso-platform-prod", ""],
    );
    assert.deepEqual(
      [f["env.prod.bootstrapDeployment"], f["env.prod.legacyBootstrapDeployment"], f["env.prod.platformDeployment"], f["env.prod.identitiesResourceGroup"], f["env.prod.resourceGroup"], f["env.prod.entraEnvironmentResourceGroup"], f["env.nonprod.bootstrapDeployment"]],
      ["bootstrap-contoso-apps-prod", "bootstrap-contoso-prod", "environment-contoso-apps-prod", "rg-contoso-identities-apps-prod", "rg-contoso-apps-prod", "rg-contoso-entra-prod", "bootstrap-contoso-apps-nonprod"],
    );
    // The portal's record takes the host's token, its registration the host's convention (entra-portal, not entra-portal-platform).
    assert.equal(f.portalDeployment, "portal-contoso-prod");
    assert.equal(f.registrationDeployment, "entra-portal");
    assert.equal(f.platformDeployment, "environment-contoso-platform-prod");
  });

  it("the hosted demo's names follow its environment's token, its registration the host's convention", () => {
    const f = facts(text(doc(PLATFORM, (x) => (x.demo = { enabled: true, environment: "prod" }))));
    assert.deepEqual(
      [f.demoEnvironment, f.demoRegistrationDeployment, f.demoDeployment, f.demoResourceGroup, f.demoContainerApp],
      ["prod", "entra-portal--demo", "demo-contoso-prod", "rg-contoso-demo-prod", "ca-contoso-demo-prod"],
    );
  });
});

describe("platform instance plan and status print the names of an instance (ADR-0084)", () => {
  const instanceFile = (t: string): string => write("instance.yaml", t);

  it("plan lists each environment's names in Azure, the platform environment's without a records group", () => {
    const r = cli(["instance", "plan", "--instance", instanceFile(PLATFORM)]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Names in Azure \(ADR-0084\)/m);
    assert.match(r.stdout, /^ {2}platform: role platform, role convention, token prod$/m);
    assert.match(r.stdout, /resource group: rg-contoso-platform-prod/);
    assert.match(r.stdout, /Entra records group: none \(it hosts no app\)/);
    assert.match(r.stdout, /^ {2}prod: role apps, role convention, token prod$/m);
    assert.match(r.stdout, /Entra records group: rg-contoso-entra-prod/);
    // The platform environment's pipeline, in the steps too: \platform\environment, not \platform\platform-platform.
    assert.match(r.stdout, /\\platform\\environment/);
    assert.doesNotMatch(r.stdout, /platform-platform/);
    const cs = cli(["instance", "plan", "--instance", instanceFile(PLATFORM), "--lang", "cs"]);
    assert.match(cs.stdout, /^Názvy v Azure \(ADR-0084\)/m);
    assert.match(cs.stdout, /skupina záznamů Entra: žádná/);
  });

  it("plan of a GitHub instance names the workflow platform.yml and the environments platform and platform-plan", () => {
    const d = doc(PLATFORM, (x) => {
      const g = parse(GITHUB) as Doc;
      x.scm = g.scm;
      x.coreReleases = g.coreReleases ?? x.coreReleases;
    });
    const r = cli(["instance", "plan", "--instance", instanceFile(text(d)), "--format", "json"]);
    assert.equal(r.code, 0, r.stderr);
    const plan = JSON.parse(r.stdout) as { environments: { name: string; reviewEnvironment: string; pipeline: string }[] };
    assert.deepEqual(plan.environments.map((e) => [e.name, e.reviewEnvironment, e.pipeline]), [
      ["platform", "platform", ".github/workflows/platform.yml"],
      ["nonprod", "platform-nonprod", ".github/workflows/platform-nonprod.yml"],
      ["prod", "platform-prod", ".github/workflows/platform-prod.yml"],
    ]);
  });

  it("the generic plan keeps the placeholders (platform-<env>), and the runbook's checklist is unchanged by names", () => {
    const r = cli(["instance", "plan"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /platform-<env>/);
    assert.doesNotMatch(r.stdout, /<platform-env>|<pipeline-env>|<platform-host>|<pipeline-host>|Names in Azure/);
  });

  it("status reads the names of the naming input: bootstrap, platform deployment, portal and registration", () => {
    const o = onboardingInstance(loadInstanceFile(instanceFile(PLATFORM)));
    assert.deepEqual(o.names.bootstrap, { platform: "bootstrap-contoso-platform-prod", nonprod: "bootstrap-contoso-apps-nonprod", prod: "bootstrap-contoso-apps-prod" });
    assert.deepEqual(o.names.platform, { platform: "environment-contoso-platform-prod", nonprod: "environment-contoso-apps-nonprod", prod: "environment-contoso-apps-prod" });
    assert.equal(o.names.portal, "portal-contoso-prod");
    assert.equal(o.names.registration, "entra-portal");
    assert.equal(o.names.auditAlert, "entra-audit-contoso");
    assert.equal(o.names.auditAlertLegacy, "entra-audit-alert");
    assert.deepEqual(o.names.platformPipeline, { platform: "environment", nonprod: "platform-nonprod", prod: "platform-prod" });
    assert.equal(planContextOf(loadInstanceFile(instanceFile(PLATFORM))).platformEnvironment, "platform");
    const legacy = onboardingInstance(loadInstanceFile(instanceFile(LEGACY)));
    assert.equal(legacy.names.bootstrap.prod, "bootstrap-contoso-prod");
    assert.equal(legacy.names.registration, "entra-portal-prod");
  });
});

describe("platform generate: the platform environment's files (ADR-0084 section 7)", () => {
  const ado = (): Doc => doc(PLATFORM);
  const github = (): Doc =>
    doc(PLATFORM, (x) => {
      const g = parse(GITHUB) as Doc;
      x.scm = g.scm;
    });
  const files = (d: Doc): string[] => [...renderGenerated(loadInstanceFile(write("instance.yaml", text(d))), []).keys()];

  it("Azure DevOps: pipelines/platform.yml and pipelines/inputs/platform.json, the others keep platform-{env}", () => {
    const f = files(ado());
    for (const p of ["pipelines/platform.yml", "pipelines/inputs/platform.json", "pipelines/platform-nonprod.yml", "pipelines/inputs/platform-prod.json"]) assert.ok(f.includes(p), p);
    assert.ok(!f.includes("pipelines/platform-platform.yml") && !f.includes("pipelines/inputs/platform-platform.json"));
  });

  it("GitHub: .github/workflows/platform.yml, named platform, and the inputs", () => {
    const f = files(github());
    for (const p of [".github/workflows/platform.yml", "pipelines/inputs/platform.json", ".github/workflows/platform-nonprod.yml"]) assert.ok(f.includes(p), p);
    const rendered = renderGenerated(loadInstanceFile(write("instance.yaml", text(github()))), []);
    const wf = rendered.get(".github/workflows/platform.yml")!;
    assert.match(wf, /^name: platform$/m);
    assert.match(wf, /after the platform team's review on platform\./);
    assert.match(wf, /- \.github\/workflows\/platform\.yml\n {6}- pipelines\/inputs\/platform\.json/);
    assert.match(rendered.get(".github/workflows/platform-nonprod.yml")!, /^name: platform-nonprod$/m);
  });

  it("the Azure DevOps pipeline file says it is \\platform\\environment", () => {
    const yml = renderGenerated(loadInstanceFile(write("instance.yaml", text(ado()))), []).get("pipelines/platform.yml")!;
    assert.match(yml, /registered as \\platform\\environment\./);
    assert.match(yml, /environment: platform$/m);
  });

  it("reports an environment's stale files as orphans, the platform environment's too, and deletes nothing", () => {
    const dir = tmp("pc-w2-gen-");
    writeFileSync(join(dir, "instance.yaml"), text(github()));
    const first = cli(["generate", "--config-dir", dir]);
    assert.equal(first.code, 0, first.stderr);
    assert.ok(existsSync(join(dir, ".github", "workflows", "platform.yml")));
    // The platform environment goes (this instance is rebuilt without one): its files are reported, not deleted.
    const without = doc(PLATFORM, (x) => {
      x.environments = x.environments.filter((e: Doc) => e.name !== "platform");
      x.portal.hostEnvironment = "prod";
      x.scm = (parse(GITHUB) as Doc).scm;
      x.frontDoor.managed.profiles = x.frontDoor.managed.profiles.filter((p: Doc) => p.environment !== "platform");
      x.dns.zones[0].allowedEnvironments = ["prod", "nonprod"];
    });
    writeFileSync(join(dir, "instance.yaml"), text(without));
    const second = cli(["generate", "--config-dir", dir]);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /\.github\/workflows\/platform\.yml names no environment of instance\.yaml \(not generated, not deleted\)/);
    assert.match(second.stdout, /pipelines\/inputs\/platform\.json names no environment of instance\.yaml/);
    assert.ok(existsSync(join(dir, ".github", "workflows", "platform.yml")), "never deleted");
    assert.equal(readFileSync(join(dir, "pipelines", "inputs", "platform.json"), "utf8").includes("GENERATED"), true);
  });
});

describe("platform pipeline instance-env and platform-names (ADR-0084 sections 2 and 7)", () => {
  const instanceFile = (t: string): string => write("instance.yaml", t);
  const out = (name: string): string => join(tmp("pc-w2-pipe-"), name);

  it("instance-env gives the naming input and whether the environment hosts apps", () => {
    const f = instanceFile(PLATFORM);
    const cases: [string, unknown, boolean][] = [
      ["platform", { convention: "role", role: "platform", token: "prod" }, false],
      ["prod", { convention: "role", role: "apps", token: "prod" }, true],
    ];
    for (const [name, azureNames, hostsApps] of cases) {
      const o = out("env.json");
      const r = pipe(["instance-env", "--instance", f, "--env", name, "--output", o]);
      assert.equal(r.code, 0, r.stderr);
      const j = readJsonFile(o) as Doc;
      assert.deepEqual([j.azureNames, j.hostsApps], [azureNames, hostsApps], name);
    }
    // A legacy environment: its name is its token.
    const o = out("env.json");
    assert.equal(pipe(["instance-env", "--instance", instanceFile(LEGACY), "--env", "nonprod", "--output", o]).code, 0);
    assert.deepEqual((readJsonFile(o) as Doc).azureNames, { convention: "legacy", role: "apps", token: "nonprod" });
  });

  it("platform-names: the platform environment's names drop the doubled word and it has no Entra environment", () => {
    const o = out("names.json");
    const r = pipe(["platform-names", "--instance", instanceFile(PLATFORM), "--env", "platform", "--output", o]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readJsonFile(o), {
      environment: "platform",
      hostsApps: false,
      azureNames: { convention: "role", role: "platform", token: "prod" },
      github: {
        workflow: ".github/workflows/platform.yml",
        inputs: "pipelines/inputs/platform.json",
        planEnvironment: "platform-plan",
        deployEnvironment: "platform",
        entraEnvironment: "",
        planCredential: "github-platform-plan",
        deployCredential: "github-platform",
      },
      azureDevOps: { pipelineYaml: "pipelines/platform.yml", pipeline: "environment", environment: "platform", serviceConnection: "sc-platform-provisioning" },
    });
  });

  it("platform-names: an app environment keeps platform-{env}, with its Entra environment", () => {
    const o = out("names.json");
    assert.equal(pipe(["platform-names", "--instance", instanceFile(PLATFORM), "--env", "nonprod", "--output", o]).code, 0);
    assert.deepEqual(readJsonFile(o), {
      environment: "nonprod",
      hostsApps: true,
      azureNames: { convention: "role", role: "apps", token: "nonprod" },
      github: {
        workflow: ".github/workflows/platform-nonprod.yml",
        inputs: "pipelines/inputs/platform-nonprod.json",
        planEnvironment: "platform-nonprod-plan",
        deployEnvironment: "platform-nonprod",
        entraEnvironment: "platform-entra-nonprod",
        planCredential: "github-platform-nonprod-plan",
        deployCredential: "github-platform-nonprod",
      },
      azureDevOps: { pipelineYaml: "pipelines/platform-nonprod.yml", pipeline: "platform-nonprod", environment: "platform-nonprod", serviceConnection: "sc-platform-provisioning-nonprod" },
    });
  });

  it("platform-names refuses an environment instance.yaml doesn't have", () => {
    const r = pipe(["platform-names", "--instance", instanceFile(LEGACY), "--env", "platform", "--output", out("names.json")]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /instance\.yaml has no environment "platform"/);
  });
});

describe("a plain string never means the platform environment (ADR-0084 section 2), and azureNamesOf refuses what the names can't mean", () => {
  it("the name functions throw for the string platform and a legacy token platform, and take the naming input instead", () => {
    const platform: AzureNames = { convention: "role", role: "platform", token: "prod" };
    assert.throws(() => platformResourceGroup("contoso", "platform"), /platform environment is never in the legacy convention/);
    assert.throws(() => platformDeployment("contoso", "platform"), /never in the legacy convention/);
    assert.throws(() => bootstrapDeployment("contoso", "platform"), /never in the legacy convention/);
    assert.throws(() => portalEntraDeployment("platform"), /never in the legacy convention/);
    assert.throws(() => nameNaming({ convention: "legacy", role: "apps", token: "platform" }), /never in the legacy convention/);
    assert.throws(() => nameNaming({ convention: "legacy", role: "platform", token: "prod" }), /never in the legacy convention/);
    assert.equal(platformResourceGroup("contoso", platform), "rg-contoso-platform-prod");
    assert.equal(bootstrapDeployment("contoso", platform), "bootstrap-contoso-platform-prod");
    // Any other string is a legacy environment's name, as before.
    assert.equal(platformResourceGroup("contoso", "prod"), "rg-contoso-platform-prod");
    assert.equal(bootstrapDeployment("contoso", "prod"), "bootstrap-contoso-prod");
    // The record from before ADR-0084 is named by the logical name, whatever it is: it is no naming input.
    assert.equal(legacyBootstrapDeployment("contoso", "platform"), "bootstrap-contoso-platform");
  });

  it("the registrations' deployments need the host, and follow its convention", () => {
    const role: AzureNames = { convention: "role", role: "platform", token: "prod" };
    assert.equal(demoEntraDeployment("prod", role), "entra-portal--demo");
    assert.equal(demoEntraDeployment("prod", "prod"), "entra-portal-prod--demo");
    // @ts-expect-error the host is required: a default would silently pick the legacy form
    assert.throws(() => demoEntraDeployment("prod"), /./);
    assert.equal(portalEntraDeployment(role), "entra-portal");
  });

  it("platformResourceGroupName (shared with the portal) refuses them too, and validates the role of the role convention", () => {
    assert.throws(() => platformResourceGroupName("contoso", "platform"), /never in the legacy convention/);
    assert.throws(() => platformResourceGroupName("contoso", { convention: "legacy", role: "apps", token: "platform" }), /never in the legacy convention/);
    assert.throws(() => platformResourceGroupName("contoso", { convention: "role", role: "other" as never, token: "prod" }), /unknown environment role "other"/);
    assert.throws(() => platformResourceGroupName("contoso", { convention: "weird" as never, role: "apps", token: "prod" }), /unknown naming convention/);
    assert.equal(platformResourceGroupName("contoso", { convention: "role", role: "platform", token: "prod" }), "rg-contoso-platform-prod");
    assert.equal(platformResourceGroupName("contoso", { convention: "role", role: "apps", token: "east" }), "rg-contoso-apps-east");
    assert.equal(platformResourceGroupName("contoso", "prod"), "rg-contoso-platform-prod");
  });

  it("azureNamesOf: an unknown convention, the role convention without modes, and a name that disagrees with the modes", () => {
    const modes = { externalOnly: {} };
    assert.throws(() => azureNamesOf({ name: "prod", networkModes: modes, azureNames: { convention: "weird" as never, token: "prod" } }), /unknown naming convention "weird"/);
    assert.throws(() => azureNamesOf({ name: "prod", azureNames: { convention: "role", token: "prod" } }), /role convention reads the environment's role from its networkModes/);
    assert.throws(() => azureNamesOf({ name: "platform", networkModes: modes, azureNames: { convention: "role", token: "prod" } }), /is the platform environment, which offers no network mode/);
    assert.throws(() => azureNamesOf({ name: "platform" }), /is the platform environment, which offers no network mode/);
    assert.throws(() => azureNamesOf({ name: "spare", networkModes: {} }), /offers no network mode, so it is the platform environment and must be named platform/);
    // What it accepts: the platform environment (no modes, role convention), an app environment, and a partial legacy view.
    assert.deepEqual(azureNamesOf({ name: "platform", networkModes: {}, azureNames: { convention: "role", token: "prod" } }), { convention: "role", role: "platform", token: "prod" });
    assert.deepEqual(azureNamesOf({ name: "prod", networkModes: modes, azureNames: { convention: "role", token: "east" } }), { convention: "role", role: "apps", token: "east" });
    assert.deepEqual(azureNamesOf({ name: "prod" }), { convention: "legacy", role: "apps", token: "prod" });
    assert.deepEqual(azureNamesOf({ name: "prod", networkModes: modes, azureNames: { convention: "legacy" } }), { convention: "legacy", role: "apps", token: "prod" });
    // Validation never stops on one: it has the finding of its own, and skips the check that needs the names.
    assert.equal(tryAzureNamesOf({ name: "spare", networkModes: {} }), undefined);
    assert.deepEqual(tryAzureNamesOf({ name: "prod" }), { convention: "legacy", role: "apps", token: "prod" });
  });

  it("validation reports an environment named platform with modes, and one without, instead of stopping", () => {
    const withModes = doc(PLATFORM, (x) => {
      env(x, "platform").networkModes = { externalOnly: { network: "managed" } };
      env(x, "platform").promoteFrom = "nonprod";
    });
    const base = doc(PLATFORM);
    const r = findings(withModes, base);
    assert.ok(idsOf(r.errors).includes("platform-environment-name"));
    assert.ok(idsOf(r.errors).includes("environment-naming-fixed"));
    // The token check skips the environment the names refuse; the others are checked as before.
    assert.ok(!idsOf(r.errors).includes("environment-token-unique"));
  });
});

describe("the prefix is refused by onboarding, not by validation (ADR-0084 section 4)", () => {
  const instanceFile = (prefix?: string): string => write("instance.yaml", text(doc(LEGACY, (x) => (prefix !== undefined ? (x.naming.prefix = prefix) : undefined))));

  it("facts say prefixRefused for a prefix that is a refused word, so instance.sh can stop before the first bootstrap", () => {
    const facts = (file: string): Record<string, string> => {
      const r = cli(["instance", "facts", "--instance", file]);
      assert.equal(r.code, 0, r.stderr);
      return Object.fromEntries(r.stdout.trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    };
    assert.equal(facts(instanceFile())["prefixRefused"], "false");
    assert.equal(facts(instanceFile("saf"))["prefixRefused"], "false");
    const refused = facts(instanceFile("portal"));
    assert.equal(refused["prefixRefused"], "true");
    assert.equal(refused["prefix"], "portal");
  });

  it("the plan says it, in English and Czech; the generic plan and an acceptable prefix say nothing", () => {
    const en = cli(["instance", "plan", "--instance", instanceFile("portal")]);
    assert.equal(en.code, 0, en.stderr);
    assert.match(en.stdout, /naming\.prefix "portal" is a word that Azure names already contain \(ADR-0084 section 4\): a new instance chooses another before the first bootstrap/);
    const cs = cli(["instance", "plan", "--instance", instanceFile("portal"), "--lang", "cs"]);
    assert.match(cs.stdout, /naming\.prefix "portal" je slovo, které názvy v Azure už obsahují/);
    assert.doesNotMatch(cli(["instance", "plan", "--instance", instanceFile()]).stdout, /naming\.prefix "/);
    const json = JSON.parse(cli(["instance", "plan", "--instance", instanceFile("portal"), "--format", "json"]).stdout) as { environments: unknown[] };
    assert.ok(Array.isArray(json.environments));
    assert.equal(onboardingInstance(loadInstanceFile(instanceFile("portal"))).prefixRefused, true);
    assert.equal(onboardingInstance(loadInstanceFile(instanceFile())).prefixRefused, undefined);
    assert.equal(planContextOf(loadInstanceFile(instanceFile("portal"))).refusedPrefix, "portal");
  });
});

describe("platform-validation runs every app with --base: an unchanged demo. host passes, a new or changed one is refused (S2)", () => {
  const appText = (host: string): string => text(doc(APP, (a) => (a.environments.prod.frontDoor = { hostName: host })));
  const repo = (): { root: string; instance: string; app: string } => {
    const root = tmp("pc-w2-demo-git-");
    mkdirSync(join(root, "apps", "hotel-inventory"), { recursive: true });
    const instance = join(root, "instance.yaml");
    // The default list of reserved subdomains (dns.reservedSubdomains absent), which has demo.
    writeFileSync(instance, text(doc(LEGACY, (x) => delete x.dns.reservedSubdomains)));
    git(root, "init", "-q", "-b", "main");
    return { root, instance, app: join(root, "apps", "hotel-inventory", "app.yaml") };
  };
  const commit = (root: string, message: string): void => {
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", message);
  };
  const validate = (r: { instance: string; app: string }, ...extra: string[]): { code: number | null; out: string } => {
    const o = cli(["validate", "app", r.app, "--instance", r.instance, ...extra]);
    return { code: o.code, out: o.stdout + o.stderr };
  };
  const REFUSED = /"demo" is a reserved subdomain by default.*\(check reserved-subdomain-demo\)/;

  it("an app that already has the host: valid with the pipeline's --base HEAD^1, with the base at HEAD and with none", () => {
    const r = repo();
    writeFileSync(r.app, appText("demo.contoso.com"));
    commit(r.root, "an app with a demo. host");
    writeFileSync(r.instance, text(doc(LEGACY, (x) => { delete x.dns.reservedSubdomains; x.observability = { logRetentionDays: 90 }; })));
    commit(r.root, "another change of the pull request");
    for (const args of [["--base", "HEAD^1"], ["--base", "HEAD"], []]) {
      const v = validate(r, ...args);
      assert.equal(v.code, 0, `${args.join(" ")}: ${v.out}`);
      assert.doesNotMatch(v.out, /reserved/);
    }
  });

  it("a host the base doesn't have is refused: an app whose host changes to demo., and a new app", () => {
    const changed = repo();
    writeFileSync(changed.app, appText("orders.contoso.com"));
    commit(changed.root, "an app");
    writeFileSync(changed.app, appText("demo.contoso.com"));
    const before = validate(changed, "--base", "HEAD");
    assert.equal(before.code, 1, before.out);
    assert.match(before.out, REFUSED);
    // Merged, the host is the app's, and the next pull request against it keeps it.
    commit(changed.root, "the app moves to demo.");
    assert.equal(validate(changed, "--base", "HEAD").code, 0);
    assert.match(validate(changed, "--base", "HEAD^1").out, REFUSED);

    const added = repo();
    writeFileSync(join(added.root, "README.md"), "platform-config\n");
    commit(added.root, "the instance only");
    writeFileSync(added.app, appText("demo.contoso.com"));
    const fresh = validate(added, "--base", "HEAD");
    assert.equal(fresh.code, 1, fresh.out);
    assert.match(fresh.out, REFUSED);
  });
});
