import { ciProvider } from "../ci.js";
import { parseGithubHost } from "../github/apps.js";
import type { GithubHost } from "../github/apps.js";
import type { AppRepositoryEnvironment } from "../github/environments.js";
import type { Instance } from "../provisioning/model.js";
import type { AppData } from "../validate-app.js";
import { CheckFailed, parseRunId } from "./common.js";
import { checkDispatch } from "./dispatch.js";
import type { DeliveryReader } from "./reads.js";
import { loadRepositoryView } from "./repository-view.js";

/**
 * `platform pipeline website-run --config-dir <dir> [--output <file>]` (ADR-0090 sections 8 to 10, US16.13): what a run
 * of core's website workflow (saf-website.yml) on a GitHub instance does, decided once from the run alone. Azure
 * DevOps decides the same at compile time (templates/stages/website-publish.yml) and checks it in `website-publish.sh
 * validate`.
 *
 * - **The website:** the one app the view's configuration (`config-view`, `<dir>`) holds, a website, whose repository
 *   is the run's (GITHUB_REPOSITORY's name is `{prefix}-{slug}`), and its one environment (website-one-environment).
 * - **A push** to the default branch publishes it live, in the GitHub environment `{env}`; a push to `draft` publishes
 *   the draft, in `{env}-draft` (ADR-0090 section 9). Any other branch, a tag and any other event are refused.
 * - **A dispatch** (the caller's `workflow_dispatch`: the portal's) runs only on the default branch, and only for the
 *   live website: `action` deliver publishes the default branch again (targetEnvironment none or the website's,
 *   sourceRunId 0); `action` redeploy goes back to run `sourceRunId` (targetEnvironment the website's, an earlier run
 *   of this repository's), which the publish job reads from its release record only (ADR-0090 section 10). The inputs
 *   come from the caller's event, through the step's env (SAF_INPUT_ACTION, SAF_INPUT_TARGET_ENVIRONMENT,
 *   SAF_INPUT_SOURCE_RUN_ID), and are untrusted: anything else is refused, never coerced. Before anything else of a
 *   dispatch, who dispatched it: only the portal's App, in this attempt too (checkDispatch, ADR-0081 section 5).
 *
 * The GitHub environment's name is the one the unit github writes (appRepositoryEnvironments), and so are the branches
 * its deployment branch policy allows, so a job never names an environment the check doesn't read. Reads the runner's
 * own variables GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID, GITHUB_ACTOR and GITHUB_TRIGGERING_ACTOR, which a workflow
 * can't override; GitHub only.
 */

export interface WebsiteRun {
  slug: string;
  /** The website's environment (its one environment of the instance). */
  environment: string;
  target: "live" | "draft";
  action: "deliver" | "redeploy";
  /** The GitHub environment the publish job runs in: `{env}` (live) or `{env}-draft` (draft). */
  githubEnvironment: string;
  /** The artifact the publish keeps its result in, and the portal reads: release-result-{env} or release-result-draft-{env}. */
  resultArtifact: string;
  /** Going back: the run whose release record is published again; "" otherwise. */
  sourceRunId: string;
  /** refs/heads/<the website's default branch> (website-record.sh's branch check of a going back). */
  defaultBranch: string;
}

/** The view's configuration of one website (ADR-0090 section 8), checked against the run's repository. */
export interface WebsiteView {
  instance: Instance;
  app: AppData;
  /** The run's repository, owner/name. */
  repository: string;
  /** The environments its repository has, as the unit github writes them: the live one and the draft's. */
  environments: AppRepositoryEnvironment[];
}

/** A ref named in a message: only one without odd characters (anything else is "another ref"). */
const SHOWN_REF_RE = /^refs\/(heads|tags)\/[A-Za-z0-9._/-]{1,200}$/;

/**
 * Reads the configuration `config-view` wrote into `configDir` (loadRepositoryView): instance.yaml and the one app's
 * app.yaml, each valid as far as the environments of its repository and the dispatch check read them (DELIVERY_READS
 * app-environments, dispatch-origin), the app a website of the run's repository (env GITHUB_REPOSITORY), with exactly one
 * environment.
 */
export function loadWebsiteView(configDir: string, env: NodeJS.ProcessEnv): WebsiteView {
  const view = loadRepositoryView(configDir, env, "website", WEBSITE_READERS);
  const live = view.environments.filter((e) => e.role === "live");
  if (live.length !== 1 || view.environments.length !== 2) {
    throw new CheckFailed([`apps/${view.app.slug}/app.yaml lists ${live.length} environments: a website is published in exactly one (check website-one-environment).`]);
  }
  return view;
}

/** What website-run and the website's environments check read of the view. */
const WEBSITE_READERS: readonly DeliveryReader[] = ["app-environments", "dispatch-origin"];

/** The GitHub host of the run (GITHUB_SERVER_URL: https://github.com or https://<subdomain>.ghe.com; a loopback origin in tests). */
export function runnerGithubHost(env: NodeJS.ProcessEnv): GithubHost {
  const server = env.GITHUB_SERVER_URL ?? "";
  let u: URL;
  try {
    u = new URL(server);
  } catch {
    throw new CheckFailed(["GITHUB_SERVER_URL is not a URL: this runs in a GitHub Actions job."]);
  }
  if (u.protocol === "https:" && u.pathname === "/" && !u.port && !u.search && !u.username) return parseGithubHost(u.hostname);
  return parseGithubHost(server);
}

const input = (env: NodeJS.ProcessEnv, name: string): string => env[name] ?? "";

/** The command: decides the run from GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID and the dispatch's inputs. */
export function websiteRun(args: { configDir: string }, env: NodeJS.ProcessEnv): WebsiteRun {
  if (ciProvider(env) !== "github") throw new CheckFailed(["website-run decides a run of core's website workflow on GitHub (GITHUB_ACTIONS=true); Azure DevOps decides it in its templates."]);
  const view = loadWebsiteView(args.configDir, env);
  const live = view.environments.find((e) => e.role === "live")!;
  const draft = view.environments.find((e) => e.role === "draft")!;
  const defaultBranch = `refs/heads/${live.branch}`;
  const draftBranch = `refs/heads/${draft.branch}`;
  const event = env.GITHUB_EVENT_NAME ?? "";
  const ref = env.GITHUB_REF ?? "";
  const shown = SHOWN_REF_RE.test(ref) ? ref : "another ref";
  const action = input(env, "SAF_INPUT_ACTION");
  const target = input(env, "SAF_INPUT_TARGET_ENVIRONMENT");
  const source = input(env, "SAF_INPUT_SOURCE_RUN_ID");
  const run = (t: "live" | "draft", a: "deliver" | "redeploy", sourceRunId = ""): WebsiteRun => {
    const e = t === "live" ? live : draft;
    return {
      slug: view.app.slug,
      environment: e.environment,
      target: t,
      action: a,
      githubEnvironment: e.name,
      resultArtifact: t === "live" ? `release-result-${e.environment}` : `release-result-draft-${e.environment}`,
      sourceRunId,
      defaultBranch,
    };
  };
  if (event === "push") {
    if (action || target || source) throw new CheckFailed(["a push carries no dispatch inputs: refusing a run that says it has both."]);
    if (ref === defaultBranch) return run("live", "deliver");
    if (ref === draftBranch) return run("draft", "deliver");
    throw new CheckFailed([`this run is from ${shown}: a website publishes only its default branch ${defaultBranch} (live) and the branch ${draft.branch} (its draft). Nothing is published.`]);
  }
  if (event === "workflow_dispatch") {
    checkDispatch(view.instance, env, `the website ${view.app.slug}`);
    if (ref !== defaultBranch) {
      throw new CheckFailed([`a website's run by dispatch runs only on its default branch ${defaultBranch}, not on ${shown}: it publishes or goes back on the live website only. Nothing is published.`]);
    }
    if (action === "deliver") {
      if (!["", "none", live.environment].includes(target) || !["", "0"].includes(source)) {
        throw new CheckFailed(["a dispatch that publishes the default branch names no other environment and no earlier run (targetEnvironment none, sourceRunId 0)."]);
      }
      return run("live", "deliver");
    }
    if (action === "redeploy") {
      if (target !== live.environment) throw new CheckFailed([`going back publishes the website's own environment ${live.environment} only: the dispatch's targetEnvironment must name it.`]);
      const n = parseRunId(source);
      if (n === undefined) throw new CheckFailed(["going back needs the run to go back to: the dispatch's sourceRunId must be a run ID (a positive number)."]);
      if (String(n) === (env.GITHUB_RUN_ID ?? "")) throw new CheckFailed(["going back names this run itself: sourceRunId must be an earlier publish."]);
      return run("live", "redeploy", String(n));
    }
    throw new CheckFailed(["a dispatch's action must be deliver or redeploy."]);
  }
  throw new CheckFailed([`a website's run starts with a push or the portal's dispatch, not with the event ${/^[a-z_]{1,40}$/.test(event) ? event : "this run has"}.`]);
}

export function formatWebsiteRun(r: WebsiteRun): string {
  const what = r.action === "redeploy" ? `going back to run ${r.sourceRunId}` : `publishing the ${r.target === "live" ? "default branch" : "branch draft"}`;
  return `OK  ${r.slug}: ${what}, ${r.target} in ${r.environment} (GitHub environment ${r.githubEnvironment})\n`;
}
