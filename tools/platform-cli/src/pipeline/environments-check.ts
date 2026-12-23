import { parseGithubHost } from "../github/apps.js";
import type { GithubHost } from "../github/apps.js";
import { GithubClient, githubToken } from "../github/client.js";
import { adminBypassOff, branchPolicies, branchesShown, bypassState, environmentDiffs, platformConfigEnvironments } from "../github/environments.js";
import type { EnvironmentProtection, PlatformConfigEnvironment } from "../github/environments.js";
import { githubPlatformConfigRepository, githubPlatformTeam } from "../github/names.js";
import { loadInstanceFile } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { dirname } from "node:path";
import { CheckFailed, isObject, own } from "./common.js";
import { platformNames } from "./platform-names.js";
import { provisioningNames } from "./provisioning-names.js";
import { DELIVERY_RUN_READERS } from "./delivery-run.js";
import { loadRepositoryView } from "./repository-view.js";
import { loadWebsiteView, runnerGithubHost } from "./website-run.js";

/**
 * `platform pipeline environments-check --instance <instance.yaml> --env <logical name> | --workflow
 * provisioning|website|delivery` (ADR-0090 section 15): the job of core's platform, provisioning, website or delivery
 * workflow that names no environment and holds no Azure credential (`validate`, a website's or an app's `check`) reads
 * every GitHub environment the run may name and stops the run when one is missing or differs from what the platform
 * writes.
 *
 * With `--workflow website` (US16.13) the run is a website's, in its own repository: `--instance` is the instance.yaml
 * that `config-view` wrote from the repository's view (its folder holds the website's app.yaml), the environments are
 * the website's `{env}` and `{env}-draft` as the unit github writes them (appRepositoryEnvironments: no reviewers,
 * deployments from the default branch and from `draft`), the repository must be the website's (`{prefix}-{slug}`), and the
 * host is the runner's (GITHUB_SERVER_URL), since the view doesn't name the instance's GitHub host. With `--workflow
 * delivery` (US16.14) the same for an app: its `{env}` of every environment it is in (the platform team reviews those of
 * kind prod) and the `{env}-preview` of a prod environment that promotes (no review); a build environment takes
 * deployments from every branch, a promotion environment and its `{env}-preview` from the default branch only (ADR-0091
 * section 2).
 *
 * Why: GitHub creates an environment a job names when it doesn't exist, with no reviewers and no branch policy, and a
 * federated credential matches the environment's name only, so a job in a recreated environment would get its Azure token
 * without the review (the Azure DevOps twin, ADR-0029 item 6, ADO-20). The jobs that name an environment need this job
 * (check-workflows.py W25), so none starts after it failed.
 *
 * - **Which environments:** those `saf-platform.yml`'s run of `--env` names, its plan and deploy jobs' (`platform pipeline
 *   platform-names`, the outputs of `validate` the jobs take); with `--workflow provisioning`, those `saf-provisioning.yml`'s
 *   run names (`platform pipeline provisioning-names` githubEnvironments: the plan's read of every environment in its
 *   `provisioning-{env}`, `github`, and the Entra jobs' `platform-entra-{env}` of every environment that hosts apps,
 *   ADR-0090 section 4). Each in the run's repository (`GITHUB_REPOSITORY`), which must be the instance's platform-config.
 * - **What each must be:** the definition `platform github bootstrap --phase environments` writes, never a copy
 *   (src/github/environments.ts): its reviewers (exactly the platform team, or none) and their self-review, its deployment
 *   branch policy, its wait timer, can_admins_bypass false, and its deployment branch policies (exactly its branch:
 *   platform-config's default branch, or an app's or website's as appRepositoryEnvironments names it). The platform team
 *   is known by its slug: the job's token can't read teams. Not its
 *   variables: the bootstrap compares them (variableDiffs) with its outputs, which this job doesn't have.
 * - **Fails closed:** a field the answer doesn't hold, an answer GitHub refuses, or one that isn't JSON counts as a
 *   difference. GitHub's documented answer has no can_admins_bypass (GH-17 found it there with an owner's token), so a job
 *   token's answer without it stops the run. Verify in sandbox: GH-41 (which fields `GITHUB_TOKEN` with `actions: read`
 *   reads: the environment, its reviewers' team slug, can_admins_bypass and the branch policies).
 *
 * Reads with the job's token (env GITHUB_TOKEN, `actions: read`: GitHub lists both reads under the Actions permission),
 * two GETs per environment, never a write. The host is instance.yaml's (scm.github.host).
 */

export interface EnvironmentsCheck {
  /** The run's repository, as GITHUB_REPOSITORY names it. */
  repository: string;
  /** The environments read, in the order the run names them. */
  environments: string[];
  /** One plain line per environment that is missing, differs or couldn't be read; empty when the run may go on. */
  problems: string[];
}

const REPOSITORY_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const seg = (s: string): string => encodeURIComponent(s);
/** What an owner of the organisation runs to write the platform's environments again (instance.sh's phase environments). */
const WRITE_AGAIN = "An owner of the organisation writes it again: instance.sh github environments --apply (platform github bootstrap apply --phase environments).";
/** What writes an app's or website's environments again: the unit github, in a provisioning run (ADR-0090 section 5). */
const WRITE_AGAIN_APP = "Provisioning writes it again: run the provisioning workflow with scope all (its unit github).";

/**
 * The environments `saf-platform.yml`'s run of `env` names (its plan and deploy jobs), picked from platform-config's
 * environments as the platform writes them (platformConfigEnvironments), never defined here.
 */
export function platformRunEnvironments(inst: Instance, instancePath: string, env: string): PlatformConfigEnvironment[] {
  const names = platformNames({ instance: instancePath, env }).github;
  const all = platformConfigEnvironments(inst);
  return [names.planEnvironment, names.deployEnvironment].map((name) => {
    const e = all.find((x) => x.name === name);
    if (!e) throw new CheckFailed([`internal: the platform writes no environment ${name}.`]);
    return e;
  });
}

/**
 * The environments `saf-provisioning.yml`'s run names (provisioning-names githubEnvironments), picked from
 * platform-config's environments as the platform writes them, never defined here.
 */
export function provisioningRunEnvironments(inst: Instance, instancePath: string): PlatformConfigEnvironment[] {
  const all = platformConfigEnvironments(inst);
  return provisioningNames({ instance: instancePath }).githubEnvironments.map((name) => {
    const e = all.find((x) => x.name === name);
    if (!e) throw new CheckFailed([`internal: the platform writes no environment ${name}.`]);
    return e;
  });
}

/** The workflows whose run `--workflow` names (the platform workflow's is given by `--env`). */
export const CHECKED_WORKFLOWS = ["provisioning", "website", "delivery"] as const;

/**
 * Reads each of `environments` in `repository` and returns one problem per environment that is missing, differs from
 * what the platform writes, or couldn't be read.
 */
export async function checkEnvironments(
  client: GithubClient,
  inst: Instance,
  repository: string,
  environments: readonly EnvironmentProtection[],
  writeAgain: string = WRITE_AGAIN,
): Promise<string[]> {
  const [owner, repo] = repository.split("/") as [string, string];
  const team = { slug: githubPlatformTeam(inst.naming.prefix) };
  const problems: string[] = [];
  for (const e of environments) {
    const path = `/repos/${seg(owner)}/${seg(repo)}/environments/${seg(e.name)}`;
    let answer: unknown;
    try {
      answer = await client.find(path);
    } catch (err) {
      if (!(err instanceof CheckFailed)) throw err;
      problems.push(`the GitHub environment ${e.name} of ${repository} could not be read (${err.problems.join(" ")}): one the run can't read counts as one that differs, so no job of this run names it (ADR-0090 section 15).`);
      continue;
    }
    if (!isObject(answer)) {
      problems.push(`the GitHub environment ${e.name} of ${repository} is missing: a job that names it would make GitHub create it with no reviewers and no branch policy, and sign in there, so no job of this run names it (ADR-0090 section 15). ${writeAgain}`);
      continue;
    }
    const diffs = environmentDiffs(e, answer, team);
    if (!adminBypassOff(answer)) diffs.push(bypassState(own(answer, "can_admins_bypass")));
    try {
      const { wanted, extra } = branchPolicies(await client.find(`${path}/deployment-branch-policies`, { per_page: "100" }), e.branch);
      if (!wanted || extra.length) diffs.push(`deployment branch policies (not exactly ${branchesShown(e.branch)})`);
    } catch (err) {
      if (!(err instanceof CheckFailed)) throw err;
      diffs.push(`deployment branch policies (could not be read: ${err.problems.join(" ")})`);
    }
    if (diffs.length) {
      problems.push(`the GitHub environment ${e.name} of ${repository} differs from what the platform writes: ${diffs.join("; ")}. No job of this run names it (ADR-0090 section 15). ${writeAgain}`);
    }
  }
  return problems;
}

/**
 * The command: the run's repository (env GITHUB_REPOSITORY) must be the instance's platform-config; the job's token
 * (env GITHUB_TOKEN) reads the environments the platform workflow's run of `env` names, or the provisioning workflow's
 * run (`workflow`). `connect` makes the read-only client (tests give one on a loopback fake).
 */
export async function environmentsCheck(
  args: { instance: string; env?: string; workflow?: string },
  env: NodeJS.ProcessEnv,
  connect: (host: GithubHost, token: string) => GithubClient = (host, token) => new GithubClient(host, token, true),
): Promise<EnvironmentsCheck> {
  if ((args.env === undefined) === (args.workflow === undefined)) throw new CheckFailed(["give exactly one of --env (the platform workflow's environment) and --workflow provisioning|website|delivery."]);
  if (args.workflow !== undefined && !(CHECKED_WORKFLOWS as readonly string[]).includes(args.workflow)) {
    throw new CheckFailed([`--workflow must be one of ${CHECKED_WORKFLOWS.join(", ")}.`]);
  }
  if (args.workflow === "website") {
    // A website's repository: the view's configuration (config-view), the repository's own environments as the unit
    // github writes them, live and draft both (a run names one of them), on the runner's GitHub.
    const view = loadWebsiteView(dirname(args.instance), env);
    const client = connect(runnerGithubHost(env), githubToken(env));
    const problems = await checkEnvironments(client, view.instance, view.repository, view.environments, WRITE_AGAIN_APP);
    return { repository: view.repository, environments: view.environments.map((e) => e.name), problems };
  }
  if (args.workflow === "delivery") {
    // An app's repository (US16.14): its {env} of every environment and the {env}-preview of a prod promotion, as the
    // unit github writes them; a run names any of them (delivery-run), a redeploy one.
    const view = loadRepositoryView(dirname(args.instance), env, "app", DELIVERY_RUN_READERS);
    const client = connect(runnerGithubHost(env), githubToken(env));
    const problems = await checkEnvironments(client, view.instance, view.repository, view.environments, WRITE_AGAIN_APP);
    return { repository: view.repository, environments: view.environments.map((e) => e.name), problems };
  }
  const inst = loadInstanceFile(args.instance);
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY_RE.test(repository)) throw new CheckFailed(["GITHUB_REPOSITORY names no repository (<owner>/<name>)."]);
  const config = `${gh.organization}/${githubPlatformConfigRepository(inst.naming.prefix)}`;
  if (repository.toLowerCase() !== config.toLowerCase()) {
    throw new CheckFailed([`this run is in ${repository}, not in the instance's platform-config ${config}: the ${args.workflow ?? "platform"} workflow runs only there.`]);
  }
  const environments = args.env !== undefined ? platformRunEnvironments(inst, args.instance, args.env) : provisioningRunEnvironments(inst, args.instance);
  const client = connect(parseGithubHost(gh.host ?? "github.com"), githubToken(env));
  const problems = await checkEnvironments(client, inst, repository, environments);
  return { repository, environments: environments.map((e) => e.name), problems };
}

export function formatEnvironmentsCheck(r: EnvironmentsCheck): string {
  const names = r.environments.join(", ");
  if (!r.problems.length) return `OK  the GitHub environments this run names are as the platform writes them: ${names} (${r.repository})\n`;
  return `STOP  ${r.problems.length} of the GitHub environments this run names (${names}, ${r.repository}) missing or different: no job of this run names one\n`;
}
