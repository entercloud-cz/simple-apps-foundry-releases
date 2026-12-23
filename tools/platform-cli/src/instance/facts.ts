import { githubCoreRepository, githubPlatformConfigRepository } from "../github/names.js";
import { azureNamesOf, hostsApps } from "../hosts-apps.js";
import { CheckFailed } from "../pipeline/common.js";
import { ZONE_ID_RE } from "../provisioning/frontdoor-plan.js";
import { provisioningHostEnvironment } from "../provisioning/generate.js";
import { entraChangesMode, instanceDefault, platformConfigDefaultBranch } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { demoEnabled, demoEnvironment } from "../environment/demo.js";
import {
  bootstrapDeployment,
  demoContainerApp,
  demoDeployment,
  demoEasyAuthSecret,
  demoEntraDeployment,
  demoResourceGroup,
  dnsZoneResourceGroup,
  entraAuditDeployment,
  entraEnvironmentResourceGroup,
  entraResourceGroup,
  identitiesLock,
  identitiesResourceGroup,
  isRefusedNameWord,
  legacyBootstrapDeployment,
  platformDeployment,
  platformResourceGroup,
  portalDeployment,
  portalEntraDeployment,
} from "../naming.js";

/**
 * `platform instance facts` (ADR-0066): what infra/platform/instance/instance.sh needs from instance.yaml
 * before it reads any state, as `key=value` lines (no quoting: every value is schema-validated and
 * one line): the subscriptions and regions, the organisation (Azure DevOps) or GitHub host and organisation, the
 * platform project and its repository core (on GitHub {prefix}-core),
 * platform-config's name and default branch (instance.sh upgrade), coreVersion and coreReleases.repository
 * (ADR-0067), approvals.entraChanges, the DNS zones, and the names of the deployments, groups and lock it reads or
 * touches. The names come from the ports
 * of naming.bicep (src/naming.ts, checked against the naming vectors),
 * except the deployment names of the human-run templates, which name no resource and are the ones
 * infra/README.md documents (bootstrap-{prefix}-{env}, roles-{prefix}, entra-permissions,
 * entra-audit-alert). Pure: no Azure calls.
 *
 *   prefixRefused = true|false: naming.prefix is one of the refused words (ADR-0084 section 4). Validation only warns (a running
 *   instance keeps its prefix); instance.sh refuses it before the first bootstrap, status says so in B01.
 *
 *   An environment's own names follow its naming input (ADR-0084 sections 2 and 3: azureNamesOf), the names the platform
 *   shares across environments its logical name (section 5):
 *   env.<e>.namingConvention, namingRole, namingToken = legacy|role, platform|apps and the token the names carry (a legacy
 *   environment's is its name); env.<e>.hostsApps = true|false (false: the platform environment, no network mode);
 *   env.<e>.bootstrapDeployment, platformDeployment, identitiesResourceGroup, resourceGroup follow that input;
 *   env.<e>.legacyBootstrapDeployment = the bootstrap's deployment before ADR-0084 (bootstrap-{prefix}-{env}): instance.sh
 *   refuses a role-convention environment whose legacy record exists; env.<e>.entraEnvironmentResourceGroup =
 *   rg-{prefix}-entra-{env}, empty for the platform environment (no app, no records group, section 8);
 *   platformEnvironment = the environment without a network mode ('' when there is none), appEnvironments = the others;
 *   entraAuditDeployment = entra-audit-{prefix} (section 14, Q7), the record instance.sh audit-alert writes from now on,
 *   and auditAlertDeployment = entra-audit-alert, the record from before it, which it removes (the alerts stay).
 *
 *   managedEnvironments.<subscription>.<region> = the Container Apps environments the instance's
 *   environments (one per network mode and capacity cell), the portal and the hosted demo put there, for the quota.
 *
 *   demoEnabled, demoEnvironment, demoRegistrationDeployment, demoDeployment, demoResourceGroup, demoContainerApp,
 *   demoSecretName = the hosted portal demo (ADR-0079) in demo.environment (else the host): instance.sh
 *   demo-registration and demo-secret (with env.<demoEnvironment>.*), sync.
 *
 *   databases.<subscription>.<region> = the database engines (postgres, azureSql) that must be allowed there:
 *   Azure SQL for the portal's database in the host environment (ADR-0070), and each engine data enables for apps in every
 *   environment. A subscription can be restricted from an engine in a region (seen on an Azure Sponsorship).
 *
 *   dnsZone.<zone>.id, .subscriptionId, .resourceGroup, .allowedEnvironments = each Azure DNS zone of
 *   dns.zones (azureDnsZones lists them), for `instance.sh dns`; subscriptionId and resourceGroup are
 *   empty when azureDnsZoneId is not the resource ID of a DNS zone with the zone's name. dnsZoneDefaultResourceGroup =
 *   rg-{prefix}-dns, the group the platform proposes for a zone it has to create (ADR-0084, section 14, Q9).
 */

/**
 * The bootstrap's deployment in an environment subscription (infra/README.md, platform identities bootstrap): the name
 * of naming.ts, which takes the environment's naming input (azureNamesOf(env)); a plain name is a legacy
 * environment's, bootstrap-{prefix}-{env}.
 */
export { bootstrapDeployment };
/** The custom roles' deployment in the portal host's subscription (roles.bicep). */
export const rolesDeployment = (prefix: string): string => `roles-${prefix}`;
/** The Graph permissions' deployment in rg-{prefix}-entra (entra-permissions.bicep). */
export const ENTRA_PERMISSIONS_DEPLOYMENT = "entra-permissions";
/** The Entra audit alert's deployment next to its workspace (entra-audit-alert.bicep). */
export const ENTRA_AUDIT_ALERT_DEPLOYMENT = "entra-audit-alert";

/**
 * The git URL of the instance's copy of core (ADR-0006: every pipeline reads core there; ADR-0067: instance.sh core
 * pushes the release's tag there): the platform project's repository `core` on Azure DevOps, the organisation's
 * {prefix}-core on GitHub (ADR-0081 section 3).
 */
export function coreRepositoryUrl(inst: Instance): string {
  const gh = inst.scm.provider === "github" ? inst.scm.github : undefined;
  if (gh) return `https://${gh.host ?? "github.com"}/${encodeURIComponent(gh.organization)}/${githubCoreRepository(inst.naming.prefix)}.git`;
  const ado = inst.scm.provider === "azureDevOps" ? inst.scm.azureDevOps : undefined;
  if (!ado?.organizationUrl) return "";
  return `${ado.organizationUrl.replace(/\/+$/, "")}/${encodeURIComponent(ado.platformProject)}/_git/core`;
}

/** The name of the instance's platform-config: in the platform project on Azure DevOps, {prefix}-platform-config on GitHub. */
function platformConfigRepo(inst: Instance): string {
  if (inst.scm.provider === "github") return githubPlatformConfigRepository(inst.naming.prefix);
  return inst.scm.azureDevOps ? (inst.scm.azureDevOps.platformConfigRepo ?? "platform-config") : "";
}

export function instanceFacts(inst: Instance): [string, string][] {
  const prefix = inst.naming.prefix;
  const host = provisioningHostEnvironment(inst);
  const hostEnv = inst.environments.find((e) => e.name === host)!;
  // What each name follows (ADR-0084 section 5): an environment's own names its naming input, the portal's and the
  // demo's records their environment's token, the registrations the host's convention.
  const hostNaming = azureNamesOf(hostEnv);
  const demoName = demoEnvironment(inst);
  const demoNaming = azureNamesOf(inst.environments.find((e) => e.name === demoName) ?? hostEnv);
  const region = (e: { region?: string }): string => e.region ?? inst.defaultRegion;
  const subscriptions: string[] = [];
  for (const e of inst.environments) if (!subscriptions.includes(e.subscriptionId.toLowerCase())) subscriptions.push(e.subscriptionId.toLowerCase());
  const caes = new Map<string, number>();
  const count = (sub: string, loc: string, n: number): void => {
    const k = `${sub.toLowerCase()}.${loc}`;
    caes.set(k, (caes.get(k) ?? 0) + n);
  };
  for (const e of inst.environments) {
    for (const mode of [e.networkModes.externalOnly, e.networkModes.externalHybrid]) if (mode) count(e.subscriptionId, region(e), mode.cells?.length ?? 1);
  }
  count(hostEnv.subscriptionId, region(hostEnv), 1);
  // The hosted demo's own CAE, in its environment (ADR-0079).
  const demoEnv = inst.environments.find((e) => e.name === demoEnvironment(inst));
  if (demoEnabled(inst) && demoEnv) count(demoEnv.subscriptionId, region(demoEnv), 1);
  // The database engines each subscription and region must allow: Azure SQL for the portal's own database in the
  // host, and the engines data offers to apps in every environment (preflight reads their capabilities).
  const dbs = new Map<string, Set<string>>();
  const need = (sub: string, loc: string, engine: string): void => {
    const k = `${sub.toLowerCase()}.${loc}`;
    (dbs.get(k) ?? dbs.set(k, new Set()).get(k)!).add(engine);
  };
  const postgresOn = inst.data?.postgres?.enabled ?? instanceDefault<boolean>("$defs/dataDefaults/properties/postgres/properties/enabled");
  const sqlOn = inst.data?.azureSql?.enabled ?? instanceDefault<boolean>("$defs/dataDefaults/properties/azureSql/properties/enabled");
  need(hostEnv.subscriptionId, region(hostEnv), "azureSql");
  // App databases only where apps run (ADR-0082: the portal's host without modes has the portal's database alone).
  for (const e of inst.environments.filter(hostsApps)) {
    if (postgresOn) need(e.subscriptionId, region(e), "postgres");
    if (sqlOn) need(e.subscriptionId, region(e), "azureSql");
  }
  const azureZones = (inst.dns?.zones ?? []).filter((z) => z.provider === "azureDns");
  const facts: [string, string][] = [
    ["prefix", prefix],
    // ADR-0084 section 4: a refused word as the prefix is only a warning for a running instance, and refused before its first bootstrap
    // (instance.sh bootstrap pass 1 reads this; platform instance status says it in B01).
    ["prefixRefused", isRefusedNameWord(prefix) ? "true" : "false"],
    ["tenantId", (inst.tenantId ?? "").toLowerCase()],
    ["hostEnvironment", host],
    ["environments", inst.environments.map((e) => e.name).join(" ")],
    ["platformEnvironment", inst.environments.filter((e) => !hostsApps(e)).map((e) => e.name).join(" ")],
    ["appEnvironments", inst.environments.filter(hostsApps).map((e) => e.name).join(" ")],
    ["subscriptions", subscriptions.join(" ")],
    ["scmProvider", inst.scm.provider],
    ["organizationUrl", inst.scm.azureDevOps?.organizationUrl ?? ""],
    ["platformProject", inst.scm.azureDevOps?.platformProject ?? ""],
    // GitHub (ADR-0081): the host of its web and git addresses, and the organisation.
    ["githubHost", inst.scm.provider === "github" ? (inst.scm.github?.host ?? "github.com") : ""],
    ["githubOrganization", inst.scm.provider === "github" ? (inst.scm.github?.organization ?? "") : ""],
    // The app and website repositories' visibility: the organisation ruleset {prefix}-checks exists only for private ones
    // (ADR-0083 section 4, src/github/bootstrap.ts checksRulesetRow), which instance.sh's texts about it follow.
    ["githubRepositoryVisibility", inst.scm.provider === "github" ? (inst.scm.github?.repositoryVisibility ?? instanceDefault<string>("$defs/scm/properties/github/properties/repositoryVisibility")) : ""],
    // instance.sh upgrade: the clone it runs in and the pull request's target (on GitHub {prefix}-platform-config in the
    // organisation, ADR-0081 section 3).
    ["platformConfigRepo", platformConfigRepo(inst)],
    ["platformConfigDefaultBranch", inst.scm.azureDevOps || inst.scm.provider === "github" ? platformConfigDefaultBranch(inst) : ""],
    ["coreRepositoryUrl", coreRepositoryUrl(inst)],
    ["coreVersion", inst.coreVersion],
    ["coreReleasesRepository", inst.coreReleases?.repository ?? ""],
    ["entraChanges", entraChangesMode(inst)],
    ["dnsZones", (inst.dns?.zones ?? []).map((z) => z.name).join(" ")],
    ["azureDnsZones", azureZones.map((z) => z.name).join(" ")],
    ["identitiesLock", identitiesLock(prefix)],
    ["entraResourceGroup", entraResourceGroup(prefix)],
    // The group instance.sh dns proposes for a zone it has to create (ADR-0084, section 14 Q9): rg-{prefix}-dns.
    ["dnsZoneDefaultResourceGroup", dnsZoneResourceGroup(prefix)],
    ["rolesDeployment", rolesDeployment(prefix)],
    ["entraPermissionsDeployment", ENTRA_PERMISSIONS_DEPLOYMENT],
    // The record from before ADR-0084 (entra-audit-alert), which the audit alert's command removes; its new name is next.
    ["auditAlertDeployment", ENTRA_AUDIT_ALERT_DEPLOYMENT],
    ["entraAuditDeployment", entraAuditDeployment(prefix)],
    ["portalDeployment", portalDeployment(prefix, hostNaming.token)],
    ["registrationDeployment", portalEntraDeployment(hostNaming)],
    ["platformDeployment", platformDeployment(prefix, hostNaming)],
    // The hosted portal demo (ADR-0079): its names follow its environment's token (ADR-0084), its registration the host's convention.
    ["demoEnabled", demoEnabled(inst) ? "true" : "false"],
    ["demoEnvironment", demoName],
    ["demoRegistrationDeployment", demoEntraDeployment(demoName, hostNaming)],
    ["demoDeployment", demoDeployment(prefix, demoNaming.token)],
    ["demoResourceGroup", demoResourceGroup(prefix, demoNaming.token)],
    ["demoContainerApp", demoContainerApp(prefix, demoNaming.token)],
    ["demoSecretName", demoEasyAuthSecret()],
    // instance.sh status (ADR-0072): /readyz at portal.apiBaseUrl, else at the portal deployment's portalFqdn.
    ["portalApiBaseUrl", inst.portal?.apiBaseUrl ?? ""],
  ];
  for (const e of inst.environments) {
    const naming = azureNamesOf(e);
    facts.push(
      [`env.${e.name}.subscriptionId`, e.subscriptionId.toLowerCase()],
      [`env.${e.name}.location`, region(e)],
      [`env.${e.name}.kind`, e.kind],
      [`env.${e.name}.namingConvention`, naming.convention],
      [`env.${e.name}.namingRole`, naming.role],
      [`env.${e.name}.namingToken`, naming.token],
      [`env.${e.name}.hostsApps`, hostsApps(e) ? "true" : "false"],
      [`env.${e.name}.bootstrapDeployment`, bootstrapDeployment(prefix, naming)],
      [`env.${e.name}.legacyBootstrapDeployment`, legacyBootstrapDeployment(prefix, e.name)],
      [`env.${e.name}.platformDeployment`, platformDeployment(prefix, naming)],
      [`env.${e.name}.identitiesResourceGroup`, identitiesResourceGroup(prefix, naming)],
      [`env.${e.name}.resourceGroup`, platformResourceGroup(prefix, naming)],
      [`env.${e.name}.entraEnvironmentResourceGroup`, hostsApps(e) ? entraEnvironmentResourceGroup(prefix, e.name) : ""],
    );
  }
  for (const [k, n] of caes) facts.push([`managedEnvironments.${k}`, String(n)]);
  for (const [k, engines] of dbs) facts.push([`databases.${k}`, ["postgres", "azureSql"].filter((x) => engines.has(x)).join(" ")]);
  for (const z of azureZones) {
    const id = z.azureDnsZoneId ?? "";
    const m = ZONE_ID_RE.exec(id);
    const parsed = m && m[3]!.toLowerCase() === z.name.toLowerCase() ? m : undefined;
    facts.push(
      [`dnsZone.${z.name}.id`, id],
      [`dnsZone.${z.name}.subscriptionId`, parsed ? parsed[1]!.toLowerCase() : ""],
      [`dnsZone.${z.name}.resourceGroup`, parsed ? parsed[2]! : ""],
      [`dnsZone.${z.name}.allowedEnvironments`, z.allowedEnvironments.join(" ")],
    );
  }
  for (const [k, v] of facts) {
    if (/[\r\n]/.test(v)) throw new CheckFailed([`instance.yaml: the value of ${k} spans lines.`]);
  }
  return facts;
}

export function formatFacts(facts: [string, string][]): string {
  return facts.map(([k, v]) => `${k}=${v}\n`).join("");
}
