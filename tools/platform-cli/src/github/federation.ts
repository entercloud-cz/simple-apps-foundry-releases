import { azureNamesOf } from "../hosts-apps.js";
import { CheckFailed, MiB, exactKeys, isObject, own, readJson } from "../pipeline/common.js";
import { instanceEnv } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { callerWorkflow } from "./caller.js";
import { appRepositoryEnvironments } from "./environments.js";
import { githubCoreRepository, githubRepository } from "./names.js";
import type { GithubDeliveryRole } from "./names.js";

/**
 * The unit `federation` of a GitHub instance (ADR-0090 section 11): the delivery identity's flexible federated
 * credentials of an app or website in one environment, deployed as fed-{slug}-{env} through
 * infra/app/provisioning/federation.bicepparam (`platform provisioning inputs --step federation`).
 *
 * One credential per GitHub environment of the app's repository whose jobs sign in as that identity
 * (appRepositoryEnvironments, the unit github's): an app's {env}, plus {env}-preview in a prod-kind environment with
 * promoteFrom; a website's {env} and {env}-draft. Each one's claimsMatchingExpression names, as the platform identities'
 * do (infra/platform/bootstrap.bicep):
 *   - sub with exactly that environment, in GitHub's immutable form (the owner and the repository by ID: repositories
 *     created after 2026-07-15, GH-1);
 *   - job_workflow_ref matching core's workflow the caller file calls (saf-delivery.yml for an app, saf-website.yml for
 *     a website, callerWorkflow) at any v* tag of {org}/{prefix}-core, so a core upgrade changes no credential;
 *   - repository_id and repository_owner_id equal, the immutable claims Entra requires.
 *
 * The repository's IDs are known only once it exists: the unit github's phase repository of the same run gives them
 * (`--output`, apps[].ids; the plan runs github with every federation that runs). Never a record's: a failed
 * deployment's record has no outputs, and GitHub's answer is the current one. They are run inputs, never part of the
 * unit's offline view, so `i` depends on the files alone (federationOfflineView).
 */

/**
 * GitHub Actions' OIDC issuer of the instance's host (ADR-0081 section 1): the platform identities' credentials
 * (`platform instance inputs`) and the delivery identities' (this unit). GHE.com has an issuer of its own, which no
 * check has seen yet (GH-14): refused rather than guessed, until a customer on GHE.com onboards. Here, not in
 * src/instance/, so provisioning code doesn't import the onboarding's inputs.
 */
export function githubOidcIssuer(host: string): string {
  if (host !== "github.com") throw new CheckFailed([`the OIDC issuer of GitHub Actions on ${host} is not known yet (sandbox check GH-14): a GHE.com instance's federated credentials wait for it.`]);
  return "https://token.actions.githubusercontent.com";
}

/** The repository's IDs, as GitHub states them. */
export interface RepositoryIds {
  repositoryId: number;
  ownerId: number;
}

/** Placeholder IDs of the offline view (never deployed): any change of the files still changes the expressions. */
const OFFLINE_IDS: RepositoryIds = { repositoryId: 1, ownerId: 1 };

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** instance.yaml scm.github; the unit exists on a GitHub instance only. */
function githubOf(inst: Instance): NonNullable<Instance["scm"]["github"]> {
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["the unit federation exists on a GitHub instance only (ADR-0090 section 11): instance.yaml scm.provider is not github."]);
  return gh;
}

/**
 * A credential's claims (ADR-0090 section 11), in the form infra/platform/bootstrap.bicep writes for the platform
 * identities. github-federation.bicep renders the same expression from its parameters and refuses any other.
 */
export function githubDeliveryExpression(org: string, ids: RepositoryIds, repository: string, environment: string, workflow: string): string {
  return (
    `claims['sub'] eq 'repo:${org}@${ids.ownerId}/${repository}@${ids.repositoryId}:environment:${environment}' and ` +
    `claims['job_workflow_ref'] matches '${workflow}@refs/tags/v*' and ` +
    `claims['repository_id'] eq '${ids.repositoryId}' and claims['repository_owner_id'] eq '${ids.ownerId}'`
  );
}

/**
 * The JSON of federation.bicepparam for the app in envName: every key always present; website null for an app,
 * { generation } for a website (its live account's lifecycle rule, ADR-0090 section 10).
 */
export function federationInputs(app: AppData, inst: Instance, envName: string, ids: RepositoryIds): Record<string, unknown> {
  const gh = githubOf(inst);
  const env = instanceEnv(inst, envName);
  if (!Object.hasOwn(app.environments, envName)) throw new CheckFailed([`app ${app.slug} does not run in environment ${envName}.`]);
  if (!isId(ids.repositoryId) || !isId(ids.ownerId)) throw new CheckFailed(["the repository's IDs must be positive integers."]);
  const prefix = inst.naming.prefix;
  const repository = githubRepository(prefix, app.slug);
  const workflow = `${gh.organization}/${githubCoreRepository(prefix)}/.github/workflows/${callerWorkflow(app)}`;
  const credentials = appRepositoryEnvironments(inst, app)
    .filter((x) => x.environment === envName)
    .map((x) => ({ role: x.role as GithubDeliveryRole, expression: githubDeliveryExpression(gh.organization, ids, repository, x.name, workflow) }));
  return {
    prefix,
    environmentName: env.name,
    environmentNaming: azureNamesOf(env),
    slug: app.slug,
    issuer: githubOidcIssuer(gh.host ?? "github.com"),
    organization: gh.organization,
    repositoryId: ids.repositoryId,
    ownerId: ids.ownerId,
    credentials,
    website: isWebsite(app) ? { generation: app.generation ?? 0 } : null,
  };
}

/** The unit's offline view (its `i`): the inputs with placeholder IDs, without the ID keys. */
export function federationOfflineView(app: AppData, inst: Instance, envName: string): Record<string, unknown> {
  const v = federationInputs(app, inst, envName, OFFLINE_IDS);
  delete v.repositoryId;
  delete v.ownerId;
  return v;
}

/**
 * The repository's IDs of `app` from the unit github's phase repository in this run: the app's entry of its `--output`
 * (apps[]: { slug, repository, exit, ids?, items }). Its slug and repository must be the app's, the repository exactly
 * as naming spells it, the name the credentials' sub carries: an entry in another casing would leave credentials that
 * never match, so it fails here instead. An entry without ids (the repository doesn't exist yet) fails.
 */
export function repositoryIdsOf(v: unknown, label: string, inst: Instance, app: AppData): RepositoryIds {
  if (!isObject(v)) throw new CheckFailed([`${label} must be the app's entry of phase repository's --output (apps[]).`]);
  const full = `${inst.scm.github?.organization ?? ""}/${githubRepository(inst.naming.prefix, app.slug)}`;
  if (own(v, "slug") !== app.slug) throw new CheckFailed([`${label} is not the entry of ${app.slug}.`]);
  if (own(v, "repository") !== full) throw new CheckFailed([`${label} names another repository than ${full} (exactly, as the credentials' sub names it).`]);
  const ids = own(v, "ids");
  if (!isObject(ids)) throw new CheckFailed([`${label} has no ids: the repository ${full} doesn't exist yet.`]);
  const problems = exactKeys(ids, ["repositoryId", "ownerId"], `${label} ids`);
  if (!isId(own(ids, "repositoryId")) || !isId(own(ids, "ownerId"))) problems.push(`${label} ids must be positive integers.`);
  if (problems.length) throw new CheckFailed(problems);
  return { repositoryId: own(ids, "repositoryId") as number, ownerId: own(ids, "ownerId") as number };
}

/** `inputs --step federation`: the IDs from this run's phase repository (--repository-ids, the app's entry of its --output). */
export function federationStepInputs(app: AppData, inst: Instance, envName: string, repositoryIds: string | undefined): Record<string, unknown> {
  githubOf(inst);
  if (repositoryIds === undefined) throw new CheckFailed(["--step federation needs --repository-ids: the app's entry of the unit github's phase repository in this run."]);
  return federationInputs(app, inst, envName, repositoryIdsOf(readJson(repositoryIds, 4 * MiB, "--repository-ids"), "--repository-ids", inst, app));
}
