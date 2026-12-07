import { cellManagedEnvironmentName, cellPlatformJobName } from "../capacity.js";
import type { AzureNames } from "../hosts-apps.js";
import { CheckFailed } from "../pipeline/common.js";
import { nameEnv as e, nameFit as fit, nameJobKey as j, nameNaming, namePrefix as p, nameRoleSegment, nameSlug as s, PLATFORM_ENVIRONMENT } from "../naming-guards.js";

/**
 * The names the provisioning plan needs for every app of an environment (ADR-0050): ported from
 * infra/modules/naming/naming.bicep with its input guards and length limits, so the jobs plan_<env>
 * name hundreds of apps without one `bicep snapshot` each. test/naming-vectors.test.ts compares
 * every function here with infra/tests/naming-vectors.json, which infra/tests/check-naming.py checks
 * against naming.bicep, so the two can't drift (as the portal's port, portal/shared/src/naming.ts).
 * Invalid input throws CheckFailed, as naming.bicep's fail() stops a deployment.
 *
 * Which value a name follows (ADR-0084 section 5): an app's names and the portal's, the demo's and the network modes'
 * take the environment's effective token as `env` (a legacy environment's name is its token); the environment's own
 * names (the group, the records) take its naming input, `AzureNames` (azureNamesOf(env)), where a plain string is a
 * legacy environment's name (never `platform`, which is never legacy: it throws); the names in scopes the environments share (the Entra records, the portal-side endpoint
 * deployments, the registrations of an app) take the logical name.
 */

export type NetworkMode = "externalOnly" | "externalHybrid";

function modeAbbreviation(mode: string): string {
  if (mode === "externalOnly") return "ext";
  if (mode === "externalHybrid") return "hyb";
  throw new CheckFailed([`naming: unknown network mode "${mode.slice(0, 20)}" (externalOnly | externalHybrid).`]);
}

/** rg-{prefix}-app-{slug}-{env} */
export const appResourceGroup = (prefix: string, slug: string, env: string): string => fit(90, `rg-${p(prefix)}-app-${s(slug)}-${e(env)}`);
/** ca-{slug} */
export const containerApp = (slug: string): string => fit(31, `ca-${s(slug)}`);
/** {slug}: the app's repository in its registry (delivery pushes there; the registry purge lists it, ADR-0059). */
export const registryRepository = (slug: string): string => s(slug);
/** lz-{slug}-{env}: the landing zone's deployment at subscription scope. */
export const provisioningDeployment = (slug: string, env: string): string => fit(64, `lz-${s(slug)}-${e(env)}`);
/** release-{slug}: the release's deployment in the app resource group. */
export const releaseDeployment = (slug: string): string => fit(64, `release-${s(slug)}`);
/** fd-{slug}-{env}: the custom domain's deployment in the platform resource group. */
export const frontDoorDeployment = (slug: string, env: string): string => fit(64, `fd-${s(slug)}-${e(env)}`);
/** entra-{slug}-{env}: the registration's deployment in rg-{prefix}-entra-{env} (ADR-0063; before it in rg-{prefix}-entra); env is the logical name. */
export const entraDeployment = (slug: string, env: string): string => fit(64, `entra-${s(slug)}-${e(env)}`);
/** rg-{prefix}-entra: the instance's Entra deployments (entra-permissions, entra-portal-{env}, app records from before ADR-0063). */
export const entraResourceGroup = (prefix: string): string => fit(90, `rg-${p(prefix)}-entra`);
/**
 * rg-{prefix}-entra-{env}: one environment's Entra registration records (ADR-0063), in the portal host's subscription; env
 * is the logical name. The platform environment hosts no app, so it has none (ADR-0084 section 8).
 */
export const entraEnvironmentResourceGroup = (prefix: string, env: string): string => {
  if (env === PLATFORM_ENVIRONMENT) throw new CheckFailed(["naming: the platform environment hosts no app, so it has no Entra records group (ADR-0084 section 8)."]);
  return fit(90, `rg-${p(prefix)}-entra-${e(env)}`);
};
/**
 * The environment's own resource group (naming.bicep environmentResourceGroup, ADR-0084 R2): rg-{prefix}-{role}-{token} in
 * the role convention, rg-{prefix}-platform-{env} in the legacy one. A plain string is a legacy environment's name.
 */
export const platformResourceGroup = (prefix: string, env: AzureNames | string): string => {
  const n = nameNaming(env);
  return fit(90, n.convention === "role" ? `rg-${p(prefix)}-${nameRoleSegment(n)}` : `rg-${p(prefix)}-platform-${n.token}`);
};
/**
 * The environment's deployment of environment.bicep at subscription scope (ADR-0043; naming.bicep environmentDeployment,
 * ADR-0084 R2): environment-{prefix}-{role}-{token} in the role convention, platform-{prefix}-{env} in the legacy one.
 */
export const platformDeployment = (prefix: string, env: AzureNames | string): string => {
  const n = nameNaming(env);
  return fit(64, n.convention === "role" ? `environment-${p(prefix)}-${nameRoleSegment(n)}` : `platform-${p(prefix)}-${n.token}`);
};
/** bootstrap-{prefix}-{role}-{token} (legacy: bootstrap-{prefix}-{env}): the bootstrap's deployment in the environment's subscription (naming.bicep bootstrapDeployment). */
export const bootstrapDeployment = (prefix: string, env: AzureNames | string): string => fit(64, `bootstrap-${p(prefix)}-${nameRoleSegment(nameNaming(env))}`);
/**
 * bootstrap-{prefix}-{env}: the bootstrap's deployment before ADR-0084, a record that may still exist under the environment's
 * logical name (any name, `platform` included: it is no naming input). `instance.sh` looks for it to refuse the role
 * convention over an environment that was bootstrapped in the legacy one (ADR-0084 section 2). Never a name to write.
 */
export const legacyBootstrapDeployment = (prefix: string, env: string): string => fit(64, `bootstrap-${p(prefix)}-${e(env)}`);
/** entra-audit-{prefix}: the Entra audit alert's deployment next to its workspace (entra-audit-alert.bicep, ADR-0084 section 14, Q7). */
export const entraAuditDeployment = (prefix: string): string => fit(64, `entra-audit-${p(prefix)}`);
/** rg-{prefix}-dns: the DNS zone's resource group that `instance.sh dns` creates when it is missing (ADR-0084 section 14, Q9). */
export const dnsZoneResourceGroup = (prefix: string): string => fit(90, `rg-${p(prefix)}-dns`);
/** portal-{prefix}-{env}: the portal's deployment of portal.bicep in the portal host's subscription (ADR-0036). */
export const portalDeployment = (prefix: string, env: string): string => fit(64, `portal-${p(prefix)}-${e(env)}`);
/**
 * The portal registration's deployment in rg-{prefix}-entra (portal-registration.bicep; naming.bicep
 * hostPortalEntraDeployment, ADR-0084 section 9): entra-portal for a role-convention host, entra-portal-{env} for a legacy
 * one (a host with apps from before ADR-0084). The host is the portal's host environment's naming input.
 */
export const portalEntraDeployment = (host: AzureNames | string): string => {
  const n = nameNaming(host);
  return fit(64, n.convention === "role" ? "entra-portal" : `entra-portal-${n.token}`);
};
/** demo-{prefix}-{env}: the hosted portal demo's deployment of demo.bicep in its environment's subscription (ADR-0079). */
export const demoDeployment = (prefix: string, env: string): string => fit(64, `demo-${p(prefix)}-${e(env)}`);
/**
 * The hosted portal demo registration's deployment in rg-{prefix}-entra (demo-registration.bicep, ADR-0079; naming.bicep
 * hostDemoEntraDeployment, ADR-0084 section 9): entra-portal--demo for a role-convention host, entra-portal-{env}--demo
 * for a legacy one, env being demo.environment's name (the logical name). The host is required: which of the two forms it is
 * depends on the portal's host, and a default would silently pick the legacy one.
 */
export const demoEntraDeployment = (env: string, host: AzureNames | string): string => {
  const n = nameNaming(host);
  return fit(64, n.convention === "role" ? "entra-portal--demo" : `entra-portal-${e(env)}--demo`);
};
/** rg-{prefix}-demo-{env}: the hosted portal demo's resource group (ADR-0079). */
export const demoResourceGroup = (prefix: string, env: string): string => fit(90, `rg-${p(prefix)}-demo-${e(env)}`);
/** ca-{prefix}-demo-{env}: the hosted portal demo's Container App (ADR-0079). */
export const demoContainerApp = (prefix: string, env: string): string => fit(31, `ca-${p(prefix)}-demo-${e(env)}`);
/** easyauth-portal: the hosted portal demo's Easy Auth secret in its environment's public environment vault (the reserved slug's, ADR-0079). */
export const demoEasyAuthSecret = (): string => "easyauth-portal";
/** easyauth-{slug}: the Easy Auth secret in the environment vault. */
export const easyAuthSecret = (slug: string): string => fit(127, `easyauth-${s(slug)}`);
/**
 * cae-{prefix}-{ext|hyb}-{env}: the Container Apps environment of a network mode (cell 01, ADR-0053). The plan
 * matches a live app's environmentId against it to tell the mode the app runs in now (ADR-0060).
 */
export const managedEnvironment = (prefix: string, mode: string, env: string): string => fit(32, `cae-${p(prefix)}-${modeAbbreviation(mode)}-${e(env)}`);
/** caj-{prefix}-{step}-{ext|hyb}: a platform job of a CAE (kvset, dbinit; cell 01, ADR-0053). */
export const platformJob = (prefix: string, step: string, mode: string): string => fit(31, `caj-${p(prefix)}-${j(step)}-${modeAbbreviation(mode)}`);
/**
 * cae-{prefix}-{ext|hyb}-{env}[-c{cell}]: the CAE of a network mode in a capacity cell (ADR-0053; cell 01 =
 * managedEnvironment). The plan matches a live app's environmentId against every cell's to tell the mode
 * and the cell the app runs in now (ADR-0060). The port of naming.bicep cellManagedEnvironment is capacity.ts's.
 */
export const cellManagedEnvironment = (prefix: string, mode: string, env: string, cell: string): string => cellManagedEnvironmentName(prefix, mode, env, cell);
/** caj-{prefix}-{step}-{ext|hyb}[-c{cell}]: a platform job of a capacity cell's CAE (ADR-0053; cell 01 = platformJob). */
export const cellPlatformJob = (prefix: string, step: string, mode: string, cell: string): string => cellPlatformJobName(prefix, step, mode, cell);
/**
 * The Entra application's uniqueName (ADR-0061): {prefix}-{slug}-{env} for incarnation 0, with
 * --i{incarnation} above it. Entra keeps a uniqueName immutable and holds it for 30 days after a delete,
 * so a new app with a deleted app's slug (a higher app.yaml incarnation) gets its own. The stage entra
 * resolves the registration it deletes (entra-delete) or reconciles (entra-reconcile) by it.
 */
export const entraApplicationUniqueName = (prefix: string, slug: string, env: string, incarnation: number): string => {
  if (!Number.isSafeInteger(incarnation) || incarnation < 0) throw new CheckFailed([`naming: incarnation must be >= 0, got ${String(incarnation).slice(0, 20)}.`]);
  return incarnation === 0 ? `${p(prefix)}-${s(slug)}-${e(env)}` : `${p(prefix)}-${s(slug)}-${e(env)}--i${incarnation}`;
};

function kind(environmentKind: string): string {
  if (environmentKind !== "prod" && environmentKind !== "nonprod") throw new CheckFailed([`naming: environment kind must be prod or nonprod, got "${environmentKind.slice(0, 20)}".`]);
  return environmentKind;
}

/** naming.bicep roleToken: an app role value in lower case, dots as underscores. */
function roleToken(role: string): string {
  if (!/^[A-Za-z][A-Za-z0-9.]{0,19}$/.test(role)) throw new CheckFailed([`naming: invalid app role value "${role.slice(0, 30)}" (1-20 characters, ^[A-Za-z][A-Za-z0-9.]{0,19}$).`]);
  return role.toLowerCase().replaceAll(".", "_");
}

/**
 * An app group's uniqueName and mail nickname (ADR-0077): {prefix}-{slug}-{kind}-{role} with --i{incarnation} above 0.
 * Entra keeps a uniqueName immutable, so it never holds the title: the display name does.
 */
export const appGroupUniqueName = (prefix: string, slug: string, environmentKind: string, role: string, incarnation: number): string => {
  if (!Number.isSafeInteger(incarnation) || incarnation < 0) throw new CheckFailed([`naming: incarnation must be >= 0, got ${String(incarnation).slice(0, 20)}.`]);
  const base = `${p(prefix)}-${s(slug)}-${kind(environmentKind)}-${roleToken(role)}`;
  return fit(64, incarnation === 0 ? base : `${base}--i${incarnation}`);
};

/** An app group's display name (ADR-0077): {groupNamePrefix} - {app title} - Prod|Non-prod - {role display name}. */
export const appGroupDisplayName = (namePrefix: string, appTitle: string, environmentKind: string, roleDisplayName: string): string =>
  fit(256, `${namePrefix} - ${appTitle} - ${kind(environmentKind) === "prod" ? "Prod" : "Non-prod"} - ${roleDisplayName}`);

/** Shape of entraApplicationUniqueName: what entra-delete and entra-reconcile accept as --unique-name. */
export const ENTRA_UNIQUE_NAME_RE = /^[a-z][a-z0-9]{1,7}-[a-z](-?[a-z0-9])+-[a-z][a-z0-9]{1,7}(--i[1-9][0-9]{0,8})?$/;
