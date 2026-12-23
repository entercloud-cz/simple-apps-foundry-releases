import { CheckFailed } from "../pipeline/common.js";
import { artifactName, batchArtifactName, stageName } from "../provisioning-stages.js";
import type { ProvisioningStep } from "../provisioning-stages.js";
import type { Instance } from "../provisioning/model.js";
import type { RegistryPlan } from "../provisioning/registry-purge.js";
import type { AppDecision, RunPlan, UnitName } from "../provisioning/units.js";
import { GITHUB_MAX_LEVELS, environmentLevels } from "./limits.js";
import { githubEntraCredential, githubEntraEnvironment, githubProvisioningCredential, githubProvisioningEnvironment } from "./names.js";

/**
 * The batches of a provisioning run on a GitHub instance (ADR-0090 sections 2, 3 and 13): what each job's matrix runs,
 * decided with the plan (plan-units, ADR-0088 section 10), so the workflow reads them with fromJSON and decides
 * nothing.
 *
 * A per-environment step (the landing zones, the releases, the registry purge, the record) has one job per level of
 * the promotion chain (an environment's level: 1 without promoteFrom, the source's plus one with it), each a matrix of
 * that level's environments and their batches. A step of the run (the repository, the Entra plan, Entra, the delivery)
 * has one job whose matrix is the batches of the run's apps; Entra's entries also name their environment, as its job
 * signs in from platform-entra-{env} (section 4). Every entry:
 *
 *   job                the step's name (provisioning-stages.ts, section 13): `name: ${{ matrix.job }}`
 *   environment        the instance environment (a per-environment step, and Entra)
 *   promoteFrom        the environment's promoteFrom, "" without one (a per-environment step; the scripts compare it
 *                      with instance.yaml as SAF_PROMOTE_FROM)
 *   level              its level (a per-environment step)
 *   githubEnvironment  the GitHub environment the job signs in from, and `credential`, the federated credential of the
 *                      identity it signs in as there (section 4; src/github/names.ts, so the workflow builds none): in
 *                      a per-environment step provisioning-{env} and github-provisioning-{env}, the environment's
 *                      provisioning identity (the names of the plan's read); in the Entra plan provisioning-{host} and
 *                      github-provisioning-{host}, the portal host's provisioning identity, which reads the Entra
 *                      records groups and has no Graph permission (ADR-0033, ADR-0063); in Entra platform-entra-{env}
 *                      and github-entra-{env}, the Entra provisioning identity, whose credential names that
 *                      environment alone; none in the repository and the delivery, which sign in from github
 *   batch              its number, from 1, per step and environment (per step for a step of the run)
 *   apps               the batch's slugs, separated by spaces, in the plan's order
 *   artifact           the batch's status artifact, {artifact}-b{batch} (azure_dev-b1); absent where the step has none
 *   signIn             the step repository only: whether the batch signs in to Azure for the automation App's key;
 *                      false when every app of it waits for the first repository (section 6), as nothing is called
 *                      for them (the sign-in step's `if: ${{ matrix.signIn }}`)
 *
 * Which apps a step's batches hold is the plan's decision, the same as the Azure DevOps stages' outputs: an app whose
 * unit runs there. A step without apps has `run: false` and an empty matrix (GitHub refuses a matrix without entries, so
 * the job's `if:` reads `run`).
 *
 * The count. GitHub runs at most 256 jobs in a run, every job and every matrix entry counted (ADR-0090 Context). The
 * jobs outside the batched steps are reserved: GITHUB_SINGLE_JOBS, and the plan's read of each environment
 * (GITHUB_PLAN_READ_JOB, one matrix entry per environment). A batched job that runs nothing still counts once (a
 * skipped job). Batches hold BATCH_APPS apps; when the run's batches don't fit, the batch size grows to the smallest
 * that fits, the apps spread evenly over each step's batches. They always fit on an instance validation accepts (at
 * most four levels and 20 environments with apps, plus the platform environment): with one batch per step and
 * environment a run has at most 84 batches of the per-environment steps, 16 jobs of them that run nothing, 24 of the
 * run's steps and 27 reserved, 151 jobs. A larger batch is a longer job: GitHub-hosted runners stop a job after 6
 * hours, and how many apps a batch holds within that waits for GH-31's measurement.
 *
 * Verify in sandbox: GH-31 (the 256 jobs of a run with skipped jobs counted, matrix entries named by `matrix.job`, the
 * time of a batch).
 */

/** GitHub's jobs in a run (ADR-0090 Context). */
export const GITHUB_MAX_JOBS = 256;
/** Apps of a batch, unless the run needs larger ones to fit. */
export const BATCH_APPS = 50;
/**
 * The jobs of saf-provisioning.yml outside the batched steps, once per run, by job ID (ADR-0090 sections 4, 13 and
 * 15). The provisioning workflow has exactly these besides the batched jobs and GITHUB_PLAN_READ_JOB, which a
 * check-workflows.py rule is to compare with it when the workflow exists (US16.12). The unit federation (US16.13) adds
 * none: it runs in the batches of the step releases (azure_post_{env}).
 *
 *   core         fetches core at the run's release; signs in nowhere (section 4)
 *   validate     validate-run and the check of every environment before a job names it (section 15); signs in nowhere
 *   plan_github  the plan's read of GitHub, from the environment github (section 4): the last hour's runs and the
 *                automation App's installation (section 6)
 *   decide       plan-units and these batches, before its sign-in; then, in the portal host's provisioning-{env} as the
 *                host's provisioning identity (section 4), the Entra plan of the entra units whose landing zone doesn't
 *                run (ADR-0050; their landing zones' do in the batches of entraPlan)
 *   entra_changes
 *                after the batches of entraPlan, the Entra changes both Entra plans planned (`provisioning
 *                entra-changes`): matrices.entra narrowed to the apps with a change in each entry's environment, an
 *                entry without one left out (its output matrix_entra, which the job entra runs), so with
 *                approvals.entraChanges separate only an environment with a change is reviewed; named by the step
 *                entraPlan, whose decision it completes (section 13); signs in nowhere
 *   report       the run's report; signs in nowhere (section 4)
 */
export const GITHUB_SINGLE_JOBS = ["core", "validate", "plan_github", "decide", "entra_changes", "report"] as const;
/**
 * The batched jobs of saf-provisioning.yml for a step of the run, by job ID, and the step whose matrix each runs:
 * units.json github.matrices[<step>], which decide hands on as its output matrix_<step> (decide.sh); Entra's through
 * entra_changes, narrowed to the apps with a change. A check-workflows.py rule (W26) reads this list from here. The
 * unit github's two phases run in the environment github as the automation App's signer; the Entra steps in the
 * environment and with the credential their entries name (section 4): the Entra plan in provisioning-{host}, Entra in
 * each environment's platform-entra-{env}.
 */
export const GITHUB_BATCH_JOBS = { github_repository: "repository", entra_plan: "entraPlan", entra: "entra", github_delivery: "delivery" } as const;
/**
 * The jobs of saf-provisioning.yml for a per-environment step, one per level of the promotion chain (ADR-0090 section
 * 2), by the job ID's stem: the job `{stem}_{level}` (azure_1 ... azure_4) runs units.json
 * github.matrices[<step><level>], decide's output matrix_<step><level>; its entries carry the step's names
 * (azure_{env}, azure_post_{env}, registry_{env}, record_{env}). check-workflows.py reads this list from here: W26 (the
 * jobs, matrices and environments), W29 (a level's job is level 1's but for its level and its need of the level before)
 * and W30 (the order of the jobs and what each downloads).
 */
export const GITHUB_LEVEL_JOBS = { azure: "landingZones", azure_post: "releases", registry: "registry", record: "record" } as const;
/** The plan's read of an environment, in its provisioning-{env}: one matrix entry per environment of the instance. */
export const GITHUB_PLAN_READ_JOB = "plan_{environment}";

/** The per-environment steps, each a job per level. */
export const LEVEL_STEPS = ["landingZones", "releases", "registry", "record"] as const satisfies readonly ProvisioningStep[];
/** The steps of the run, each one job. */
export const RUN_STEPS = ["repository", "entraPlan", "entra", "delivery"] as const satisfies readonly ProvisioningStep[];

export interface GithubBatch {
  job: string;
  environment?: string;
  promoteFrom?: string;
  level?: number;
  githubEnvironment?: string;
  credential?: string;
  batch: number;
  apps: string;
  artifact?: string;
  signIn?: boolean;
}

export interface GithubMatrix {
  run: boolean;
  matrix: { include: GithubBatch[] };
}

export interface GithubJobs {
  limit: number;
  /** The jobs outside the batched steps. */
  reserved: number;
  /** The most apps in a batch. */
  batchSize: number;
  /** The batches of the run (matrix entries). */
  batches: number;
  /** Every job of the run: reserved, the batches, one per batched job without any. */
  total: number;
}

export interface GithubBatches {
  /** <step><level> for a per-environment step (landingZones1 ... record4), <step> for a step of the run. */
  matrices: Record<string, GithubMatrix>;
  jobs: GithubJobs;
  /** Each environment's level. */
  levels: Record<string, number>;
}

/** One population: the apps of a step in an environment (or of the run). */
interface Population {
  key: string;
  step: ProvisioningStep;
  environment?: string;
  level?: number;
  apps: string[];
}

/** The even split of n apps into batches of at most `size`: contiguous, in order. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  if (!items.length) return [];
  const n = Math.ceil(items.length / size);
  const base = Math.floor(items.length / n);
  const extra = items.length % n;
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const len = base + (i < extra ? 1 : 0);
    out.push(items.slice(at, at + len));
    at += len;
  }
  return out;
}

/** Each environment's level, refusing what a GitHub instance can't run (validation refuses it first). */
export function planLevels(inst: Pick<Instance, "environments">): Record<string, number> {
  const levels = environmentLevels(inst.environments);
  const out: Record<string, number> = {};
  for (const e of inst.environments) {
    const level = levels.get(e.name);
    if (level === undefined) throw new CheckFailed([`environment ${e.name} has no level: its promoteFrom loops or names no environment (platform validate instance).`]);
    if (level > GITHUB_MAX_LEVELS) throw new CheckFailed([`environment ${e.name} is at level ${level}; a GitHub instance runs at most ${GITHUB_MAX_LEVELS} levels (ADR-0090 section 2, platform validate instance).`]);
    out[e.name] = level;
  }
  return out;
}

/**
 * ADR-0092 section 3: record_<env> writes or removes the app's saf-u-actions in env: the unit github runs its Actions
 * switch in this run (action retire or restore, or restore beside its apply) and the group lacks the record of a retire,
 * or holds one Cancel removes.
 */
export function recordsActions(app: AppDecision | undefined, env: string): boolean {
  const g = app?.github;
  const a = app?.environments[env]?.actions;
  if (!g?.run || !a || app?.environments[env]?.plan !== "ok") return false;
  return (g.action === "retire" && a.record !== null) || ((g.action === "restore" || g.restore === true) && a.remove);
}

/**
 * ADR-0092 amendment 2026-12-22: azure_<env> writes the app's saf-u-actions = pending in env before github_repository
 * switches its repository's Actions off: the unit github runs with action retire in the end, and the plan found the
 * group without a record (units.json environments.<env>.actions.pending, pendingActions). The stage lz_<env> and the
 * batches of landingZones<level> take the app for it, also when no landing zone of it runs there.
 */
export function writesActionsPending(app: AppDecision | undefined, env: string): boolean {
  const g = app?.github;
  const ed = app?.environments[env];
  return g?.run === true && g.action === "retire" && ed?.plan === "ok" && typeof ed.actions?.pending === "string";
}

/**
 * The batches of the run (see the module's comment), from the plan and the registry purge's plan. Apps in the plan's
 * order (apps.json: by slug). Throws CheckFailed when the run can't fit 256 jobs even with one batch per step and
 * environment, or an environment is above level four.
 */
export function githubBatches(inst: Pick<Instance, "environments">, plan: RunPlan, registry: RegistryPlan | undefined): GithubBatches {
  const levels = planLevels(inst);
  const envNames = inst.environments.map((e) => e.name);
  const slugs = Object.keys(plan.apps);
  const host = plan.hostEnvironment;
  const sub = (name: string): string => (inst.environments.find((e) => e.name === name)?.subscriptionId ?? "").toLowerCase();
  const unit = (slug: string, env: string, u: UnitName) => plan.apps[slug]?.environments[env]?.units[u];
  const runs = (slug: string, env: string, u: UnitName): boolean => unit(slug, env, u)?.run === true;
  const action = (slug: string, env: string, u: UnitName): string | undefined => unit(slug, env, u)?.action;
  const pops: Population[] = [];

  for (const env of envNames) {
    const level = levels[env]!;
    const at = (step: ProvisioningStep, apps: string[]): void => {
      pops.push({ key: `${step}${level}`, step, environment: env, level, apps });
    };
    // As the stage lz_<env>: a landing zone, and the record pending before a retire's switch (ADR-0092 amendment
    // 2026-12-22), also alone.
    at(
      "landingZones",
      slugs.filter((s) => runs(s, env, "lz") || writesActionsPending(plan.apps[s], env)),
    );
    // As the stage post_<env>: a landing zone's second pass (not its delete or a website's stop), a custom domain, a
    // release, the delivery identity's credentials (federation, ADR-0090 section 11); in the portal's host every
    // portal-side endpoint, elsewhere its own environment's when it has another subscription than the host (its
    // approval there).
    at(
      "releases",
      slugs.filter(
        (s) =>
          (runs(s, env, "lz") && action(s, env, "lz") !== "delete" && action(s, env, "lz") !== "retire") ||
          runs(s, env, "frontdoor") ||
          runs(s, env, "release") ||
          runs(s, env, "federation") ||
          (env === host ? envNames.some((e) => runs(s, e, "pep")) : sub(env) !== sub(host) && runs(s, env, "pep") && action(s, env, "pep") !== "delete"),
      ),
    );
    const purge = registry?.stages[`registry_${env}`] ? registry.environments[env] : undefined;
    at(
      "registry",
      purge ? slugs.filter((s) => purge.apps[s]?.run === true) : [],
    );
    // As the stage record_<env>: an app with a unit that ran or a rebase there, a unit planned for its inputs that
    // waited (its tag marked waited, ADR-0092 section 1), a stop's record to remove, or saf-u-actions to write or
    // remove (section 3); while the stage runs, also the apps whose tag of ADR-0046 it deletes.
    const record = plan.stages[`record_${env}`] === true;
    at(
      "record",
      record
        ? slugs.filter((s) => {
            const ed = plan.apps[s]?.environments[env];
            if (!ed || ed.plan !== "ok") return false;
            return Object.values(ed.units).some((d) => d?.run || !!d?.rebase || d?.waited === true) || ed.retired?.remove === true || recordsActions(plan.apps[s], env) || ed.legacyTag !== null;
          })
        : [],
    );
  }
  const github = slugs.filter((s) => plan.apps[s]?.github?.run === true);
  const promoteFrom = (name: string): string => inst.environments.find((e) => e.name === name)?.promoteFrom ?? "";
  // ADR-0090 section 6: an app held because the automation App has no installation with a repository still goes to the
  // phase repository, which writes its status as waiting for the first repository (B47) and calls nothing. ADR-0092
  // section 1: so does an app whose unit runs only its read-only part, the repository's IDs for its federation.
  const reads = (s: string): boolean => plan.apps[s]?.github?.run === true || plan.apps[s]?.github?.ids === true;
  pops.push({ key: "repository", step: "repository", apps: slugs.filter((s) => reads(s) || plan.apps[s]?.github?.reach === "none") });
  pops.push({ key: "entraPlan", step: "entraPlan", apps: slugs.filter((s) => envNames.some((e) => runs(s, e, "entra") && runs(s, e, "lz"))) });
  for (const env of envNames) pops.push({ key: "entra", step: "entra", environment: env, apps: slugs.filter((s) => runs(s, env, "entra")) });
  // ADR-0092 sections 3 and 4: a decommissioned app's delete, and an Actions switch alone (retire, restore), run in the
  // phase repository alone.
  pops.push({ key: "delivery", step: "delivery", apps: github.filter((s) => !plan.apps[s]?.github?.action) });

  const keys = [...LEVEL_STEPS.flatMap((step) => Array.from({ length: GITHUB_MAX_LEVELS }, (_, i) => `${step}${i + 1}`)), ...RUN_STEPS];
  const reserved = GITHUB_SINGLE_JOBS.length + envNames.length;
  const total = (size: number): number => {
    const perKey = new Map<string, number>(keys.map((k) => [k, 0]));
    for (const p of pops) perKey.set(p.key, perKey.get(p.key)! + Math.ceil(p.apps.length / size));
    return reserved + [...perKey.values()].reduce((a, n) => a + Math.max(1, n), 0);
  };
  const largest = Math.max(1, ...pops.map((p) => p.apps.length));
  let size = BATCH_APPS;
  while (size < largest && total(size) > GITHUB_MAX_JOBS) size += 1;
  const jobs = total(size);
  if (jobs > GITHUB_MAX_JOBS) {
    throw new CheckFailed([`the run needs ${jobs} jobs even with one batch per step and environment, more than GitHub's ${GITHUB_MAX_JOBS}: the instance has more environments than a GitHub instance runs (ADR-0090 sections 3 and 4).`]);
  }

  // The Entra steps' sign-in (section 4): the plan as the host's provisioning identity, Entra as the Entra provisioning
  // identity in the environment's own platform-entra-{env}.
  const signsInAs = (p: Population): Pick<GithubBatch, "githubEnvironment" | "credential"> => {
    if (p.step === "entraPlan") return { githubEnvironment: githubProvisioningEnvironment(host), credential: githubProvisioningCredential(host) };
    if (p.step === "entra") return { githubEnvironment: githubEntraEnvironment(p.environment!), credential: githubEntraCredential(p.environment!) };
    return {};
  };
  const matrices: Record<string, GithubMatrix> = Object.fromEntries(keys.map((k) => [k, { run: false, matrix: { include: [] as GithubBatch[] } }]));
  const numbers = new Map<string, number>();
  let batches = 0;
  for (const p of pops) {
    for (const apps of chunks(p.apps, size)) {
      const counter = p.step === "entra" ? p.step : `${p.step}|${p.environment ?? ""}`;
      const n = (numbers.get(counter) ?? 0) + 1;
      numbers.set(counter, n);
      const perEnv = p.level !== undefined;
      const artifact = artifactName("github", p.step, perEnv ? p.environment : undefined);
      const m = matrices[p.key]!;
      m.run = true;
      const env = perEnv ? p.environment! : undefined;
      m.matrix.include.push({
        job: stageName("github", p.step, env),
        ...(p.environment !== undefined ? { environment: p.environment } : {}),
        ...(env !== undefined
          ? { promoteFrom: promoteFrom(env), level: p.level, githubEnvironment: githubProvisioningEnvironment(env), credential: githubProvisioningCredential(env) }
          : {}),
        ...signsInAs(p),
        batch: n,
        apps: apps.join(" "),
        ...(artifact !== undefined ? { artifact: batchArtifactName(artifact, n) } : {}),
        // ADR-0090 section 6: a batch of apps that only wait for the first repository calls nothing, so it doesn't sign in.
        ...(p.step === "repository" ? { signIn: apps.some(reads) } : {}),
      });
      batches += 1;
    }
  }
  return { matrices, jobs: { limit: GITHUB_MAX_JOBS, reserved, batchSize: size, batches, total: jobs }, levels };
}
