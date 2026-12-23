import { demoAccessGroup, demoEnabled, demoEnvironment, demoHost, demoProblems } from "../environment/demo.js";
import { portalHost } from "../environment/portal-host.js";
import { githubOidcIssuer } from "../github/federation.js";
import { azureNamesOf, hostsApps } from "../hosts-apps.js";
import { parseBootstrapOutputs } from "../ado/bootstrap.js";
import type { BootstrapOutputs, Federation } from "../ado/bootstrap.js";
import { CheckFailed, KiB, UsageError, isObject, own, readJson } from "../pipeline/common.js";
import { provisioningHostEnvironment } from "../provisioning/generate.js";
import { MANAGED_BY_TAG, instanceDefault, instanceEnv } from "../provisioning/model.js";
import { loadCheckedInstanceFile } from "./checked.js";
import type { Instance, InstanceEnv } from "../provisioning/model.js";
import { bootstrapDeployment, instanceServiceConnection, platformDeployment, portalDeployment, provisioningServiceConnection } from "../naming.js";

/**
 * `platform instance inputs <template>` (ADR-0066): the JSON infra/platform/instance/<template>.bicepparam
 * reads (SAF_INSTANCE_JSON) for the templates a person runs while onboarding an instance, from
 * instance.yaml and the instance's state (deployment outputs and the service connections' federation,
 * which instance.sh reads from Azure and Azure DevOps). Pure: files in, JSON out, no Azure calls. Every
 * schema default is resolved and a missing value fails here, so the parameter files take nothing else:
 *
 *   bootstrap (--env, --pass 1|2)  prefix, environmentName, environmentNaming (the environment's naming input, azureNamesOf:
 *       convention, role, token; ADR-0084), location (region ?? defaultRegion),
 *       instanceIdentities (the environment is portal.hostEnvironment), hostsApps (the environment offers a network
 *       mode; false only for the platform environment, ADR-0082, ADR-0084), entraEnvironments (in the host: every
 *       environment that hosts apps, list order, then each --existing-records-group that isn't one, in the order given: the
 *       Entra records groups rg-{prefix}-entra-{env} that already exist, which the list never drops, ADR-0084 section 8;
 *       [] elsewhere), federation ({} on pass 1; on pass 2 the
 *       environment's entry of --federation, provisioning and in the host adoAutomation and entra, each
 *       required), instancePrincipals ({} in the host; elsewhere the host's bootstrap outputs
 *       portalIdentity.principalId and entraProvisioningIdentity.principalId, --outputs <host>=<file>),
 *       github (a GitHub instance's host: {appsImported: scm.github.apps is set, appEnvironments: every environment
 *       that hosts apps, list order, each of which gets the Entra provisioning identity's credential github-entra-{env},
 *       ADR-0090 section 4}, ADR-0081; else null; a
 *       GitHub instance takes --pass 1 only), githubFederation (a GitHub instance with --github <file>, the --output of
 *       platform github bootstrap plan --phase config: the issuer of its host, the organisation's name and ID,
 *       platform-config's name and ID; else null), managedBy (MANAGED_BY_TAG), tags ({})
 *   roles                          prefix, environmentSubscriptionIds (every environment's, list order,
 *       each once)
 *   entra-permissions              entraProvisioningPrincipalId (the host's bootstrap output)
 *   portal-registration            prefix, environmentName, environmentNaming and environmentKind (the host's), productName,
 *       portalHostName (the portal's own host name, ADR-0071; without one --portal-outputs: portalFqdn of portal-{prefix}-{host}),
 *       devRedirectUris (--dev-redirect-uri, nonprod host only), platformAdminsGroupId, platformTeamGroupId,
 *       tenantId, portalIdentityPrincipalId (the host's bootstrap output portalIdentity.principalId)
 *   demo-registration              prefix, environmentName and environmentKind (the demo's environment: demo.environment,
 *       else the host), hostNaming (the portal host's naming input: the instance's own registrations follow the host's
 *       convention, ADR-0084 section 9), productName, demoHostName (demo.hostName, else demo.{default zone}; ADR-0079), accessGroupId (demo.accessGroup, else
 *       authentication.allEmployeesGroup), tenantId; only with demo.enabled true and nothing demoProblems refuses
 *   entra-audit-alert              prefix, location (the host's region, or --workspace-location),
 *       workspaceResourceId (--workspace, else the host's platform workspace: --platform-outputs
 *       logAnalyticsWorkspaceId of platform-{prefix}-{host}), entraProvisioningPrincipalId (the host's
 *       bootstrap output), actionGroupIds (the host's platform action group platformActionGroupId, then
 *       each --action-group), tags ({ManagedBy: MANAGED_BY_TAG})
 *
 * GUIDs are lowercased. Bootstrap outputs whose tenant or subscription isn't the instance's fail.
 */

export const INSTANCE_TEMPLATES = ["bootstrap", "roles", "entra-permissions", "portal-registration", "demo-registration", "entra-audit-alert"] as const;
export type InstanceTemplate = (typeof INSTANCE_TEMPLATES)[number];

const ENV_FILE_RE = /^([a-z][a-z0-9]{1,7})=(.+)$/;
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RESOURCE_ID_RE = /^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[^/]+\/providers\/[^/]+\/[^/]+\/[^/]+$/;

/** The state files `inputs` and `sync` take: each is optional here; a template that needs one fails without it. */
export interface InstanceState {
  /** Bootstrap outputs per environment (az deployment sub show -n bootstrap-{prefix}-{env} --query properties.outputs). */
  outputs: Record<string, BootstrapOutputs>;
  /** `federation` of `platform ado bootstrap plan|apply --phase connections --output`. */
  federation?: Record<string, Record<string, Federation | null | undefined>>;
  /** A GitHub instance: the organisation's ID and platform-config's (`platform github bootstrap --phase config`). */
  github?: { organizationId: number; platformConfig: { id: number; name: string } };
  /** Outputs of portal-{prefix}-{host} (portal.bicep). */
  portal?: Record<string, unknown>;
  /** Outputs of entra-portal-{host} (portal-registration.bicep). */
  registration?: Record<string, unknown>;
  /** Outputs of platform-{prefix}-{host} (environment.bicep). */
  platform?: Record<string, unknown>;
  /** Outputs of entra-portal-{demo environment}--demo (demo-registration.bicep, ADR-0079). */
  demoRegistration?: Record<string, unknown>;
}

export interface InputOptions {
  env?: string;
  pass?: string;
  /** --existing-records-group <env>: the Entra records groups that exist in the host's subscription (bootstrap, host only). */
  existingRecordsGroups?: string[];
  devRedirectUris?: string[];
  workspace?: string;
  workspaceLocation?: string;
  actionGroups?: string[];
}

/** ARM deployment outputs ({name: {type, value}}), the whole `az deployment ... show`, or plain values: name -> value. */
export function deploymentOutputs(v: unknown, label: string): Record<string, unknown> {
  let o = v;
  if (isObject(o) && isObject(own(o, "properties")) && isObject(own(own(o, "properties") as Record<string, unknown>, "outputs"))) {
    o = own(own(o, "properties") as Record<string, unknown>, "outputs");
  }
  if (!isObject(o)) throw new CheckFailed([`${label} must be a deployment's outputs (a JSON object).`]);
  const out: Record<string, unknown> = {};
  for (const [k, e] of Object.entries(o)) out[k] = isObject(e) && Object.hasOwn(e, "type") ? (Object.hasOwn(e, "value") ? e.value : null) : e;
  return out;
}

/** --outputs <env>=<file>: bootstrap outputs of an environment of this instance, for its tenant and subscription. */
export function bootstrapOutputsArg(inst: Instance, spec: string): [string, BootstrapOutputs] {
  const m = ENV_FILE_RE.exec(spec);
  if (!m) throw new UsageError(`--outputs must be <env>=<file> (got "${spec.slice(0, 60)}").`);
  const env = inst.environments.find((e) => e.name === m[1]);
  if (!env) throw new CheckFailed([`--outputs ${m[1]!}: not an environment of this instance.`]);
  const label = `--outputs ${env.name}`;
  const o = parseBootstrapOutputs(readJson(m[2]!, 256 * KiB, label), label);
  const problems: string[] = [];
  if (o.tenantId.toLowerCase() !== (inst.tenantId ?? "").toLowerCase()) problems.push(`${label} is for tenant ${o.tenantId}, not this instance's tenantId ${String(inst.tenantId)}.`);
  if (o.subscriptionId.toLowerCase() !== env.subscriptionId.toLowerCase()) problems.push(`${label} is for subscription ${o.subscriptionId}, not environment ${env.name}'s ${env.subscriptionId}.`);
  if (problems.length) throw new CheckFailed(problems);
  return [env.name, o];
}

/** --federation <file>: the `federation` of `platform ado bootstrap plan|apply --phase connections --output`. */
export function federationArg(path: string): NonNullable<InstanceState["federation"]> {
  const v = readJson(path, 1024 * KiB, "--federation");
  const f = isObject(v) ? own(v, "federation") : undefined;
  if (!isObject(f)) throw new CheckFailed(["--federation has no federation: it must be the --output of platform ado bootstrap plan|apply --phase connections."]);
  return f as NonNullable<InstanceState["federation"]>;
}

const location = (inst: Instance, env: InstanceEnv): string => env.region ?? inst.defaultRegion;
const productName = (inst: Instance): string => inst.productName ?? instanceDefault<string>("properties/productName");
const lowerGuid = (v: string): string => (GUID_RE.test(v) ? v.toLowerCase() : v);

function hostOutputs(inst: Instance, state: InstanceState, why: string): BootstrapOutputs {
  const host = provisioningHostEnvironment(inst);
  const o = Object.hasOwn(state.outputs, host) ? state.outputs[host] : undefined;
  if (!o) {
    throw new CheckFailed([
      `${why} needs the bootstrap outputs of the portal host environment ${host} (--outputs ${host}=<file>, deployment ${bootstrapDeployment(inst.naming.prefix, azureNamesOf(instanceEnv(inst, host)))}): bootstrap ${host} first.`,
    ]);
  }
  return o;
}

function hostPrincipal(inst: Instance, state: InstanceState, key: "portalIdentity" | "entraProvisioningIdentity", why: string): string {
  const o = hostOutputs(inst, state, why);
  const id = o[key];
  if (!id) {
    throw new CheckFailed([
      `the bootstrap outputs of ${provisioningHostEnvironment(inst)} (portal.hostEnvironment) have no ${key}: run that environment's bootstrap with this core version (instanceIdentities true there).`,
    ]);
  }
  return id.principalId.toLowerCase();
}

const ENV_NAME_RE = /^[a-z][a-z0-9]{1,7}$/;

/**
 * The Entra records groups of the portal host's subscription (ADR-0063, ADR-0084 section 8): every environment that hosts
 * apps, in list order, then each group that already exists (instance.sh reads rg-{prefix}-entra-* and passes the names), so
 * the list never shrinks: a group that is gone from the list would lose its assignable scope while the Entra Deployment
 * Operator role is still assigned there. The platform environment has none, so a group of that name is refused.
 */
export function entraRecordsEnvironments(inst: Instance, existing: string[] = []): string[] {
  const list = inst.environments.filter((e) => hostsApps(e)).map((e) => e.name);
  const problems: string[] = [];
  for (const g of existing) {
    if (!ENV_NAME_RE.test(g)) problems.push(`--existing-records-group "${g.slice(0, 40)}" is not an environment name (rg-{prefix}-entra-{env}).`);
    else if (g === "platform") problems.push("--existing-records-group platform: the platform environment hosts no app and has no Entra records group (ADR-0084 section 8).");
    else if (!list.includes(g)) list.push(g);
  }
  if (problems.length) throw new UsageError(problems.join(" "));
  return list;
}

/** Why a GitHub instance's bootstrap has no pass 2. */
export const GITHUB_ONE_PASS =
  "bootstrap pass 2 reads the service connections of an Azure DevOps instance: a GitHub instance's federated credentials come with its workflows (ADR-0081), so its bootstrap runs with --pass 1.";

/**
 * The service connections whose issuer and subject an environment's bootstrap pass 2 takes (ADR-0031): its provisioning
 * connection, and in the portal host sc-platform-ado and sc-platform-entra; each [purpose, connection].
 */
export function federationConnections(inst: Instance, envName: string): [string, string][] {
  const wanted: [string, string][] = [["provisioning", provisioningServiceConnection(envName)]];
  if (envName === provisioningHostEnvironment(inst)) wanted.push(["adoAutomation", instanceServiceConnection("ado")], ["entra", instanceServiceConnection("entra")]);
  return wanted;
}

/**
 * An environment's federation from --federation: each connection of federationConnections with its issuer and subject;
 * `missing` the connections without them (they don't exist yet), `problems` a line for each of those and each bad value.
 */
export function environmentFederation(
  inst: Instance,
  envName: string,
  all: NonNullable<InstanceState["federation"]>,
): { federation: Record<string, Federation>; missing: string[]; problems: string[] } {
  const entry = Object.hasOwn(all, envName) ? all[envName] : undefined;
  const federation: Record<string, Federation> = {};
  const missing: string[] = [];
  const problems: string[] = [];
  for (const [purpose, connection] of federationConnections(inst, envName)) {
    const f = isObject(entry) ? own(entry, purpose) : undefined;
    if (!isObject(f) || typeof own(f, "issuer") !== "string" || typeof own(f, "subject") !== "string") {
      missing.push(connection);
      problems.push(
        `--federation has no issuer and subject of ${connection} (environment ${envName}, ${purpose}): the service connection doesn't exist yet, so run platform ado bootstrap apply --phase connections first (a blocked row there says why).`,
      );
      continue;
    }
    const issuer = own(f, "issuer") as string;
    const subject = own(f, "subject") as string;
    if (!issuer.startsWith("https://") || !subject.trim()) problems.push(`--federation ${envName} ${purpose}: the issuer must be an https:// URL and the subject not empty.`);
    federation[purpose] = { issuer, subject };
  }
  return { federation, missing, problems };
}

function bootstrapInputs(inst: Instance, state: InstanceState, opts: InputOptions): Record<string, unknown> {
  if (!opts.env) throw new UsageError("bootstrap needs --env <name>.");
  if (opts.pass !== "1" && opts.pass !== "2") throw new UsageError("bootstrap needs --pass 1 (no federation yet) or 2 (the federated credentials of the service connections).");
  const env = instanceEnv(inst, opts.env);
  const host = provisioningHostEnvironment(inst);
  const isHost = env.name === host;
  const federation: Record<string, Federation> = {};
  const github = inst.scm.provider === "github";
  if (github && opts.pass === "2") throw new CheckFailed([GITHUB_ONE_PASS]);
  if (opts.pass === "2") {
    if (!state.federation) {
      throw new CheckFailed([
        `bootstrap pass 2 needs --federation <file>: the --output of platform ado bootstrap plan --phase connections (the service connections' issuer and subject, read back from Azure DevOps).`,
      ]);
    }
    const read = environmentFederation(inst, env.name, state.federation);
    if (read.problems.length) throw new CheckFailed(read.problems);
    Object.assign(federation, read.federation);
  } else if (state.federation) {
    throw new UsageError("--federation applies to --pass 2 only (pass 1 has no federated credential).");
  }
  return {
    prefix: inst.naming.prefix,
    environmentName: env.name,
    environmentNaming: azureNamesOf(env),
    location: location(inst, env),
    instanceIdentities: isHost,
    // ADR-0082 section 2: a portal-only host's provisioning identity writes only in its own groups.
    hostsApps: hostsApps(env),
    entraEnvironments: isHost ? entraRecordsEnvironments(inst, opts.existingRecordsGroups) : [],
    federation,
    instancePrincipals: isHost
      ? {}
      : {
          portal: hostPrincipal(inst, state, "portalIdentity", `the bootstrap of ${env.name} (not the portal host)`),
          entraProvisioning: hostPrincipal(inst, state, "entraProvisioningIdentity", `the bootstrap of ${env.name} (not the portal host)`),
        },
    // ADR-0081 section 6: a GitHub instance's App keys vault in the portal host; their signers once both Apps exist. And
    // the environments that host apps, each with the Entra provisioning identity's credential github-entra-{env}
    // (ADR-0090 section 4): the instance's own, never a records group of an environment that is gone.
    github: github && isHost ? { appsImported: inst.scm.github?.apps !== undefined, appEnvironments: inst.environments.filter((e) => hostsApps(e)).map((e) => e.name) } : null,
    // ... and in every environment the provisioning identity's federated credentials for core's platform and
    // provisioning workflows, in the host also the automation App's signer's and the Entra provisioning identity's, once
    // platform-config exists (--github; ADR-0090 section 4).
    githubFederation:
      github && state.github
        ? {
            issuer: githubOidcIssuer(inst.scm.github?.host ?? "github.com"),
            organization: inst.scm.github!.organization,
            ownerId: String(state.github.organizationId),
            platformConfig: state.github.platformConfig.name,
            platformConfigId: String(state.github.platformConfig.id),
          }
        : null,
    managedBy: MANAGED_BY_TAG,
    tags: {},
  };
}

function rolesInputs(inst: Instance): Record<string, unknown> {
  const ids: string[] = [];
  for (const e of inst.environments) {
    const id = e.subscriptionId.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return { prefix: inst.naming.prefix, environmentSubscriptionIds: ids };
}

function stringOutput(outputs: Record<string, unknown> | undefined, key: string, problem: string): string {
  const v = outputs ? own(outputs, key) : undefined;
  if (typeof v !== "string" || !v.trim()) throw new CheckFailed([problem]);
  return v;
}

function portalRegistrationInputs(inst: Instance, state: InstanceState, opts: InputOptions): Record<string, unknown> {
  const hostName = provisioningHostEnvironment(inst);
  const host = instanceEnv(inst, hostName);
  const deployment = portalDeployment(inst.naming.prefix, azureNamesOf(host).token);
  // The redirect URI's host (ADR-0071): the portal's own host name, known from instance.yaml before any portal
  // deployment, else the Container App's address from pass 1.
  const ownHost = portalHost(inst);
  if (ownHost.problems.length) throw new CheckFailed(ownHost.problems);
  let portalHostName = ownHost.host.hostName;
  if (!portalHostName) {
    if (!state.portal) {
      throw new CheckFailed([
        `the portal has no host name of its own (${ownHost.host.reason ?? "none"}), so its registration needs the Container App's address: --portal-outputs <file>, the outputs of ${deployment} (portal pass 1, by the platform pipeline of ${hostName}).`,
      ]);
    }
    portalHostName = stringOutput(state.portal, "portalFqdn", `--portal-outputs has no portalFqdn: ${deployment} must be portal pass 1 or later of this core version.`).toLowerCase();
  }
  const dev = opts.devRedirectUris ?? [];
  if (dev.length && host.kind !== "nonprod") {
    throw new CheckFailed([`--dev-redirect-uri: localhost redirect URIs are allowed only on a nonprod portal host, and ${hostName} is ${host.kind}.`]);
  }
  const team = inst.approvals?.platformTeam?.objectId;
  const admins = inst.platformAdmins?.objectId;
  if (!admins || !team || !inst.tenantId) throw new CheckFailed(["instance.yaml needs tenantId, platformAdmins.objectId and approvals.platformTeam.objectId for the portal registration."]);
  return {
    prefix: inst.naming.prefix,
    environmentName: hostName,
    environmentNaming: azureNamesOf(host),
    environmentKind: host.kind,
    productName: productName(inst),
    portalHostName,
    devRedirectUris: dev,
    platformAdminsGroupId: lowerGuid(admins),
    platformTeamGroupId: lowerGuid(team),
    tenantId: lowerGuid(inst.tenantId),
    portalIdentityPrincipalId: hostPrincipal(inst, state, "portalIdentity", "the portal registration"),
  };
}

/** The hosted portal demo's registration (ADR-0079): only when instance.yaml turns the demo on. */
function demoRegistrationInputs(inst: Instance): Record<string, unknown> {
  if (!demoEnabled(inst)) {
    throw new CheckFailed(["instance.yaml doesn't turn the hosted demo on (demo.enabled true, ADR-0079): set it first, with the demo's access group and host name (docs/runbooks/hosted-demo.md)."]);
  }
  const problems = demoProblems(inst);
  if (!inst.tenantId) problems.push("instance.yaml tenantId is required for the demo registration.");
  if (problems.length) throw new CheckFailed(problems);
  const env = instanceEnv(inst, demoEnvironment(inst));
  return {
    prefix: inst.naming.prefix,
    environmentName: env.name,
    environmentKind: env.kind,
    // The portal host's naming input, not the demo environment's (ADR-0084 section 9).
    hostNaming: azureNamesOf(instanceEnv(inst, provisioningHostEnvironment(inst))),
    productName: productName(inst),
    demoHostName: demoHost(inst).host.hostName,
    accessGroupId: demoAccessGroup(inst)!.objectId,
    tenantId: lowerGuid(inst.tenantId!),
  };
}

function auditAlertInputs(inst: Instance, state: InstanceState, opts: InputOptions): Record<string, unknown> {
  const hostName = provisioningHostEnvironment(inst);
  const host = instanceEnv(inst, hostName);
  const deployment = platformDeployment(inst.naming.prefix, azureNamesOf(host));
  if (!state.platform) {
    throw new CheckFailed([
      `the Entra audit alert needs the host's platform deployment: --platform-outputs <file>, the outputs of ${deployment} (the platform pipeline of ${hostName}): its action group, and its workspace unless --workspace names another.`,
    ]);
  }
  if ((opts.workspace === undefined) !== (opts.workspaceLocation === undefined)) {
    throw new UsageError("--workspace and --workspace-location go together (the workspace that receives the tenant's Entra audit log, and its region).");
  }
  const workspace = opts.workspace ?? stringOutput(state.platform, "logAnalyticsWorkspaceId", `--platform-outputs has no logAnalyticsWorkspaceId (${deployment}).`);
  const platformGroup = stringOutput(state.platform, "platformActionGroupId", `--platform-outputs has no platformActionGroupId (${deployment}).`);
  const problems: string[] = [];
  if (!RESOURCE_ID_RE.test(workspace) || !/\/providers\/microsoft\.operationalinsights\/workspaces\//i.test(workspace)) problems.push("the workspace must be the resource ID of a Log Analytics workspace.");
  const groups = [platformGroup, ...(opts.actionGroups ?? [])];
  for (const g of groups) if (!RESOURCE_ID_RE.test(g) || !/\/providers\/microsoft\.insights\/actiongroups\//i.test(g)) problems.push(`action group ${g.slice(0, 200)} is not the resource ID of an action group.`);
  if (new Set(groups.map((g) => g.toLowerCase())).size !== groups.length) problems.push("an action group is listed twice.");
  if (problems.length) throw new CheckFailed(problems);
  return {
    prefix: inst.naming.prefix,
    location: opts.workspaceLocation ?? location(inst, host),
    workspaceResourceId: workspace,
    entraProvisioningPrincipalId: hostPrincipal(inst, state, "entraProvisioningIdentity", "the Entra audit alert"),
    actionGroupIds: groups,
    tags: { ManagedBy: MANAGED_BY_TAG },
  };
}

export function instanceInputs(template: InstanceTemplate, inst: Instance, state: InstanceState, opts: InputOptions = {}): Record<string, unknown> {
  if (template !== "bootstrap" && (opts.env !== undefined || opts.pass !== undefined)) throw new UsageError("--env and --pass apply to bootstrap only.");
  if (template !== "bootstrap" && opts.existingRecordsGroups?.length) throw new UsageError("--existing-records-group applies to bootstrap only.");
  if (template !== "bootstrap" && state.federation) throw new UsageError("--federation applies to bootstrap only.");
  if (template !== "portal-registration" && (opts.devRedirectUris?.length || state.portal)) throw new UsageError("--dev-redirect-uri and --portal-outputs apply to portal-registration only.");
  if (state.demoRegistration) throw new UsageError("--demo-registration applies to sync only.");
  if (template !== "entra-audit-alert" && (opts.workspace !== undefined || opts.workspaceLocation !== undefined || opts.actionGroups?.length || state.platform)) {
    throw new UsageError("--workspace, --workspace-location, --action-group and --platform-outputs apply to entra-audit-alert only.");
  }
  switch (template) {
    case "bootstrap":
      return bootstrapInputs(inst, state, opts);
    case "roles":
      return rolesInputs(inst);
    case "entra-permissions":
      return { entraProvisioningPrincipalId: hostPrincipal(inst, state, "entraProvisioningIdentity", "the Graph permissions") };
    case "portal-registration":
      return portalRegistrationInputs(inst, state, opts);
    case "demo-registration":
      return demoRegistrationInputs(inst);
    case "entra-audit-alert":
      return auditAlertInputs(inst, state, opts);
  }
}

export interface StateFiles {
  outputs?: string[];
  federation?: string;
  /** A GitHub instance: the --output of `platform github bootstrap plan --phase config` (ADR-0081 section 6). */
  github?: string;
  portalOutputs?: string;
  registration?: string;
  platformOutputs?: string;
  demoRegistration?: string;
}

/** --github <file>: the organisation's and platform-config's IDs, from `platform github bootstrap plan --phase config --output`. */
function githubArg(inst: Instance, file: string): NonNullable<InstanceState["github"]> {
  if (inst.scm.provider !== "github") throw new UsageError("--github is for an instance on GitHub (scm.provider github).");
  const v = readJson(file, 64 * KiB, "--github");
  const orgId = isObject(v) ? own(v, "organizationId") : undefined;
  const config = isObject(v) ? own(v, "config") : undefined;
  const repo = isObject(config) ? own(config, "repository") : undefined;
  const id = isObject(repo) ? own(repo, "id") : undefined;
  const name = isObject(repo) ? own(repo, "name") : undefined;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (!ok(orgId) || !ok(id) || typeof name !== "string") {
    throw new CheckFailed([
      "--github has no organizationId and config.repository {id, name}: it must be the --output of platform github bootstrap plan --phase config, once platform-config exists (instance.sh github config --apply).",
    ]);
  }
  return { organizationId: orgId, platformConfig: { id, name } };
}

/** Reads the state files: bootstrap outputs (checked against the instance), federation and deployment outputs. */
export function loadState(inst: Instance, files: StateFiles): InstanceState {
  const state: InstanceState = { outputs: {} };
  for (const spec of files.outputs ?? []) {
    const [env, o] = bootstrapOutputsArg(inst, spec);
    if (Object.hasOwn(state.outputs, env)) throw new UsageError(`--outputs ${env} is given twice.`);
    state.outputs[env] = o;
  }
  if (files.federation !== undefined) state.federation = federationArg(files.federation);
  if (files.github !== undefined) state.github = githubArg(inst, files.github);
  if (files.portalOutputs !== undefined) state.portal = deploymentOutputs(readJson(files.portalOutputs, 1024 * KiB, "--portal-outputs"), "--portal-outputs");
  if (files.registration !== undefined) state.registration = deploymentOutputs(readJson(files.registration, 256 * KiB, "--registration"), "--registration");
  if (files.platformOutputs !== undefined) state.platform = deploymentOutputs(readJson(files.platformOutputs, 1024 * KiB, "--platform-outputs"), "--platform-outputs");
  if (files.demoRegistration !== undefined) {
    state.demoRegistration = deploymentOutputs(readJson(files.demoRegistration, 256 * KiB, "--demo-registration"), "--demo-registration");
  }
  return state;
}

export function instanceInputsFiles(template: string, args: { instance: string } & StateFiles & InputOptions): Record<string, unknown> {
  if (!(INSTANCE_TEMPLATES as readonly string[]).includes(template)) {
    throw new UsageError(`unknown template "${template.slice(0, 40)}"; templates: ${INSTANCE_TEMPLATES.join(", ")}.`);
  }
  const inst = loadCheckedInstanceFile(args.instance);
  return instanceInputs(template as InstanceTemplate, inst, loadState(inst, args), args);
}
