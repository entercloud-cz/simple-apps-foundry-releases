import { CheckFailed } from "../pipeline/common.js";
import { nameEnv as e, nameFit as fit, namePrefix as p, nameSlug as s, PLATFORM_ENVIRONMENT } from "../naming-guards.js";

/**
 * The GitHub names of an instance (ADR-0081 section 3, US16.06), ported from infra/modules/naming/naming.bicep
 * with its guards. Every name of the organisation (repositories, teams, rulesets, the GitHub Apps) starts with the
 * instance prefix, because an organisation can hold other work; names inside one of the instance's repositories
 * (its environments, the caller file) don't need it. test/naming-vectors.test.ts holds every function here equal
 * to infra/tests/naming-vectors.json, which check-naming.py holds to naming.bicep.
 */

export type GithubAppRole = "automation" | "portal";

/** The app slugs GitHub refuses: their repository would take a platform repository's name. */
export const GITHUB_RESERVED_SLUGS: readonly string[] = ["core", "platform-config"];

function gs(slug: string): string {
  if (GITHUB_RESERVED_SLUGS.includes(s(slug))) {
    throw new CheckFailed([`naming: the app slug "${slug}" is reserved on GitHub (core, platform-config: the platform repositories, ADR-0081).`]);
  }
  return slug;
}

function role(r: string): GithubAppRole {
  if (r !== "automation" && r !== "portal") throw new CheckFailed([`naming: unknown GitHub App role "${r.slice(0, 20)}" (automation or portal).`]);
  return r;
}

/** {prefix}-{slug}: an app's or website's repository. */
export const githubRepository = (prefix: string, slug: string): string => fit(100, `${p(prefix)}-${gs(slug)}`);
/** {prefix}-platform-config */
export const githubPlatformConfigRepository = (prefix: string): string => `${p(prefix)}-platform-config`;
/** {prefix}-core: the instance's copy of core (ADR-0067 on GitHub). */
export const githubCoreRepository = (prefix: string): string => `${p(prefix)}-core`;
/** {prefix}-platform: the platform team (approvers, CODEOWNERS of platform-config); never an app team (slug platform is reserved). */
export const githubPlatformTeam = (prefix: string): string => `${p(prefix)}-platform`;
/** {prefix}-{slug}: an app's team, with write access to its repository. */
export const githubAppTeam = (prefix: string, slug: string): string => `${p(prefix)}-${gs(slug)}`;
/** {env}: an app's or website's environment, in its own repository. */
export const githubAppEnvironment = (env: string): string => e(env);
/**
 * The platform workflow's names in platform-config take the environment's logical name (ADR-0084 section 5), and the
 * platform environment's drop the doubled word (section 7): `platform`, `platform-plan`, `github-platform`,
 * `github-platform-plan`; it hosts no app, so it has no Entra environment.
 *
 * platform-{env}: the review of an environment's platform workflow, in platform-config.
 */
export const githubPlatformEnvironment = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "platform" : `platform-${e(env)}`);
/** platform-{env}-plan: the platform workflow's plan job, in platform-config (no reviewers, the default branch only). */
export const githubPlatformPlanEnvironment = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "platform-plan" : `platform-${e(env)}-plan`);
/** platform-entra-{env}: the review of Entra changes with approvals.entraChanges separate, in platform-config. */
export const githubEntraEnvironment = (env: string): string => {
  if (env === PLATFORM_ENVIRONMENT) throw new CheckFailed(["naming: the platform environment hosts no app, so it has no Entra environment (ADR-0084 section 7)."]);
  return `platform-entra-${e(env)}`;
};
/**
 * github-platform-{env}: the federated credential of an environment's provisioning identity for core's platform
 * workflow, job deploy in platform-{env} (ADR-0081 section 6). saf-platform.yml takes it from the CLI (ADR-0084).
 */
export const githubPlatformCredential = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "github-platform" : `github-platform-${e(env)}`);
/** github-platform-{env}-plan: the same identity's credential for the plan job in platform-{env}-plan. */
export const githubPlatformPlanCredential = (env: string): string => (env === PLATFORM_ENVIRONMENT ? "github-platform-plan" : `github-platform-${e(env)}-plan`);
/** {prefix}-workflows: the organisation ruleset on .github/workflows/** of the instance's repositories. */
export const githubWorkflowsRuleset = (prefix: string): string => `${p(prefix)}-workflows`;
/** {prefix}-platform-config: the ruleset of platform-config's default branch (a pull request, the check, no deletion). */
export const githubPlatformConfigRuleset = (prefix: string): string => `${p(prefix)}-platform-config`;
/** {prefix}-platform-config-review: its second ruleset, the platform team's review (the one the platform team may bypass with allowSelfApproval). */
export const githubPlatformConfigReviewRuleset = (prefix: string): string => `${p(prefix)}-platform-config-review`;
/** {prefix}-core-tags: the ruleset protecting core's release tags. */
export const githubCoreTagsRuleset = (prefix: string): string => `${p(prefix)}-core-tags`;
/** {prefix}-core-tag-creation: the second ruleset of core: only organisation owners create a tag (the creation rule; {prefix}-core-tags keeps no bypass). */
export const githubCoreTagCreationRuleset = (prefix: string): string => `${p(prefix)}-core-tag-creation`;
/** The platform-owned caller file of every app and website repository (ADR-0081 section 5). */
export const githubCallerFile = (): string => ".github/workflows/saf-delivery.yml";
/** The custom repository property marking the instance's repositories; its value is the prefix. */
export const githubInstanceProperty = (): string => "saf-instance";
/** The longest name GitHub allows for an App. */
export const GITHUB_APP_NAME_MAX = 34;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
function login(org: string): string {
  if (!GITHUB_LOGIN.test(org)) {
    throw new CheckFailed([`naming: invalid GitHub organisation "${org.slice(0, 40)}" (1-39 letters, digits and hyphens, no hyphen at either end).`]);
  }
  return org.toLowerCase();
}
/**
 * {prefix}-{org}-{role}: a GitHub App of the instance, starting with the prefix as every name of the instance in its
 * organisation. App names are unique across GitHub: an organisation's login is too, and a prefix within its
 * organisation (most instances may take the same one, so it isn't enough alone). A long login is cut to fit GitHub's
 * 34 characters, without a hyphen at its new end.
 */
export const githubApp = (org: string, prefix: string, r: string): string => {
  const head = `${p(prefix)}-`;
  const suffix = `-${role(r)}`;
  return `${head}${login(org).slice(0, GITHUB_APP_NAME_MAX - head.length - suffix.length).replace(/-$/, "")}${suffix}`;
};
/** github-app-{role}: the Key Vault key holding that App's private key (non-exportable, sign only). */
export const githubAppKey = (r: string): string => `github-app-${role(r)}`;
