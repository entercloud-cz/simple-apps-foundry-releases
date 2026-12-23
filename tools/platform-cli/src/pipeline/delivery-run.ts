import { reservationOf } from "../capacity.js";
import type { CapacityReservation } from "../capacity.js";
import { ciProvider } from "../ci.js";
import { GITHUB_MAX_LEVELS, environmentLevels } from "../github/limits.js";
import { orderedEnvironments } from "../provisioning/model.js";
import { CheckFailed, parseRunId, REF_RE } from "./common.js";
import { checkDispatch } from "./dispatch.js";
import type { DeliveryReader } from "./reads.js";
import { loadRepositoryView } from "./repository-view.js";

/**
 * `platform pipeline delivery-run --config-dir <dir> [--output <file>]` (ADR-0090 sections 2, 8, 13 and 15; US16.14): what
 * a run of core's delivery workflow (saf-delivery.yml) on a GitHub instance does, decided once from the run alone, in the
 * job `check`, before any job names an environment. Azure DevOps decides the same at compile time (app-delivery.yml and
 * its stages) and checks its parameters in prepare.sh (`validate-run`).
 *
 * - **The app:** the one app the view's configuration (`config-view`, `<dir>`) holds, an app (a website's workflow is
 *   saf-website.yml), whose repository is the run's (loadRepositoryView).
 * - **Which ref delivers** (deliveryRef, the one place that decides it): a push of any branch, never a tag, as on
 *   Azure DevOps (ADR-0091 section 2: the caller runs on every branch, src/github/caller.ts). What the branch deploys is
 *   decided as on Azure DevOps by the shared scripts, in the job scan (release-manifest.sh decide): platform.yaml
 *   `deploy.branches` whether the build environments deploy (`deploy-branch`), and only the default branch promotes
 *   (`promote-branch`), so the level jobs after deploy-1 run only for it (saf-delivery.yml). The environments' branch
 *   policies are GitHub's second guard (appRepositoryEnvironments): a build environment takes every branch, a promotion
 *   environment and its {env}-preview the default branch only. A tag, any other ref or any other event is refused.
 * - **A dispatch** (the caller's `workflow_dispatch`: the portal's, checkDispatch) runs on the default branch only: `action`
 *   deliver delivers it again (targetEnvironment none, sourceRunId 0); `action` redeploy goes back to run `sourceRunId` in
 *   one environment of the app (targetEnvironment), from its release record (release-record.sh read, ADR-0090 section
 *   10). The inputs are untrusted (SAF_INPUT_ACTION, SAF_INPUT_TARGET_ENVIRONMENT, SAF_INPUT_SOURCE_RUN_ID): anything else
 *   is refused, never coerced.
 * - **The jobs** (ADR-0090 section 2): each of the app's environments at its level of the promotion chain, at most
 *   four. A deliver deploys every environment, its build environments in deploy_1 (when deploy.branches allows) and,
 *   for the default branch, each promotion environment in deploy_<level> after its source; a redeploy only its target.
 *   The matrices list every environment whatever the branch: scan's `promote` decides whether the later levels run. A promotion environment
 *   of kind prod gets its what-if first, in preview_<level> (the GitHub environment `{env}-preview`, no review), as Azure
 *   DevOps' preview stage. Each matrix entry is named by its step as Azure DevOps names the stage (deploy_<env>,
 *   preview_<env>, ADR-0090 section 13) and names its GitHub environment as the unit github writes it, so a job never
 *   names one the environments check doesn't read.
 * - **The run's parameters:** the app's environments with their capacity reservation, as Azure DevOps' delivery.yml
 *   carries them (renderDelivery): the input release-inputs checks platform.yaml against. And the instance's
 *   environment names, which the build job gets without the view (`config-view --environment-names`).
 *
 * Reads the runner's own variables GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID, GITHUB_REPOSITORY, GITHUB_ACTOR and
 * GITHUB_TRIGGERING_ACTOR, which a workflow can't override; GitHub only.
 */

/** What delivery-run reads of the view. */
export const DELIVERY_RUN_READERS: readonly DeliveryReader[] = ["app-environments", "run-parameters", "dispatch-origin"];

/** The level jobs of saf-delivery.yml, in run order: a preview only from level 2 (a prod environment always promotes). */
export const DELIVERY_LEVEL_JOBS = ["deploy_1", "preview_2", "deploy_2", "preview_3", "deploy_3", "preview_4", "deploy_4"] as const;
export type DeliveryLevelJob = (typeof DELIVERY_LEVEL_JOBS)[number];

/** One environment's job in a level's matrix. */
export interface DeliveryEntry {
  /** The job's name (ADR-0090 section 13): deploy_<env> or preview_<env>, as Azure DevOps names the stage. */
  job: string;
  environment: string;
  kind: "prod" | "nonprod";
  /** The source environment; "" for a build environment. */
  promoteFrom: string;
  /** The GitHub environment the job runs in: `{env}`, or `{env}-preview` for the what-if. */
  githubEnvironment: string;
  /** The artifact the job keeps its result in: release-result-<env> (a deploy) or preview-<env> (a what-if). */
  resultArtifact: string;
  /** The artifact of the source's deploy in this run (release-result-<S>), "" for a build environment. */
  sourceArtifact: string;
  /** The artifact of this environment's what-if (preview-<env>) a prod deploy needs; "" otherwise. */
  previewArtifact: string;
}

/** A level job's matrix, as GitHub takes it (strategy.matrix), and whether the job runs at all (an empty one can't). */
export interface DeliveryMatrix {
  run: boolean;
  matrix: { include: DeliveryEntry[] };
}

/** An environment of the run's parameters (Azure DevOps' delivery.yml `environments`). */
export interface DeliveryEnvironment {
  name: string;
  kind: "prod" | "nonprod";
  promoteFrom: string;
  capacity: CapacityReservation;
}

export interface DeliveryRun {
  slug: string;
  action: "deliver" | "redeploy";
  /** A redeploy's environment; "" for a deliver. */
  targetEnvironment: string;
  /** Going back: the run whose release record is deployed again; "" otherwise. */
  sourceRunId: string;
  /** The run's ref: a branch, refs/heads/<name> (a dispatch's: the default branch). */
  ref: string;
  /** refs/heads/<the app's default branch> (release-manifest.sh decide, release-record.sh read). */
  defaultBranch: string;
  /** The app's environments, in promotion order, with their capacity reservation (SAF_ENVIRONMENTS_JSON). */
  environments: DeliveryEnvironment[];
  /** The instance's environment names, in its order (the build job's `config-view --environment-names`). */
  environmentNames: string[];
  /** Each level job's matrix. */
  matrices: Record<DeliveryLevelJob, DeliveryMatrix>;
}

/** A ref named in a message: only one without odd characters (anything else is "another ref"). */
const SHOWN_REF_RE = /^refs\/(heads|tags)\/[A-Za-z0-9._/-]{1,200}$/;

const input = (env: NodeJS.ProcessEnv, name: string): string => env[name] ?? "";

const HEADS = "refs/heads/";

/**
 * The refs a push of the app delivers from: every branch, never a tag (ADR-0091 section 2, as on Azure DevOps). The one
 * place core's delivery workflow decides a run's branch: the job core only checks that the run is on a branch of the
 * caller, and the environments' deployment branch policies (the unit github) are GitHub's second guard. What a branch
 * deploys is release-manifest.sh decide's, in the job scan: deploy.branches for the build environments, the default
 * branch alone for the promotions. A dispatch runs on the default branch only (deliveryRun).
 */
export function deliveryRef(ref: string): boolean {
  return ref.startsWith(HEADS) && ref.length > HEADS.length && REF_RE.test(ref);
}

/** The command: decides the run from GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID and the dispatch's inputs. */
export function deliveryRun(args: { configDir: string }, env: NodeJS.ProcessEnv): DeliveryRun {
  if (ciProvider(env) !== "github") throw new CheckFailed(["delivery-run decides a run of core's delivery workflow on GitHub (GITHUB_ACTIONS=true); Azure DevOps decides it in its templates."]);
  const view = loadRepositoryView(args.configDir, env, "app", DELIVERY_RUN_READERS);
  const { app, instance: inst } = view;
  const defaultBranch = `refs/heads/${app.repository.defaultBranch ?? "main"}`;
  const event = env.GITHUB_EVENT_NAME ?? "";
  const ref = env.GITHUB_REF ?? "";
  const shown = SHOWN_REF_RE.test(ref) ? ref : "another ref";
  const action = input(env, "SAF_INPUT_ACTION");
  const target = input(env, "SAF_INPUT_TARGET_ENVIRONMENT");
  const source = input(env, "SAF_INPUT_SOURCE_RUN_ID");
  const envs = orderedEnvironments(app, inst);
  const names = envs.map((e) => e.name);

  let decided: { action: "deliver" | "redeploy"; target: string; sourceRunId: string };
  if (event === "push") {
    if (action || target || source) throw new CheckFailed(["a push carries no dispatch inputs: refusing a run that says it has both."]);
    if (!deliveryRef(ref)) {
      throw new CheckFailed([`this run is from ${shown}: an app delivers a push of a branch, never of a tag or another ref (ADR-0091 section 2). Nothing is deployed.`]);
    }
    decided = { action: "deliver", target: "", sourceRunId: "" };
  } else if (event === "workflow_dispatch") {
    checkDispatch(inst, env, `the app ${app.slug}`);
    if (ref !== defaultBranch) {
      throw new CheckFailed([`a run by dispatch runs only on the app's default branch ${defaultBranch}, not on ${shown}. Nothing is deployed.`]);
    }
    if (action === "deliver") {
      if (!["", "none"].includes(target) || !["", "0"].includes(source)) {
        throw new CheckFailed(["a dispatch that delivers the default branch names no environment and no earlier run (targetEnvironment none, sourceRunId 0)."]);
      }
      decided = { action: "deliver", target: "", sourceRunId: "" };
    } else if (action === "redeploy") {
      if (!names.includes(target)) {
        throw new CheckFailed([`a redeploy names one of the app's environments (${names.join(", ")}) as its targetEnvironment.`]);
      }
      const n = parseRunId(source);
      if (n === undefined) throw new CheckFailed(["a redeploy needs the run to go back to: the dispatch's sourceRunId must be a run ID (a positive number)."]);
      if (String(n) === (env.GITHUB_RUN_ID ?? "")) throw new CheckFailed(["a redeploy names this run itself: sourceRunId must be an earlier run."]);
      decided = { action: "redeploy", target, sourceRunId: String(n) };
    } else {
      throw new CheckFailed(["a dispatch's action must be deliver or redeploy."]);
    }
  } else {
    throw new CheckFailed([`an app's run starts with a push or the portal's dispatch, not with the event ${/^[a-z_]{1,40}$/.test(event) ? event : "this run has"}.`]);
  }

  const levels = environmentLevels(envs);
  const byEnvironment = new Map(view.environments.map((e) => [`${e.environment}/${e.role}`, e.name]));
  const matrices = Object.fromEntries(DELIVERY_LEVEL_JOBS.map((j) => [j, [] as DeliveryEntry[]])) as Record<DeliveryLevelJob, DeliveryEntry[]>;
  for (const e of envs) {
    const level = levels.get(e.name);
    if (level === undefined || level > GITHUB_MAX_LEVELS) {
      throw new CheckFailed([`environment ${e.name} is at level ${level ?? "none"} of its promotion chain: core's delivery workflow on GitHub has ${GITHUB_MAX_LEVELS} (ADR-0090 section 2).`]);
    }
    if (decided.action === "redeploy" && e.name !== decided.target) continue;
    const promoteFrom = e.promoteFrom ?? "";
    const prodPromotion = e.kind === "prod" && promoteFrom !== "";
    const live = byEnvironment.get(`${e.name}/live`);
    if (!live) throw new CheckFailed([`internal: the app's repository has no GitHub environment for ${e.name}.`]);
    const entry = (job: string, githubEnvironment: string, resultArtifact: string, previewArtifact: string): DeliveryEntry => ({
      job,
      environment: e.name,
      kind: e.kind,
      promoteFrom,
      githubEnvironment,
      resultArtifact,
      sourceArtifact: promoteFrom ? `release-result-${promoteFrom}` : "",
      previewArtifact,
    });
    if (prodPromotion) {
      const preview = byEnvironment.get(`${e.name}/preview`);
      if (!preview) throw new CheckFailed([`internal: the app's repository has no preview environment for ${e.name}.`]);
      matrices[`preview_${level}` as DeliveryLevelJob].push(entry(`preview_${e.name}`, preview, `preview-${e.name}`, ""));
    }
    matrices[`deploy_${level}` as DeliveryLevelJob].push(entry(`deploy_${e.name}`, live, `release-result-${e.name}`, prodPromotion ? `preview-${e.name}` : ""));
  }
  return {
    slug: app.slug,
    action: decided.action,
    targetEnvironment: decided.target,
    sourceRunId: decided.sourceRunId,
    ref,
    defaultBranch,
    environments: envs.map((e) => ({ name: e.name, kind: e.kind, promoteFrom: e.promoteFrom ?? "", capacity: reservationOf(app.environments[e.name], inst) })),
    environmentNames: inst.environments.map((e) => e.name),
    matrices: Object.fromEntries(DELIVERY_LEVEL_JOBS.map((j) => [j, { run: matrices[j].length > 0, matrix: { include: matrices[j] } }])) as Record<DeliveryLevelJob, DeliveryMatrix>,
  };
}

/** The outputs the job check hands on (saf-delivery.yml): every value one line of plain text, each a fixed shape. */
export function deliveryRunOutputs(r: DeliveryRun): Record<string, string> {
  return {
    slug: r.slug,
    action: r.action,
    targetEnvironment: r.targetEnvironment,
    sourceRunId: r.sourceRunId,
    defaultBranch: r.defaultBranch,
    environments: JSON.stringify(r.environments),
    environmentNames: JSON.stringify(r.environmentNames),
    ...Object.fromEntries(DELIVERY_LEVEL_JOBS.map((j) => [j, JSON.stringify(r.matrices[j])])),
  };
}

/**
 * One line for the log. A push of another branch than the default lists only deploy_1, the build environments, and
 * says that deploy.branches decides them: the later levels run for the default branch alone (scan's promote).
 */
export function formatDeliveryRun(r: DeliveryRun): string {
  const other = r.action === "deliver" && r.ref !== r.defaultBranch;
  const shown = SHOWN_REF_RE.test(r.ref) ? r.ref : "another branch";
  const what =
    r.action === "redeploy"
      ? `going back to run ${r.sourceRunId} in ${r.targetEnvironment}`
      : other
        ? `delivering ${shown} to the build environments, if platform.yaml deploy.branches takes it (only the default branch ${r.defaultBranch} promotes)`
        : "delivering the default branch";
  const levels = other ? (["deploy_1"] as const) : DELIVERY_LEVEL_JOBS;
  const jobs = levels.flatMap((j) => r.matrices[j].matrix.include.map((e) => `${e.job} (${e.githubEnvironment})`));
  return `OK  ${r.slug}: ${what}: ${jobs.join(", ") || "no environment"}\n`;
}
