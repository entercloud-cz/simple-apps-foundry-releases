import { azureNamesOf } from "../hosts-apps.js";
import { CheckFailed, MiB, isObject, own, readJson } from "../pipeline/common.js";
import { ZONE_ID_RE } from "../provisioning/frontdoor-plan.js";
import { backendRangesProblems } from "../provisioning/frontdoor-ranges.js";
import { MANAGED_BY_TAG, instanceDefault, instanceEnv, loadInstanceFile } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { portalHost as apiBaseUrlHost, zoneOfHost } from "../validate-app.js";
import { frontDoorCustomDomain } from "../naming.js";
import type { DnsZoneView } from "../validate-app.js";
import { pinnedImageDigest } from "./inputs.js";
import { namesOutputs } from "./names.js";
import type { NamesOutputs } from "./names.js";
import { portalHost } from "./portal-host.js";

/**
 * The hosted portal demo (ADR-0079): instance.yaml `demo`, off unless `demo.enabled` is true.
 *
 * - demoEnvironment: the environment it runs in, `demo.environment`, else portal.hostEnvironment.
 * - demoHost: its own host name through the managed Front Door profile of the demo's environment, as the portal's
 *   (ADR-0071): `demo.hostName`, else `demo.{zone}` of that environment's default DNS zone (the zone of dns.zones
 *   that is `default` and allows it, else the first that allows it) when frontDoor.managed.profiles has it. A host
 *   inside a zone of dns.zones must be a reserved subdomain of it, and it is never the portal's own host name or
 *   address.
 * - demoAccessGroup: `demo.accessGroup`, else `authentication.allEmployeesGroup`.
 * - demoProblems: what `platform validate instance`, `demo-inputs` and `instance inputs demo-registration` refuse
 *   when the demo is on: an environment that isn't one, no access group, no host name (no managed Front Door profile
 *   in the demo's environment, or neither a DNS zone that allows it nor demo.hostName), an environment without an
 *   External-only mode on the Azure-managed network (its public environment vault and kvset job hold the demo's
 *   Easy Auth secret).
 * - demoInputs (`platform environment demo-inputs`): the JSON infra/platform/pipeline/demo.bicepparam reads
 *   (SAF_DEMO_JSON) in the demo's environment; `{enabled: false}` when the demo is off or runs in another
 *   environment, so that environment's pipeline removes what an earlier run left there.
 * - demoRemoval (`platform environment demo-removal`): what an environment's platform pipeline removes when the demo
 *   is off or runs in another environment,
 *   from demo-names.bicep's names and the demo's deployment record (its last frontDoor parameter names the
 *   custom domain and the DNS records it wrote).
 */

/** instance.schema.json default of dns.reservedSubdomains. */
const DEFAULT_RESERVED = ["www", "mail", "portal", "platform", "api", "admin", "autodiscover", "demo"];
const HOST_RE = /^(?=.{1,244}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){2,}$/;

type Zone = DnsZoneView & { default?: boolean };

export interface DemoHost {
  hostName: string;
  dnsZoneId: string;
  /** instance.yaml (demo.hostName), default (demo.{zone}) or none. */
  source: "instance.yaml" | "default" | "none";
  /** Why there is none. */
  reason?: string;
  zone?: string;
}

export const demoEnabled = (inst: { demo?: { enabled?: boolean } }): boolean => inst.demo?.enabled === true;

/** The environment the demo runs in: demo.environment, else portal.hostEnvironment (ADR-0079). */
export const demoEnvironment = (inst: { demo?: { environment?: string }; portal?: { hostEnvironment?: string } }): string =>
  inst.demo?.environment ?? inst.portal?.hostEnvironment ?? "";

/** The group whose members may sign in: demo.accessGroup, else authentication.allEmployeesGroup. */
export function demoAccessGroup(inst: Instance): { objectId: string; source: "demo.accessGroup" | "authentication.allEmployeesGroup" } | undefined {
  if (inst.demo?.accessGroup?.objectId) return { objectId: inst.demo.accessGroup.objectId.toLowerCase(), source: "demo.accessGroup" };
  const all = inst.authentication?.allEmployeesGroup?.objectId;
  return all ? { objectId: all.toLowerCase(), source: "authentication.allEmployeesGroup" } : undefined;
}

export function demoHost(inst: Instance): { host: DemoHost; problems: string[] } {
  const demoEnv = demoEnvironment(inst);
  const zones = (inst.dns?.zones ?? []) as Zone[];
  const mode = inst.frontDoor?.mode ?? "managed";
  const hasProfile = mode === "managed" && (inst.frontDoor?.managed?.profiles ?? []).some((p) => p.environment === demoEnv);
  const problems: string[] = [];
  let hostName = "";
  let source: DemoHost["source"] = "none";
  let reason: string | undefined;
  if (inst.demo?.hostName !== undefined) {
    hostName = inst.demo.hostName.toLowerCase();
    source = "instance.yaml";
  } else if (!hasProfile) {
    reason = mode !== "managed" ? `frontDoor.mode is ${mode}` : `frontDoor.managed.profiles has no profile for ${demoEnv}`;
  } else {
    const allowed = zones.filter((z) => z.allowedEnvironments.includes(demoEnv));
    const zone = allowed.find((z) => z.default === true) ?? allowed[0];
    if (!zone) reason = `dns.zones has no zone that allows ${demoEnv}`;
    else {
      hostName = `demo.${zone.name.toLowerCase()}`;
      source = "default";
    }
  }
  if (!hostName) {
    problems.push(
      `the hosted demo needs a host name (${reason ?? "none"}): set demo.hostName, or give the demo's environment ${demoEnv} a managed Front Door profile and a DNS zone of dns.zones that allows it (the default is demo.{zone}; ADR-0079).`,
    );
    return { host: { hostName: "", dnsZoneId: "", source: "none", ...(reason ? { reason } : {}) }, problems };
  }
  if (!HOST_RE.test(hostName)) problems.push(`demo.hostName "${hostName.slice(0, 80)}" must be a lowercase host name with at least three labels (a-z, 0-9, inner hyphens).`);
  if (!hasProfile) {
    problems.push(
      `the demo's host name ${hostName} needs a managed Front Door profile in the demo's environment ${demoEnv} (frontDoor.mode managed, frontDoor.managed.profiles with environment ${demoEnv}): the demo is reached only through Front Door (ADR-0079).`,
    );
  }
  const portalOwn = portalHost(inst).host.hostName;
  if (hostName === portalOwn || hostName === apiBaseUrlHost(inst)) problems.push(`the demo's host name ${hostName} is the portal's own; give the demo another (demo.hostName).`);
  const zone = zoneOfHost(zones, hostName);
  let dnsZoneId = "";
  if (zone) {
    const reserved = (inst.dns?.reservedSubdomains ?? DEFAULT_RESERVED).map((s) => s.toLowerCase());
    const relative = hostName.slice(0, hostName.length - zone.name.length - 1);
    if (!reserved.includes(relative)) {
      problems.push(
        `the demo's host name ${hostName} is in the DNS zone ${zone.name}, so its subdomain "${relative}" must be in dns.reservedSubdomains: otherwise an app could be given the same host.`,
      );
    }
    let subscriptionId = "";
    try {
      subscriptionId = instanceEnv(inst, demoEnv).subscriptionId;
    } catch {
      // demoProblems reports an environment that isn't one.
    }
    const zoneSubscription = /^\/subscriptions\/([^/]+)\//i.exec(zone.azureDnsZoneId ?? "")?.[1];
    if (zone.provider === "azureDns" && zone.azureDnsZoneId && zoneSubscription?.toLowerCase() === subscriptionId.toLowerCase()) {
      dnsZoneId = zone.azureDnsZoneId;
    }
  }
  return { host: { hostName, dnsZoneId, source, ...(zone ? { zone: zone.name } : {}) }, problems };
}

/** What the demo needs when it is on (nothing when it is off). */
export function demoProblems(inst: Instance): string[] {
  if (!demoEnabled(inst)) return [];
  const problems: string[] = [];
  if (!demoAccessGroup(inst)) {
    problems.push(
      "demo.enabled needs an access group: set demo.accessGroup (the Entra group whose members may sign in to the demo) or authentication.allEmployeesGroup (ADR-0077); without one nobody could sign in.",
    );
  }
  const name = demoEnvironment(inst);
  const env = (inst.environments ?? []).find((e) => e.name === name);
  if (!env) {
    problems.push(
      `the hosted demo's environment ${name.slice(0, 40) || "(none)"} is not one of environments[] (demo.environment, else portal.hostEnvironment; ADR-0079).`,
    );
    return problems;
  }
  const ext = env.networkModes?.externalOnly;
  const network = ext === undefined ? undefined : (ext.network ?? instanceDefault<string>("$defs/externalOnlyMode/properties/network"));
  if (network !== "managed") {
    problems.push(
      `demo.enabled needs the External-only mode on the Azure-managed network in the demo's environment ${env.name} (environments[].networkModes.externalOnly, network managed): its public environment vault and kvset job hold the demo's sign-in secret (ADR-0079). Choose an environment that has it with demo.environment, or give ${env.name} that mode.`,
    );
  }
  problems.push(...demoHost(inst).problems);
  return problems;
}

export type DemoPass = 1 | 2 | "auto";
export type DemoSecretState = "present" | "absent";

export function demoInputs(inst: Instance, envName: string, digest: string, pass: DemoPass, secret: DemoSecretState = "absent", fdRanges?: unknown): Record<string, unknown> {
  const env = instanceEnv(inst, envName);
  // Off, or in another environment: this environment's pipeline only removes what an earlier run left here.
  if (!demoEnabled(inst) || demoEnvironment(inst) !== env.name) return { enabled: false };
  const problems = demoProblems(inst);
  if (!inst.tenantId) problems.push("instance.yaml tenantId is required: the demo's sign-in is issued by it.");
  const clientId = (inst.demo?.clientId ?? "").toLowerCase();
  const effective: 1 | 2 = pass === "auto" ? (clientId && secret === "present" ? 2 : 1) : pass;
  if (effective === 2 && !clientId) {
    problems.push("instance.yaml demo.clientId is required for pass 2 (the Container App): the client ID of the demo registration (instance.sh demo-registration, then instance.sh sync).");
  }
  if (effective === 2 && secret !== "present") {
    problems.push(`pass 2 needs the demo's Easy Auth secret easyauth-portal in the public environment vault of ${env.name} (--secret present; instance.sh demo-secret writes it).`);
  }
  const host = demoHost(inst).host;
  let ranges: string[] = [];
  if (fdRanges !== undefined) {
    const list = isObject(fdRanges) ? own(fdRanges, "ranges") : undefined;
    const rangeProblems = backendRangesProblems(list, "--fd-ranges ranges");
    if (rangeProblems.length) problems.push(...rangeProblems);
    else ranges = list as string[];
  }
  // Without --fd-ranges the list stays empty: the validate stage has no Azure to read them from, and demo.bicep
  // refuses pass 2 without ranges, so a plan that couldn't resolve them stops at its ARM validate.
  if (problems.length) throw new CheckFailed(problems);
  return {
    enabled: true,
    prefix: inst.naming.prefix,
    environmentName: env.name,
    environmentNaming: azureNamesOf(env),
    location: env.region ?? inst.defaultRegion,
    tenantId: inst.tenantId!.toLowerCase(),
    demoImageDigest: effective === 1 ? "" : digest,
    demoClientId: effective === 1 ? "" : clientId,
    vaultGeneration: env.vaultGeneration ?? instanceDefault<number>("$defs/environment/properties/vaultGeneration"),
    easyAuthSecretExists: secret === "present",
    frontDoor: { hostName: host.hostName, dnsZoneId: host.dnsZoneId, backendIpRanges: ranges },
    managedBy: MANAGED_BY_TAG,
    tags: {},
  };
}

export function demoInputsFiles(args: { instance: string; env: string; images: string; pass: string; secret?: string; fdRanges?: string }): Record<string, unknown> {
  if (args.pass !== "1" && args.pass !== "2" && args.pass !== "auto") {
    throw new CheckFailed(["--pass must be 1 (no Container App), 2 (the Container App; needs demo.clientId and the secret) or auto (2 once both are there, else 1)."]);
  }
  if (args.secret !== undefined && args.secret !== "present" && args.secret !== "absent") {
    throw new CheckFailed(["--secret must be present or absent (whether easyauth-portal exists in the environment's public environment vault)."]);
  }
  const inst = loadInstanceFile(args.instance);
  const pass: DemoPass = args.pass === "auto" ? "auto" : args.pass === "1" ? 1 : 2;
  const ranges = args.fdRanges !== undefined ? readJson(args.fdRanges, 4 * MiB, "--fd-ranges") : undefined;
  // The digest is read only for the demo: an instance without it never needs images.json's saf-demo.
  const digest = demoEnabled(inst) ? pinnedImageDigest(args.images, "saf-demo") : "";
  return demoInputs(inst, args.env, digest, pass, (args.secret ?? "absent") as DemoSecretState, ranges);
}

// ------------------------------------------------------------------------------------------------
// Removal (ADR-0079): what an environment's platform pipeline deletes when instance.yaml turns the demo off or moves
// it to another environment (demo.environment).
// ------------------------------------------------------------------------------------------------

export interface DemoRemoval {
  /** rg-{prefix}-demo-{env}: deleted last, with the CAE, Container App and identity in it. */
  resourceGroup: string;
  identity: { resourceGroup: string; name: string };
  /** The only scopes whose assignments of the demo identity are deleted (demo.bicep writes exactly these two). */
  roleScopes: string[];
  /** In this order: route, custom domain (only with a host from the record), origin, origin group. */
  frontDoor: { kind: "route" | "customDomain" | "origin" | "originGroup"; id: string }[];
  /** The custom domain's host, which the deploy checks against the domain before it deletes it. */
  customDomainHost: string | null;
  /** The CNAME and _dnsauth TXT record sets demo.bicep wrote in an Azure DNS zone (only with the demo's mark). */
  dns: { kind: "CNAME" | "TXT"; id: string }[];
  dnsOwner: string;
}

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const NAME_RE = /^[A-Za-z0-9][-A-Za-z0-9_.()]{0,89}$/;

function nameOf(outputs: NamesOutputs<"demo-removal">, key: keyof NamesOutputs<"demo-removal">): string {
  const raw = outputs[key];
  const v = isObject(raw) && Object.hasOwn(raw, "value") ? own(raw, "value") : raw;
  if (typeof v !== "string" || !NAME_RE.test(v)) throw new CheckFailed([`--names has no valid output ${key} (demo-names.bicep).`]);
  return v;
}

/** The demo deployment record's last frontDoor parameter: {hostName, dnsZoneId}, or undefined. */
function recordFrontDoor(record: unknown): { hostName: string; dnsZoneId: string } | undefined {
  const props = isObject(record) ? own(record, "properties") : undefined;
  const params = isObject(props) ? own(props, "parameters") : undefined;
  const fd = isObject(params) ? own(params, "frontDoor") : undefined;
  const value = isObject(fd) ? own(fd, "value") : undefined;
  if (!isObject(value)) return undefined;
  const hostName = own(value, "hostName");
  const dnsZoneId = own(value, "dnsZoneId");
  if (typeof hostName !== "string" || !HOST_RE.test(hostName.toLowerCase())) return undefined;
  return { hostName: hostName.toLowerCase(), dnsZoneId: typeof dnsZoneId === "string" ? dnsZoneId : "" };
}

export function demoRemoval(names: unknown, subscription: string, record?: unknown): DemoRemoval {
  if (!GUID_RE.test(subscription)) throw new CheckFailed(["--subscription must be a subscription ID (a GUID)."]);
  const outputs = namesOutputs("demo-removal", names);
  if (!outputs) throw new CheckFailed(["--names must be the snapshot of demo-names.bicep (an object with outputs)."]);
  const sub = subscription.toLowerCase();
  const platformRg = nameOf(outputs, "platformResourceGroup");
  const demoRg = nameOf(outputs, "demoResourceGroup");
  const profile = `/subscriptions/${sub}/resourceGroups/${platformRg}/providers/Microsoft.Cdn/profiles/${nameOf(outputs, "frontDoorProfile")}`;
  const originGroup = `${profile}/originGroups/${nameOf(outputs, "frontDoorDemoOriginGroup")}`;
  const fd = recordFrontDoor(record);
  const frontDoor: DemoRemoval["frontDoor"] = [
    { kind: "route", id: `${profile}/afdEndpoints/${nameOf(outputs, "frontDoorEndpoint")}/routes/${nameOf(outputs, "frontDoorDemoRoute")}` },
    ...(fd ? [{ kind: "customDomain" as const, id: `${profile}/customDomains/${frontDoorCustomDomain(fd.hostName)}` }] : []),
    { kind: "origin", id: `${originGroup}/origins/${nameOf(outputs, "frontDoorDemoOrigin")}` },
    { kind: "originGroup", id: originGroup },
  ];
  const dns: DemoRemoval["dns"] = [];
  const zone = fd?.dnsZoneId ? ZONE_ID_RE.exec(fd.dnsZoneId) : null;
  if (fd && zone && zone[1]!.toLowerCase() === sub && fd.hostName.endsWith(`.${zone[3]!.toLowerCase()}`)) {
    const relative = fd.hostName.slice(0, fd.hostName.length - zone[3]!.length - 1);
    const base = `/subscriptions/${sub}/resourceGroups/${zone[2]!}/providers/Microsoft.Network/dnszones/${zone[3]!.toLowerCase()}`;
    dns.push({ kind: "CNAME", id: `${base}/CNAME/${relative}` }, { kind: "TXT", id: `${base}/TXT/_dnsauth.${relative}` });
  }
  return {
    resourceGroup: demoRg,
    identity: { resourceGroup: demoRg, name: nameOf(outputs, "demoIdentity") },
    roleScopes: [
      `/subscriptions/${sub}/resourceGroups/${platformRg}/providers/Microsoft.ContainerRegistry/registries/${nameOf(outputs, "platformRegistry")}`,
      `/subscriptions/${sub}/resourceGroups/${platformRg}/providers/Microsoft.KeyVault/vaults/${nameOf(outputs, "environmentVaultPublic")}/secrets/${nameOf(outputs, "demoEasyAuthSecret")}`,
    ],
    frontDoor,
    customDomainHost: fd ? fd.hostName : null,
    dns,
    dnsOwner: nameOf(outputs, "demoDnsOwner"),
  };
}

export function demoRemovalFiles(args: { names: string; subscription: string; record?: string }): DemoRemoval {
  const names = readJson(args.names, 4 * MiB, "--names");
  const record = args.record !== undefined ? readJson(args.record, 16 * MiB, "--record") : undefined;
  return demoRemoval(names, args.subscription, record);
}
