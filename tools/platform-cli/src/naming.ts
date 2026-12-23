import { cellManagedEnvironmentName, cellPlatformJobName } from "./capacity.js";
import { PLATFORM_ENVIRONMENT } from "./hosts-apps.js";
import type { AzureNames } from "./hosts-apps.js";
import { NamingError } from "./naming-error.js";

export { NamingError, PLATFORM_ENVIRONMENT };
export type { AzureNames };

/**
 * The names of infra/modules/naming/naming.bicep in TypeScript (ADR-0020), with its input guards and length limits: the
 * one port, used by the CLI and by the portal (package.json exports it as "./naming"; portal/shared/src/naming.ts
 * re-exports it under the portal's names). test/naming-vectors.test.ts computes every function here for the inputs of
 * infra/tests/naming-vectors.json and compares it with the vector, and infra/tests/check-naming.py compares
 * naming.bicep's output with the same file, so the two can't drift. A function added here needs a vector key in that
 * test's table (or a place in its list of the names naming.bicep doesn't have).
 *
 * Browser-safe on purpose: the portal's SPA bundles it. It imports only capacity.ts, hosts-apps.ts and naming-error.ts
 * (and through them cidr.ts and check-failed.ts), and a test holds it, and what it imports, free of Node.
 *
 * Invalid input throws NamingError (naming-error.ts, a CheckFailed, so the CLI reports it as a failed check) with a
 * `naming:` message, as naming.bicep's fail() stops a deployment; so do the cell names, which capacity.ts computes.
 * The ports don't implement uniqueString: a hashed name isn't here.
 *
 * Which value a name follows (ADR-0084 section 5): an app's names and the portal's, the demo's and the network modes'
 * take the environment's effective token as `env` (a legacy environment's name is its token); the environment's own
 * names (its resource groups, workspace, Front Door, provisioning identity and deployment records) take its naming
 * input, `AzureNames` (azureNamesOf(env)), where a plain string is a legacy environment's name (never `platform`, which
 * is never legacy: it throws); the names in scopes the environments share (the Entra records, the Azure DevOps
 * objects, the platform pipelines) take the logical name.
 */

// ------------------------------------------------------------------------------------------
// Input guards (naming.bicep p, e, s, j, fit, environmentNaming)
// ------------------------------------------------------------------------------------------

const SHORT_TOKEN_RE = /^[a-z][a-z0-9]*$/;

/**
 * The words an environment name, an environment's `azureNames.token` and `naming.prefix` must not be (ADR-0084 section 4):
 * the segments of eight characters or fewer next to the prefix, the environment or the token in naming.bicep's name
 * patterns. Never `saf`, `prod` or `nonprod`; the environment named `platform` is the one exception. infra/tests/check-naming.py
 * derives the list and keeps this copy and the schema's `$defs.refusedWords` equal
 * (`python3 infra/tests/check-naming.py --print-refused`). The naming functions don't refuse them (naming.bicep's `e()`
 * and `p()` don't either: every existing environment keeps its names); validation does.
 */
export const REFUSED_NAME_WORDS: readonly string[] = [
  "ado", "afd", "ag", "alert", "app", "apps", "audit", "auth", "bvault", "c01",
  "c02", "c03", "c04", "c05", "c06", "c07", "c08", "c09", "c10", "c11",
  "c12", "c13", "c14", "c15", "c16", "c17", "c18", "c19", "c20", "c21",
  "c22", "c23", "c24", "c25", "c26", "c27", "c28", "c29", "c30", "c31",
  "c32", "c33", "c34", "c35", "c36", "c37", "c38", "c39", "c40", "c41",
  "c42", "c43", "c44", "c45", "c46", "c47", "c48", "c49", "c50", "c51",
  "c52", "c53", "c54", "c55", "c56", "c57", "c58", "c59", "c60", "c61",
  "c62", "c63", "c64", "c65", "c66", "c67", "c68", "c69", "c70", "c71",
  "c72", "c73", "c74", "c75", "c76", "c77", "c78", "c79", "c80", "c81",
  "c82", "c83", "c84", "c85", "c86", "c87", "c88", "c89", "c90", "c91",
  "c92", "c93", "c94", "c95", "c96", "c97", "c98", "c99", "ca", "cae",
  "caj", "checks", "cli", "core", "cr", "dbinit", "demo", "deploy", "diag", "dns",
  "draft", "entra", "ext", "fde", "gha", "github", "http5xx", "hyb", "id", "int",
  "kv", "kvset", "latency", "lock", "log", "ng", "nsg", "peer", "pep", "pgsql",
  "pip", "plan", "platform", "portal", "preview", "recov", "replicas", "restarts", "rg", "run",
  "secp", "snet", "sql", "to", "vnet", "waf",
];

/** Whether a word is refused as an environment name, a token or a prefix. */
export const isRefusedNameWord = (word: string): boolean => REFUSED_NAME_WORDS.includes(word);

export function shortToken(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && SHORT_TOKEN_RE.test(value);
}

/** naming.bicep isSlug: 3-20 characters, a-z0-9 and single inner hyphens, not reserved. */
export function isSlug(value: string): boolean {
  const shape = value.length >= 3 && value.length <= 20 && /^[a-z][a-z0-9-]*$/.test(value);
  const hyphens = !value.endsWith("-") && !value.includes("--");
  const reserved = ["platform", "portal"].includes(value) || value.includes("microsoft") || value.includes("windows");
  return shape && hyphens && !reserved;
}

/** naming.bicep p(): the instance prefix. */
export function namePrefix(prefix: string): string {
  if (!shortToken(prefix, 2, 8)) throw new NamingError(`naming: invalid instance prefix "${prefix.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).`);
  return prefix;
}

/** naming.bicep e(): an environment's name or effective token. */
export function nameEnv(env: string): string {
  if (!shortToken(env, 2, 8)) throw new NamingError(`naming: invalid environment name "${env.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).`);
  return env;
}

/** naming.bicep s(): an app's slug. */
export function nameSlug(slug: string): string {
  if (!isSlug(slug)) throw new NamingError(`naming: invalid app slug "${slug.slice(0, 40)}" (3-20 characters, ^[a-z](-?[a-z0-9])+$, not platform/portal, no microsoft/windows, ADR-0020).`);
  return slug;
}

/** naming.bicep j(): a platform job's key. */
export function nameJobKey(jobKey: string): string {
  if (!shortToken(jobKey, 2, 6)) throw new NamingError(`naming: invalid job key "${jobKey.slice(0, 20)}" (2-6 characters, ^[a-z][a-z0-9]{1,5}$, ADR-0020).`);
  return jobKey;
}

/** naming.bicep fit{limit}(): the name, or a NamingError when it is longer than Azure allows. */
export function nameFit(limit: number, name: string): string {
  if (name.length > limit) throw new NamingError(`naming: "${name}" is ${name.length} characters, limit ${limit}.`);
  return name;
}

/**
 * An environment's naming input (naming.bicep `environmentNaming`, ADR-0084), validated: the convention and the role are
 * known, the token has the shape of an environment name, and the platform environment is not legacy. A plain string is a
 * legacy environment's name, which is what a caller that has only a name means (every environment was legacy before
 * ADR-0084). It is never `platform`: the platform environment is never legacy, so a string `platform`, or a legacy token
 * `platform`, would silently give it the wrong names, and throws. A caller that has the environment passes
 * `azureNamesOf(env)`.
 */
export function nameNaming(input: AzureNames | string): AzureNames {
  const n: AzureNames = typeof input === "string" ? { convention: "legacy", role: "apps", token: input } : input;
  if (n.convention !== "legacy" && n.convention !== "role") throw new NamingError(`naming: unknown naming convention "${String(n.convention).slice(0, 20)}" (legacy or role, ADR-0084).`);
  if (n.role !== "platform" && n.role !== "apps") throw new NamingError(`naming: unknown environment role "${String(n.role).slice(0, 20)}" (platform or apps, ADR-0084).`);
  if (n.convention === "legacy" && (n.role === "platform" || n.token === PLATFORM_ENVIRONMENT)) {
    throw new NamingError(`naming: the platform environment is never in the legacy convention (ADR-0084 section 2): pass its naming input (azureNamesOf(env)), not the name "${PLATFORM_ENVIRONMENT}".`);
  }
  if (n.convention === "legacy") nameEnv(n.token);
  else if (!shortToken(n.token, 2, 8)) throw new NamingError(`naming: invalid environment token "${n.token.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0084).`);
  return n;
}

/** {role}-{token} of the role convention, the token alone of the legacy one: what replaces {env} in a hyphenated name (R1). */
export const nameRoleSegment = (n: AzureNames): string => (n.convention === "role" ? `${n.role}-${n.token}` : n.token);
/** {role}{token} without the hyphen, for the alphanumeric names (R1). */
export const nameRoleJoined = (n: AzureNames): string => (n.convention === "role" ? `${n.role}${n.token}` : n.token);

const p = namePrefix;
const e = nameEnv;
const s = nameSlug;
const j = nameJobKey;
const fit = nameFit;
const segment = (env: AzureNames | string): string => nameRoleSegment(nameNaming(env));

/**
 * The network modes a CAE or a platform job is provisioned for: externalOnly and externalHybrid. naming.bicep's
 * modeAbbreviation also knows internalOnly (`int`, vector caeInt), which no pipeline provisions yet; the cell names of
 * capacity.ts accept it.
 */
function modeAbbreviation(mode: string): string {
  if (mode === "externalOnly") return "ext";
  if (mode === "externalHybrid") return "hyb";
  throw new NamingError(`naming: unknown network mode "${mode.slice(0, 20)}" (externalOnly | externalHybrid).`);
}

function kind(environmentKind: string): string {
  if (environmentKind !== "prod" && environmentKind !== "nonprod") throw new NamingError(`naming: environment kind must be prod or nonprod, got "${environmentKind.slice(0, 20)}".`);
  return environmentKind;
}

/** naming.bicep roleToken: an app role value in lower case, dots as underscores (injective: a role value has no underscore). */
function roleToken(role: string): string {
  if (!/^[A-Za-z][A-Za-z0-9.]{0,19}$/.test(role)) throw new NamingError(`naming: invalid app role value "${role.slice(0, 30)}" (1-20 characters, ^[A-Za-z][A-Za-z0-9.]{0,19}$).`);
  return role.toLowerCase().replaceAll(".", "_");
}

function incarnationOf(incarnation: number): number {
  if (!Number.isSafeInteger(incarnation) || incarnation < 0) throw new NamingError(`naming: incarnation must be >= 0, got ${String(incarnation).slice(0, 20)}.`);
  return incarnation;
}

// ------------------------------------------------------------------------------------------
// An app in an environment (env = the environment's effective token)
// ------------------------------------------------------------------------------------------

/** rg-{prefix}-app-{slug}-{env} (appResourceGroup) */
export const appResourceGroup = (prefix: string, slug: string, env: string): string => fit(90, `rg-${p(prefix)}-app-${s(slug)}-${e(env)}`);
/** ca-{slug}: one per app resource group (containerApp). */
export const containerApp = (slug: string): string => fit(31, `ca-${s(slug)}`);
/** id-{prefix}-{slug}-deploy-{env}: the delivery identity (deliveryIdentity). */
export const deliveryIdentity = (prefix: string, slug: string, env: string): string => fit(128, `id-${p(prefix)}-${s(slug)}-deploy-${e(env)}`);
/** id-{prefix}-{slug}-run-{env}: the app's identity, DATABASE_USER (runtimeIdentity). */
export const runtimeIdentity = (prefix: string, slug: string, env: string): string => fit(128, `id-${p(prefix)}-${s(slug)}-run-${e(env)}`);
/** appi-{slug}-{env}, in the app resource group (applicationInsights). */
export const applicationInsights = (slug: string, env: string): string => fit(260, `appi-${s(slug)}-${e(env)}`);
/** budget-{slug}-{env}: Microsoft.Consumption/budgets on the app resource group (budget). */
export const budget = (slug: string, env: string): string => fit(63, `budget-${s(slug)}-${e(env)}`);

/** naming.bicep metricAlert's keys: restarts, http5xx, latency and replicas come with the release (release.bicep), pgcredits with the landing zone. */
export const METRIC_ALERT_KEYS = ["restarts", "http5xx", "latency", "replicas", "pgcredits"] as const;
export type MetricAlertKey = (typeof METRIC_ALERT_KEYS)[number];

/** alert-{slug}-{key}-{env}: a metric alert rule in the app resource group (metricAlert). */
export const metricAlert = (slug: string, key: MetricAlertKey, env: string): string => {
  if (!METRIC_ALERT_KEYS.includes(key)) throw new NamingError(`naming: unknown alert key "${String(key).slice(0, 20)}".`);
  return fit(260, `alert-${s(slug)}-${key}-${e(env)}`);
};
/** ag-{slug}-{env}: the app's alert recipients, in the app resource group (actionGroup). */
export const actionGroup = (slug: string, env: string): string => fit(260, `ag-${s(slug)}-${e(env)}`);
/** {slug}: the app's repository in its registry (delivery pushes there; the registry purge lists it, ADR-0059). */
export const registryRepository = (slug: string): string => s(slug);
/** saf-release/{slug}: the repository of the app's release records next to its images (ADR-0081 section 4; the purge deletes a record only with its image). */
export const registryReleaseRepository = (slug: string): string => `saf-release/${s(slug)}`;
/** lz-{slug}-{env}: the landing zone's deployment at subscription scope (provisioningDeployment). */
export const provisioningDeployment = (slug: string, env: string): string => fit(64, `lz-${s(slug)}-${e(env)}`);
/** release-{slug}: the release's deployment in the app resource group (releaseDeployment). */
export const releaseDeployment = (slug: string): string => fit(64, `release-${s(slug)}`);
/** fed-{slug}-{env}: the delivery identity's GitHub credentials' deployment in the app resource group (the unit federation, ADR-0090 section 11). */
export const federationDeployment = (slug: string, env: string): string => fit(64, `fed-${s(slug)}-${e(env)}`);
/** easyauth-{slug}: the Easy Auth secret in the environment vault (easyAuthSecret). */
export const easyAuthSecret = (slug: string): string => fit(127, `easyauth-${s(slug)}`);

// ------------------------------------------------------------------------------------------
// An app's custom domain through the environment's Front Door (ADR-0010)
// ------------------------------------------------------------------------------------------

/** og-{slug}-{env}: the app's origin group in the environment's Front Door profile (frontDoorOriginGroup). */
export const frontDoorOriginGroup = (slug: string, env: string): string => fit(90, `og-${s(slug)}-${e(env)}`);
/** route-{slug}-{env}: on the environment's endpoint (frontDoorRoute). */
export const frontDoorRoute = (slug: string, env: string): string => fit(90, `route-${s(slug)}-${e(env)}`);
/**
 * cd-{host with dots replaced by hyphens}, in lower case (frontDoorCustomDomain). Not injective: x-y.zone and x.y.zone give
 * the same name, so validation keeps such hosts of one environment apart (ADR-0052). Never renamed: a rename re-creates
 * the domain and its validation.
 */
export const frontDoorCustomDomain = (hostName: string): string => fit(260, `cd-${hostName.toLowerCase().replaceAll(".", "-")}`);
/** _dnsauth.{host}: the TXT record Front Door validates, in lower case (frontDoorValidationRecord). */
export const frontDoorValidationRecord = (hostName: string): string => fit(253, `_dnsauth.${hostName.toLowerCase()}`);
/** fd-{slug}-{env}: the custom domain's deployment in the environment's resource group (frontDoorDeployment). */
export const frontDoorDeployment = (slug: string, env: string): string => fit(64, `fd-${s(slug)}-${e(env)}`);
/** A record set's name relative to its public DNS zone: the FQDN without .{zone}, refused at the zone apex or outside it (dnsRelativeRecordName). */
export function dnsRelativeRecordName(fqdn: string, zone: string): string {
  const f = fqdn.toLowerCase();
  const z = zone.toLowerCase();
  if (!f.endsWith(`.${z}`) || f.length <= z.length + 1) throw new NamingError(`naming: "${fqdn}" is not below the DNS zone "${zone}" (records at the zone apex are not supported).`);
  return f.slice(0, f.length - z.length - 1);
}

// ------------------------------------------------------------------------------------------
// An environment's own names (its naming input, ADR-0084 R1 and R2)
// ------------------------------------------------------------------------------------------

/**
 * The environment's own resource group (naming.bicep environmentResourceGroup, ADR-0084 R2): rg-{prefix}-{role}-{token} in
 * the role convention, rg-{prefix}-platform-{env} in the legacy one.
 */
export const platformResourceGroup = (prefix: string, env: AzureNames | string): string => {
  const n = nameNaming(env);
  return fit(90, n.convention === "role" ? `rg-${p(prefix)}-${nameRoleSegment(n)}` : `rg-${p(prefix)}-platform-${n.token}`);
};
/** rg-{prefix}-identities-{role}-{token} (legacy: rg-{prefix}-identities-{env}): the environment's platform identities (environmentIdentitiesResourceGroup, ADR-0031). */
export const identitiesResourceGroup = (prefix: string, env: AzureNames | string): string => fit(90, `rg-${p(prefix)}-identities-${segment(env)}`);
/** id-{prefix}-provisioning-{role}-{token} (legacy: id-{prefix}-provisioning-{env}): the environment's provisioning identity (environmentProvisioningIdentity). */
export const provisioningIdentity = (prefix: string, env: AzureNames | string): string => fit(128, `id-${p(prefix)}-provisioning-${segment(env)}`);
/** log-{prefix}-{role}-{token} (legacy: log-{prefix}-{env}), in the environment's resource group (environmentLogAnalyticsWorkspace). */
export const logAnalyticsWorkspace = (prefix: string, env: AzureNames | string): string => fit(63, `log-${p(prefix)}-${segment(env)}`);
/** afd-{prefix}-{role}-{token} (legacy: afd-{prefix}-{env}), in the environment's resource group (environmentFrontDoorProfile). */
export const frontDoorProfile = (prefix: string, env: AzureNames | string): string => fit(260, `afd-${p(prefix)}-${segment(env)}`);
/** fde-{prefix}-{role}-{token} (legacy: fde-{prefix}-{env}); the host name Azure generates is read from the resource (environmentFrontDoorEndpoint). */
export const frontDoorEndpoint = (prefix: string, env: AzureNames | string): string => fit(46, `fde-${p(prefix)}-${segment(env)}`);
/**
 * The environment's deployment of environment.bicep at subscription scope (ADR-0043; naming.bicep environmentDeployment,
 * ADR-0084 R2): environment-{prefix}-{role}-{token} in the role convention, platform-{prefix}-{env} in the legacy one.
 */
export const platformDeployment = (prefix: string, env: AzureNames | string): string => {
  const n = nameNaming(env);
  return fit(64, n.convention === "role" ? `environment-${p(prefix)}-${nameRoleSegment(n)}` : `platform-${p(prefix)}-${n.token}`);
};
/** bootstrap-{prefix}-{role}-{token} (legacy: bootstrap-{prefix}-{env}): the bootstrap's deployment in the environment's subscription (bootstrapDeployment). */
export const bootstrapDeployment = (prefix: string, env: AzureNames | string): string => fit(64, `bootstrap-${p(prefix)}-${segment(env)}`);
/**
 * bootstrap-{prefix}-{env}: the bootstrap's deployment before ADR-0084, a record that may still exist under the environment's
 * logical name (any name, `platform` included: it is no naming input). `instance.sh` looks for it to refuse the role
 * convention over an environment that was bootstrapped in the legacy one (ADR-0084 section 2). Never a name to write, and
 * not in naming.bicep.
 */
export const legacyBootstrapDeployment = (prefix: string, env: string): string => fit(64, `bootstrap-${p(prefix)}-${e(env)}`);

// ------------------------------------------------------------------------------------------
// The network modes and capacity cells of an environment (env = its effective token)
// ------------------------------------------------------------------------------------------

/**
 * cae-{prefix}-{ext|hyb}-{env}: the Container Apps environment of a network mode (cell 01, ADR-0053). The plan
 * matches a live app's environmentId against it to tell the mode the app runs in now (ADR-0060).
 */
export const managedEnvironment = (prefix: string, mode: string, env: string): string => fit(32, `cae-${p(prefix)}-${modeAbbreviation(mode)}-${e(env)}`);
/** caj-{prefix}-{step}-{ext|hyb}: a platform job of a CAE (kvset, dbinit; cell 01, ADR-0053). */
export const platformJob = (prefix: string, step: string, mode: string): string => fit(31, `caj-${p(prefix)}-${j(step)}-${modeAbbreviation(mode)}`);
/**
 * cae-{prefix}-{mode}-{env}[-c{cell}]: the CAE of a network mode in a capacity cell (ADR-0053; cell 01 =
 * managedEnvironment). The plan matches a live app's environmentId against every cell's to tell the mode
 * and the cell the app runs in now (ADR-0060). The port of naming.bicep cellManagedEnvironment is capacity.ts's.
 */
export const cellManagedEnvironment = (prefix: string, mode: string, env: string, cell: string): string => cellManagedEnvironmentName(prefix, mode, env, cell);
/** caj-{prefix}-{step}-{mode}[-c{cell}]: a platform job of a capacity cell's CAE (ADR-0053; cell 01 = platformJob); capacity.ts's port. */
export const cellPlatformJob = (prefix: string, step: string, mode: string, cell: string): string => cellPlatformJobName(prefix, step, mode, cell);

// ------------------------------------------------------------------------------------------
// The instance's names (prefix only, or the logical name of a shared scope)
// ------------------------------------------------------------------------------------------

/** id-{prefix}-{purpose}: an instance-wide platform identity, purpose entra-provisioning, ado-automation or portal (instanceIdentity). */
export const INSTANCE_IDENTITY_PURPOSES = ["entra-provisioning", "ado-automation", "portal"] as const;
export type InstanceIdentityPurpose = (typeof INSTANCE_IDENTITY_PURPOSES)[number];
export const instanceIdentity = (prefix: string, purpose: InstanceIdentityPurpose): string => {
  if (!INSTANCE_IDENTITY_PURPOSES.includes(purpose)) throw new NamingError(`naming: unknown instance identity purpose "${String(purpose).slice(0, 30)}".`);
  return fit(128, `id-${p(prefix)}-${purpose}`);
};
/** lock-{prefix}-identities-readonly: the ReadOnly lock a bootstrap before ADR-0089 put on the identities resource group (identitiesLock). */
export const identitiesLock = (prefix: string): string => fit(90, `lock-${p(prefix)}-identities-readonly`);
/** rg-{prefix}-entra: the instance's Entra deployments (entra-permissions, entra-portal-{env}, app records from before ADR-0063). */
export const entraResourceGroup = (prefix: string): string => fit(90, `rg-${p(prefix)}-entra`);
/**
 * rg-{prefix}-entra-{env}: one environment's Entra registration records (ADR-0063), in the portal host's subscription; env
 * is the logical name. The platform environment hosts no app, so it has none (ADR-0084 section 8).
 */
export const entraEnvironmentResourceGroup = (prefix: string, env: string): string => {
  if (env === PLATFORM_ENVIRONMENT) throw new NamingError("naming: the platform environment hosts no app, so it has no Entra records group (ADR-0084 section 8).");
  return fit(90, `rg-${p(prefix)}-entra-${e(env)}`);
};
/** entra-{slug}-{env}: the registration's deployment in rg-{prefix}-entra-{env} (ADR-0063; before it in rg-{prefix}-entra); env is the logical name. */
export const entraDeployment = (slug: string, env: string): string => fit(64, `entra-${s(slug)}-${e(env)}`);
/** entra-audit-{prefix}: the Entra audit alert's deployment next to its workspace (entra-audit-alert.bicep, ADR-0084 section 14, Q7). */
export const entraAuditDeployment = (prefix: string): string => fit(64, `entra-audit-${p(prefix)}`);
/** rg-{prefix}-dns: the DNS zone's resource group that `instance.sh dns` creates when it is missing (ADR-0084 section 14, Q9). */
export const dnsZoneResourceGroup = (prefix: string): string => fit(90, `rg-${p(prefix)}-dns`);
/**
 * The Entra application's uniqueName (ADR-0061): {prefix}-{slug}-{env} for incarnation 0, with
 * --i{incarnation} above it. Entra keeps a uniqueName immutable and holds it for 30 days after a delete,
 * so a new app with a deleted app's slug (a higher app.yaml incarnation) gets its own. The stage entra
 * resolves the registration it deletes (entra-delete) or reconciles (entra-reconcile) by it.
 */
export const entraApplicationUniqueName = (prefix: string, slug: string, env: string, incarnation: number): string => {
  const i = incarnationOf(incarnation);
  return i === 0 ? `${p(prefix)}-${s(slug)}-${e(env)}` : `${p(prefix)}-${s(slug)}-${e(env)}--i${i}`;
};
/** Shape of entraApplicationUniqueName: what entra-delete and entra-reconcile accept as --unique-name. */
export const ENTRA_UNIQUE_NAME_RE = /^[a-z][a-z0-9]{1,7}-[a-z](-?[a-z0-9])+-[a-z][a-z0-9]{1,7}(--i[1-9][0-9]{0,8})?$/;
/**
 * An app group's uniqueName and mail nickname (ADR-0077): {prefix}-{slug}-{kind}-{role} with --i{incarnation} above 0
 * (ADR-0061), at most 64 characters. Entra keeps a uniqueName immutable, so it never holds the title: the display name does.
 */
export const appGroupUniqueName = (prefix: string, slug: string, environmentKind: string, role: string, incarnation: number): string => {
  const i = incarnationOf(incarnation);
  const base = `${p(prefix)}-${s(slug)}-${kind(environmentKind)}-${roleToken(role)}`;
  return fit(64, i === 0 ? base : `${base}--i${i}`);
};
/** An app group's display name (ADR-0077): {groupNamePrefix} - {app title} - Prod|Non-prod - {role display name}, at most 256 characters. */
export const appGroupDisplayName = (namePrefix: string, appTitle: string, environmentKind: string, roleDisplayName: string): string =>
  fit(256, `${namePrefix} - ${appTitle} - ${kind(environmentKind) === "prod" ? "Prod" : "Non-prod"} - ${roleDisplayName}`);

// ------------------------------------------------------------------------------------------
// The portal and the hosted portal demo (env = the host's or the demo environment's effective token)
// ------------------------------------------------------------------------------------------

/** rg-{prefix}-portal-{env}: the portal's own network, env = portal.hostEnvironment (portalResourceGroup, ADR-0025). */
export const portalResourceGroup = (prefix: string, env: string): string => fit(90, `rg-${p(prefix)}-portal-${e(env)}`);
/** pep-{targetName}-portal: the portal-side private endpoint of an app vault (portalPrivateEndpoint, ADR-0025). */
export const portalPrivateEndpoint = (targetName: string): string => fit(64, `pep-${targetName}-portal`);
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

// ------------------------------------------------------------------------------------------
// Azure DevOps (env = the logical name: a shared scope)
// ------------------------------------------------------------------------------------------

/** sc-{slug}-{env}: an app environment's service connection (adoServiceConnection). */
export const adoServiceConnection = (slug: string, env: string): string => `sc-${s(slug)}-${e(env)}`;
/** {slug}-{env}: an app's Azure DevOps environment (adoEnvironment). */
export const adoEnvironment = (slug: string, env: string): string => `${s(slug)}-${e(env)}`;
/** delivery-{slug}: an app's delivery pipeline, in DELIVERY_FOLDER (adoDeliveryPipeline). */
export const adoDeliveryPipeline = (slug: string): string => `delivery-${s(slug)}`;
/** Folder of the generated delivery pipelines. */
export const DELIVERY_FOLDER = "\\apps";
/**
 * sc-platform-provisioning-{env}: the service connection of an environment's provisioning identity, and the name of that
 * identity's federated credential; the platform environment's is sc-platform-provisioning (provisioningServiceConnection,
 * ADR-0084 section 7).
 */
export const provisioningServiceConnection = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "sc-platform-provisioning" : fit(120, `sc-platform-provisioning-${e(env)}`));
/** sc-platform-ado | sc-platform-entra: the service connection of an instance identity, and its federated credential's name (instanceServiceConnection). */
export function instanceServiceConnection(purpose: "ado" | "entra"): string {
  if (purpose !== "ado" && purpose !== "entra") throw new NamingError(`naming: unknown purpose "${String(purpose).slice(0, 20)}" of an instance service connection (ado or entra).`);
  return `sc-platform-${purpose}`;
}
/**
 * The platform pipeline of an environment in the \platform folder (ADR-0043, naming.bicep adoPlatformPipeline):
 * `platform-{env}` from pipelines/platform-{env}.yml, and the platform environment's `environment`, because
 * \platform\platform would repeat its folder's word (ADR-0084 section 7). Never an app's: the slug `platform` is reserved.
 */
export const adoPlatformPipeline = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "environment" : `platform-${e(env)}`);
/** The Azure DevOps environment that carries the Approval of an environment's platform pipeline: platform-{env}, the platform environment's `platform` (adoPlatformEnvironment). */
export const adoPlatformEnvironment = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "platform" : `platform-${e(env)}`);
/**
 * The logical name of the environment whose platform pipeline is `name` in the \platform folder, or undefined: the
 * reverse of adoPlatformPipeline (`environment` is the platform environment's, `platform-{env}` an app environment's).
 */
export function environmentOfPlatformPipeline(name: string): string | undefined {
  if (name === "environment") return PLATFORM_ENVIRONMENT;
  const m = /^platform-([a-z][a-z0-9]{1,7})$/.exec(name);
  return m && m[1] !== PLATFORM_ENVIRONMENT ? m[1] : undefined;
}

// ------------------------------------------------------------------------------------------
// GitHub (the organisation's names are src/github/names.ts's)
// ------------------------------------------------------------------------------------------

/**
 * An environment's platform workflow in a GitHub instance's platform-config, calling core's saf-platform.yml (US16.10,
 * ADR-0084 section 7): .github/workflows/platform-{env}.yml, and the platform environment's .github/workflows/platform.yml,
 * not platform-platform.yml. A shared name: the environment's logical name. The file's name is how saf-platform.yml
 * learns the environment, and `platform generate` writes it. Not in naming.bicep.
 */
export const githubPlatformYaml = (env: string): string => `.github/workflows/${env === PLATFORM_ENVIRONMENT ? "platform" : `platform-${e(env)}`}.yml`;
