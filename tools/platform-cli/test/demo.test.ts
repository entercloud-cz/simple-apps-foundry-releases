import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { platformInputs } from "../src/provisioning/generate.js";
import { loadInstanceFile } from "../src/provisioning/model.js";
import { cli, FIXTURES, REPO_ROOT, tmp } from "./helpers.js";

// The hosted portal demo (ADR-0079): instance.yaml `demo`, its checks, the platform pipeline's inputs and removal
// list, the registration's inputs, sync and facts.
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
const IMAGES = join(FIXTURES, "environment", "images.json");
const FD_RANGES = join(FIXTURES, "environment", "fd-ranges.json");
const PIPELINE_EXAMPLES = join(REPO_ROOT, "infra", "platform", "pipeline", "examples");
const INSTANCE_EXAMPLES = join(REPO_ROOT, "infra", "platform", "instance", "examples");
const S = join(FIXTURES, "instance");
const HOST = `prod=${join(S, "bootstrap-prod.outputs.json")}`;
const CLIENT = "00000000-0000-0000-0000-00000000e201";
const PROD_SUB = "00000000-0000-0000-0000-00000000b001";
const NONPROD_SUB = "00000000-0000-0000-0000-00000000a001";
/** prod's External-only mode on a VNet, as an instance that covers both variants has it. */
const PROD_ON_VNET = (d: Doc): void => {
  const prod = d.environments.find((e: Doc) => e.name === "prod");
  prod.networkModes.externalOnly = { network: "vnet", vnetAddressSpace: "10.30.0.0/23", caeSubnetPrefix: "10.30.0.0/25", privateEndpointSubnetPrefix: "10.30.1.0/24" };
};

const read = (f: string): Doc => JSON.parse(readFileSync(f, "utf8")) as Doc;
const writeTmp = (name: string, data: unknown): string => {
  const f = join(tmp(), name);
  writeFileSync(f, typeof data === "string" ? data : JSON.stringify(data));
  return f;
};

/** The example instance with the demo on, as its commented block shows it (and `demo` reserved). */
function withDemo(change: (doc: Doc) => void = () => {}): string {
  const doc = parse(readFileSync(EXAMPLE, "utf8")) as Doc;
  doc.demo = { enabled: true, clientId: CLIENT };
  if (!doc.dns.reservedSubdomains.includes("demo")) doc.dns.reservedSubdomains = [...doc.dns.reservedSubdomains, "demo"];
  change(doc);
  return writeTmp("instance.yaml", stringify(doc));
}

function demoInputs(args: { instance?: string; env?: string; pass?: string; secret?: string | null; ranges?: string | null } = {}): { code: number | null; stdout: string; stderr: string; out?: Doc } {
  const output = join(tmp(), "demo.json");
  const r = cli([
    "environment", "demo-inputs", "--instance", args.instance ?? withDemo(), "--env", args.env ?? "prod", "--images", IMAGES,
    "--pass", args.pass ?? "auto",
    ...(args.secret === null ? [] : ["--secret", args.secret ?? "present"]),
    ...(args.ranges === null ? [] : ["--fd-ranges", args.ranges ?? FD_RANGES]),
    "--output", output,
  ]);
  let out: Doc | undefined;
  try {
    out = read(output);
  } catch {
    out = undefined;
  }
  return { ...r, out };
}

describe("instance.yaml demo (ADR-0079)", () => {
  it("the example instance validates with its demo block commented out, and with it turned on", () => {
    assert.equal(cli(["validate", "instance", EXAMPLE]).code, 0);
    const r = cli(["validate", "instance", withDemo()]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });

  it("refuses the demo without an access group, with a clear message", () => {
    const f = withDemo((d) => delete d.authentication.allEmployeesGroup);
    const r = cli(["validate", "instance", f]);
    assert.equal(r.code, 1);
    assert.match(r.stdout + r.stderr, /demo\.enabled needs an access group: set demo\.accessGroup .* or authentication\.allEmployeesGroup/);
    const own = withDemo((d) => {
      delete d.authentication.allEmployeesGroup;
      d.demo.accessGroup = { objectId: "00000000-0000-0000-0000-00000000c301", displayName: "sg-portal-demo" };
    });
    assert.equal(cli(["validate", "instance", own]).code, 0);
  });

  it("refuses a host that isn't a reserved subdomain, the portal's host, and a host without the managed-network External-only mode", () => {
    const notReserved = cli(["validate", "instance", withDemo((d) => (d.dns.reservedSubdomains = d.dns.reservedSubdomains.filter((s: string) => s !== "demo")))]);
    assert.equal(notReserved.code, 1);
    assert.match(notReserved.stdout + notReserved.stderr, /its subdomain "demo" must be in dns\.reservedSubdomains/);
    const portal = cli(["validate", "instance", withDemo((d) => (d.demo.hostName = "portal.contoso.com"))]);
    assert.equal(portal.code, 1);
    assert.match(portal.stdout + portal.stderr, /is the portal's own/);
    const vnet = cli(["validate", "instance", withDemo(PROD_ON_VNET)]);
    assert.equal(vnet.code, 1);
    assert.match(vnet.stdout + vnet.stderr, /External-only mode on the Azure-managed network in the demo's environment prod .*Choose an environment that has it with demo\.environment/);
    const noFrontDoor = cli(["validate", "instance", withDemo((d) => (d.frontDoor.managed.profiles = d.frontDoor.managed.profiles.filter((p: Doc) => p.environment !== "prod")))]);
    assert.equal(noFrontDoor.code, 1);
    assert.match(noFrontDoor.stdout + noFrontDoor.stderr, /the hosted demo needs a host name \(frontDoor\.managed\.profiles has no profile for prod\)/);
    // Turned off, none of this is checked.
    const off = withDemo((d) => {
      d.demo.enabled = false;
      delete d.authentication.allEmployeesGroup;
    });
    assert.equal(cli(["validate", "instance", off]).code, 0);
  });

  it("demo.environment moves it: prod on a VNet is fine with the demo in nonprod, which needs the mode, a profile and a host", () => {
    const nonprod = cli(["validate", "instance", withDemo((d) => {
      PROD_ON_VNET(d);
      d.demo.environment = "nonprod";
    })]);
    assert.equal(nonprod.code, 0, nonprod.stdout + nonprod.stderr);
    const unknown = cli(["validate", "instance", withDemo((d) => (d.demo.environment = "staging"))]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stdout, /demo\.environment/);
    assert.match(unknown.stdout + unknown.stderr, /staging/);
    // Off, a demo.environment that isn't one is still a wrong reference.
    assert.equal(cli(["validate", "instance", withDemo((d) => {
      d.demo.enabled = false;
      d.demo.environment = "staging";
    })]).code, 1);
    const noProfile = cli(["validate", "instance", withDemo((d) => {
      d.demo.environment = "nonprod";
      d.frontDoor.managed.profiles = d.frontDoor.managed.profiles.filter((p: Doc) => p.environment !== "nonprod");
    })]);
    assert.equal(noProfile.code, 1);
    assert.match(noProfile.stdout + noProfile.stderr, /frontDoor\.managed\.profiles has no profile for nonprod/);
    const nonprodVnet = cli(["validate", "instance", withDemo((d) => {
      d.demo.environment = "nonprod";
      d.environments.find((e: Doc) => e.name === "nonprod").networkModes.externalOnly = {
        network: "vnet", vnetAddressSpace: "10.20.0.0/23", caeSubnetPrefix: "10.20.0.0/25", privateEndpointSubnetPrefix: "10.20.1.0/24",
      };
    })]);
    assert.equal(nonprodVnet.code, 1);
    assert.match(nonprodVnet.stdout + nonprodVnet.stderr, /Azure-managed network in the demo's environment nonprod/);
    // No zone that allows nonprod: only an explicit demo.hostName gives it a host.
    const zoneless = (d: Doc): void => {
      d.demo.environment = "nonprod";
      for (const z of d.dns.zones) z.allowedEnvironments = z.allowedEnvironments.filter((e: string) => e !== "nonprod");
    };
    const noZone = cli(["validate", "instance", withDemo(zoneless)]);
    assert.equal(noZone.code, 1);
    assert.match(noZone.stdout + noZone.stderr, /needs a host name \(dns\.zones has no zone that allows nonprod\): set demo\.hostName/);
    const explicit = cli(["validate", "instance", withDemo((d) => {
      zoneless(d);
      d.demo.hostName = "demo.contoso.com";
    })]);
    assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr);
  });
});

describe("platform environment demo-inputs", () => {
  it("writes exactly infra/platform/pipeline/examples/contoso-prod.demo.json (auto = pass 2 with demo.clientId and the secret)", () => {
    const r = demoInputs();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^OK {2}demo inputs for prod \(pass 2\) written to /m);
    assert.deepEqual(r.out, read(join(PIPELINE_EXAMPLES, "contoso-prod.demo.json")));
    assert.equal(r.out!.demoImageDigest, read(IMAGES).images["saf-demo"].digest);
  });

  it("says {enabled: false} when the demo is off, without reading saf-demo's pin", () => {
    const r = demoInputs({ instance: EXAMPLE, secret: null, ranges: null });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, { enabled: false });
    assert.match(r.stdout, /the hosted demo is off/);
  });

  it("auto is pass 1 until demo.clientId is set and the secret exists; pass 2 needs both; only in its environment", () => {
    const noSecret = demoInputs({ secret: "absent" }).out!;
    assert.equal(noSecret.demoImageDigest, "");
    assert.equal(noSecret.demoClientId, "");
    assert.equal(noSecret.easyAuthSecretExists, false);
    const noClient = demoInputs({ instance: withDemo((d) => delete d.demo.clientId) }).out!;
    assert.equal(noClient.demoImageDigest, "");
    assert.equal(noClient.easyAuthSecretExists, true, "the role on the secret comes in pass 1 already");
    const forced = demoInputs({ pass: "2", secret: "absent" });
    assert.equal(forced.code, 1);
    assert.match(forced.stderr, /pass 2 needs the demo's Easy Auth secret easyauth-portal/);
    const forcedNoClient = demoInputs({ pass: "2", instance: withDemo((d) => delete d.demo.clientId) });
    assert.equal(forcedNoClient.code, 1);
    assert.match(forcedNoClient.stderr, /demo\.clientId is required for pass 2/);
    // Another environment's pipeline only removes what an earlier run left there.
    const nonprod = demoInputs({ env: "nonprod" });
    assert.equal(nonprod.code, 0, nonprod.stderr);
    assert.deepEqual(nonprod.out, { enabled: false });
    // Without --fd-ranges (the validate stage) the list is empty; demo.bicep refuses pass 2 without it.
    assert.deepEqual(demoInputs({ ranges: null }).out!.frontDoor.backendIpRanges, []);
    assert.equal(demoInputs({ secret: "maybe" }).code, 1);
  });

  it("names its host and zone like the portal's: demo.hostName, else demo.{default zone}; a zone in the host's subscription is written", () => {
    const own = demoInputs({ instance: withDemo((d) => (d.demo.hostName = "showcase.contoso.eu")) });
    assert.equal(own.code, 1, "a host in a zone of dns.zones must be reserved");
    const ownReserved = demoInputs({ instance: withDemo((d) => {
      d.demo.hostName = "showcase.contoso.eu";
      d.dns.reservedSubdomains.push("showcase");
    }) });
    assert.equal(ownReserved.code, 0, ownReserved.stderr);
    assert.equal(ownReserved.out!.frontDoor.hostName, "showcase.contoso.eu");
    const zone = `/subscriptions/${PROD_SUB}/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com`;
    const inHost = demoInputs({ instance: withDemo((d) => (d.dns.zones[0].azureDnsZoneId = zone)) });
    assert.equal(inHost.code, 0, inHost.stderr);
    assert.equal(inHost.out!.frontDoor.dnsZoneId, zone);
  });

  it("with demo.environment nonprod: exactly infra/platform/pipeline/examples/contoso-nonprod.demo.json there, off in the host", () => {
    const instance = withDemo((d) => {
      PROD_ON_VNET(d);
      d.demo.environment = "nonprod";
    });
    const r = demoInputs({ instance, env: "nonprod" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^OK {2}demo inputs for nonprod \(pass 2\) written to /m);
    assert.deepEqual(r.out, read(join(PIPELINE_EXAMPLES, "contoso-nonprod.demo.json")));
    assert.deepEqual(demoInputs({ instance, env: "prod" }).out, { enabled: false });
    // The default zone that allows nonprod, in nonprod's subscription, is written.
    const zone = `/subscriptions/${NONPROD_SUB}/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com`;
    const inSub = demoInputs({ instance: withDemo((d) => {
      d.demo.environment = "nonprod";
      d.dns.zones[0].azureDnsZoneId = zone;
    }), env: "nonprod" });
    assert.equal(inSub.out!.frontDoor.dnsZoneId, zone);
  });
});

describe("the generated inputs of the host's platform pipeline (ADR-0074)", () => {
  it("carry the demo as instance.yaml holds it: demo.clientId as soon as it is set, nothing the run reads from Azure", () => {
    const inputs = (file: string): Doc => {
      const inst = loadInstanceFile(file);
      return platformInputs(inst, inst.environments.find((e) => e.name === "prod")!).demo as Doc;
    };
    const on = inputs(withDemo());
    assert.equal(on.enabled, true);
    assert.equal(on.demoClientId, CLIENT);
    for (const k of ["demoImageDigest", "easyAuthSecretExists"]) assert.equal(k in on, false, k);
    assert.deepEqual(on.frontDoor, { hostName: "demo.contoso.com", dnsZoneId: "" });
    assert.equal(inputs(withDemo((d) => delete d.demo.clientId)).demoClientId, "");
    assert.deepEqual(inputs(EXAMPLE), { enabled: false });
    // Every other environment says {enabled: false}, so moving the demo starts the pipeline that removes it.
    const inst = loadInstanceFile(withDemo());
    assert.deepEqual(platformInputs(inst, inst.environments.find((e) => e.name === "nonprod")!).demo, { enabled: false });
    const moved = loadInstanceFile(withDemo((d) => (d.demo.environment = "nonprod")));
    assert.deepEqual(inputs(withDemo((d) => (d.demo.environment = "nonprod"))), { enabled: false });
    assert.equal((platformInputs(moved, moved.environments.find((e) => e.name === "nonprod")!).demo as Doc).environmentName, "nonprod");
  });
});

describe("platform environment demo-removal", () => {
  const names = {
    outputs: {
      platformResourceGroup: "rg-contoso-platform-prod",
      platformRegistry: "crcontosoprodabc123",
      environmentVaultPublic: "kvcontosoprodpabcde",
      frontDoorProfile: "afd-contoso-prod",
      frontDoorEndpoint: "fde-contoso-prod",
      demoDeployment: "demo-contoso-prod",
      demoResourceGroup: "rg-contoso-demo-prod",
      demoIdentity: "id-contoso-demo-prod",
      demoEasyAuthSecret: "easyauth-portal",
      demoDnsOwner: "portal--demo",
      frontDoorDemoOriginGroup: "og-portal-prod--demo",
      frontDoorDemoOrigin: "orig-portal-prod--demo",
      frontDoorDemoRoute: "route-portal-prod--demo",
    },
  };
  const profile = `/subscriptions/${PROD_SUB}/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.Cdn/profiles/afd-contoso-prod`;
  const removal = (record?: unknown, sub = PROD_SUB) => {
    const output = join(tmp(), "removal.json");
    const r = cli([
      "environment", "demo-removal", "--names", writeTmp("names.json", names), "--subscription", sub,
      ...(record === undefined ? [] : ["--record", writeTmp("record.json", record)]), "--output", output,
    ]);
    let out: Doc | undefined;
    try {
      out = read(output);
    } catch {
      out = undefined;
    }
    return { ...r, out };
  };

  it("without a record: the fixed names only (route, origin, origin group), the two role scopes and the resource group", () => {
    const r = removal();
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, {
      resourceGroup: "rg-contoso-demo-prod",
      identity: { resourceGroup: "rg-contoso-demo-prod", name: "id-contoso-demo-prod" },
      roleScopes: [
        `/subscriptions/${PROD_SUB}/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.ContainerRegistry/registries/crcontosoprodabc123`,
        `/subscriptions/${PROD_SUB}/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.KeyVault/vaults/kvcontosoprodpabcde/secrets/easyauth-portal`,
      ],
      frontDoor: [
        { kind: "route", id: `${profile}/afdEndpoints/fde-contoso-prod/routes/route-portal-prod--demo` },
        { kind: "origin", id: `${profile}/originGroups/og-portal-prod--demo/origins/orig-portal-prod--demo` },
        { kind: "originGroup", id: `${profile}/originGroups/og-portal-prod--demo` },
      ],
      customDomainHost: null,
      dns: [],
      dnsOwner: "portal--demo",
    });
  });

  it("with the record: the custom domain of its last host name, and the DNS records of a zone in this subscription", () => {
    const zone = `/subscriptions/${PROD_SUB}/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com`;
    const record = { properties: { parameters: { frontDoor: { value: { hostName: "demo.contoso.com", dnsZoneId: zone, backendIpRanges: [] } } } } };
    const r = removal(record);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out!.frontDoor.map((t: Doc) => t.kind), ["route", "customDomain", "origin", "originGroup"]);
    assert.equal(r.out!.frontDoor[1].id, `${profile}/customDomains/cd-demo-contoso-com`);
    assert.equal(r.out!.customDomainHost, "demo.contoso.com");
    assert.deepEqual(r.out!.dns, [
      { kind: "CNAME", id: `/subscriptions/${PROD_SUB}/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com/CNAME/demo` },
      { kind: "TXT", id: `/subscriptions/${PROD_SUB}/resourceGroups/rg-dns/providers/Microsoft.Network/dnszones/contoso.com/TXT/_dnsauth.demo` },
    ]);
    // A zone in another subscription was never written (records by hand): nothing to delete there.
    const foreign = removal({ properties: { parameters: { frontDoor: { value: { hostName: "demo.contoso.com", dnsZoneId: zone.replace(PROD_SUB, "00000000-0000-0000-0000-00000000d001") } } } } });
    assert.deepEqual(foreign.out!.dns, []);
  });

  it("refuses names it can't trust and a subscription that isn't a GUID", () => {
    assert.equal(removal(undefined, "prod").code, 1);
    const bad = cli(["environment", "demo-removal", "--names", writeTmp("n.json", { outputs: { ...names.outputs, demoResourceGroup: "../x" } }), "--subscription", PROD_SUB, "--output", join(tmp(), "o.json")]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /no valid output demoResourceGroup/);
  });
});

describe("platform instance (the hosted demo, ADR-0079)", () => {
  it("inputs demo-registration writes exactly infra/platform/instance/examples/contoso-prod.demo-registration.json", () => {
    const r = cli(["instance", "inputs", "demo-registration", "--instance", withDemo()]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), read(join(INSTANCE_EXAMPLES, "contoso-prod.demo-registration.json")));
    const own = cli(["instance", "inputs", "demo-registration", "--instance", withDemo((d) => (d.demo.accessGroup = { objectId: "00000000-0000-0000-0000-00000000C301" }))]);
    assert.equal(JSON.parse(own.stdout).accessGroupId, "00000000-0000-0000-0000-00000000c301");
    const off = cli(["instance", "inputs", "demo-registration", "--instance", EXAMPLE]);
    assert.equal(off.code, 1);
    assert.match(off.stderr, /doesn't turn the hosted demo on/);
    // In nonprod: that environment's name and kind (its uniqueName {prefix}-portal-nonprod--demo).
    const np = cli(["instance", "inputs", "demo-registration", "--instance", withDemo((d) => (d.demo.environment = "nonprod"))]);
    assert.equal(np.code, 0, np.stderr);
    assert.deepEqual([JSON.parse(np.stdout).environmentName, JSON.parse(np.stdout).environmentKind], ["nonprod", "nonprod"]);
  });

  it("sync writes demo.clientId from the demo registration's outputs, and says nothing of a demo an instance doesn't have", () => {
    const text = readFileSync(withDemo((d) => delete d.demo.clientId), "utf8");
    const f = writeTmp("instance.yaml", text);
    const outputs = writeTmp("demo-registration.json", { clientId: { type: "String", value: CLIENT.toUpperCase() } });
    const dry = cli(["instance", "sync", "--instance", f, "--outputs", HOST]);
    assert.match(dry.stdout, /demo\.clientId\s+not available: no hosted demo registration yet \(deployment entra-portal-prod--demo, --demo-registration\)/);
    const r = cli(["instance", "sync", "--instance", f, "--outputs", HOST, "--demo-registration", outputs, "--write"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((parse(readFileSync(f, "utf8")) as Doc).demo.clientId, CLIENT);
    assert.doesNotMatch(cli(["instance", "sync", "--instance", EXAMPLE, "--outputs", HOST]).stdout, /demo\./);
    const bad = cli(["instance", "sync", "--instance", f, "--outputs", HOST, "--demo-registration", writeTmp("x.json", { clientId: "nope" })]);
    assert.equal(bad.code, 1);
    assert.equal(cli(["instance", "inputs", "roles", "--instance", EXAMPLE, "--demo-registration", outputs]).code, 2);
  });

  it("facts name the demo's deployments, resource group, Container App and secret, and count its CAE when it is on", () => {
    const facts = (file: string) => Object.fromEntries(cli(["instance", "facts", "--instance", file]).stdout.trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const off = facts(EXAMPLE);
    assert.equal(off.demoEnabled, "false");
    assert.equal(off["managedEnvironments.00000000-0000-0000-0000-00000000b001.westeurope"], "3");
    const on = facts(withDemo());
    assert.deepEqual(
      [on.demoEnabled, on.demoRegistrationDeployment, on.demoDeployment, on.demoResourceGroup, on.demoContainerApp, on.demoSecretName],
      ["true", "entra-portal-prod--demo", "demo-contoso-prod", "rg-contoso-demo-prod", "ca-contoso-demo-prod", "easyauth-portal"],
    );
    assert.equal(on.demoEnvironment, "prod");
    assert.equal(on["managedEnvironments.00000000-0000-0000-0000-00000000b001.westeurope"], "4");
    const np = facts(withDemo((d) => (d.demo.environment = "nonprod")));
    assert.deepEqual(
      [np.demoEnvironment, np.demoRegistrationDeployment, np.demoDeployment, np.demoResourceGroup, np.demoContainerApp],
      ["nonprod", "entra-portal-nonprod--demo", "demo-contoso-nonprod", "rg-contoso-demo-nonprod", "ca-contoso-demo-nonprod"],
    );
    // Its CAE counts in nonprod's subscription, not the host's.
    assert.equal(np["managedEnvironments.00000000-0000-0000-0000-00000000b001.westeurope"], "3");
    assert.equal(
      Number(np[`managedEnvironments.${NONPROD_SUB}.westeurope`]),
      Number(off[`managedEnvironments.${NONPROD_SUB}.westeurope`]) + 1,
    );
  });
});
