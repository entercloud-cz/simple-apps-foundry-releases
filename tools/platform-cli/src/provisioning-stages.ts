/**
 * The provisioning run's stage vocabulary (US17.32): the names of a provisioning run's stages and of the status
 * artifacts they publish, per source-control provider, in one place. Browser-safe on purpose (package.json exports
 * "./provisioning-stages"): the portal follows a request through these names (portal/api/src/requests/state.ts),
 * so a pipeline that names a stage differently would leave every request "not set up".
 *
 * A step is what a provisioning run does, in core's terms (PROVISIONING_STEPS, in run order). Each provider names it:
 *
 *   stage     Azure DevOps: the stage's `stage:` identifier in app-provisioning.yml and its templates
 *             (test/provisioning-stages.test.ts reads them and fails when a stage is added, renamed or moved
 *             without this table). GitHub: the job's name as the jobs API returns it (github/runs.ts reads a run's
 *             steps by it), so the provisioning workflow sets each job's `name:` to it, a matrix job too.
 *   artifact  the artifact whose status files (status/{slug}[.{env}].json, scripts/provisioning/prov-lib.sh) the
 *             portal reads for the step, where it reads one; undefined where the portal reads none.
 *
 * `{environment}` in a name is the environment's name (instance.yaml environments[].name: 2 to 8 lower-case letters
 * and digits, never an underscore, so `azure_{environment}` and `azure_post_{environment}` can't be confused).
 *
 * The GitHub names are defined before the workflow exists: platform-config's provisioning workflow (US16.12) must use
 * them, job names and artifact names alike. They differ from Azure DevOps' only where Azure DevOps names its own
 * objects (`ado_resources`, `ado_pipelines`, the artifact `ado`); the Azure side is named the same on both. Azure
 * DevOps' names stay as they are: running pipelines, stored request reasons and status files use them.
 *
 * Keep Node imports out.
 */

export const STAGE_PROVIDERS = ["azureDevOps", "github"] as const;
export type StageProvider = (typeof STAGE_PROVIDERS)[number];

/** What a provisioning run does, in run order (ADR-0032, ADR-0048). */
export const PROVISIONING_STEPS = [
  "validate",
  "plan",
  "landingZones",
  "repository",
  "entraPlan",
  "entra",
  "releases",
  "delivery",
  "registry",
  "report",
  "record",
] as const;
export type ProvisioningStep = (typeof PROVISIONING_STEPS)[number];

export interface StepNames {
  /** The stage (Azure DevOps) or job name (GitHub); `{environment}` for a step that runs per environment. */
  stage: string;
  /** The artifact the portal reads the step's status files from; absent where it reads none. */
  artifact?: string;
}

/** The placeholder of a per-environment name. */
export const ENVIRONMENT_PLACEHOLDER = "{environment}";
/** instance.schema.json environments[].name. */
export const ENVIRONMENT_NAME_RE = /^[a-z][a-z0-9]{1,7}$/;

const AZURE_DEVOPS: Record<ProvisioningStep, StepNames> = {
  // The validate stage publishes `plan` (the plan of the run, the CLI it built); stage plan's own artifacts (units,
  // plan_{environment}) stay inside the run.
  validate: { stage: "validate", artifact: "plan" },
  plan: { stage: "plan" },
  landingZones: { stage: "azure_{environment}", artifact: "azure_{environment}" },
  repository: { stage: "ado_resources", artifact: "ado" },
  entraPlan: { stage: "entra_plan", artifact: "entra_plan" },
  entra: { stage: "entra", artifact: "entra" },
  releases: { stage: "azure_post_{environment}", artifact: "azure_post_{environment}" },
  delivery: { stage: "ado_pipelines", artifact: "ado_pipelines" },
  registry: { stage: "registry_{environment}", artifact: "registry_{environment}" },
  report: { stage: "report", artifact: "report" },
  record: { stage: "record_{environment}" },
};

const GITHUB: Record<ProvisioningStep, StepNames> = {
  ...AZURE_DEVOPS,
  // The app's GitHub objects (US16.12 criterion 2): the repository, its team, the ruleset; then what its delivery needs
  // once the identities exist: the environments and the caller file.
  repository: { stage: "github_repository", artifact: "github_repository" },
  delivery: { stage: "github_delivery", artifact: "github_delivery" },
};

/** Every provider's names of every step. */
export const PROVISIONING_STAGES: Readonly<Record<StageProvider, Readonly<Record<ProvisioningStep, StepNames>>>> = {
  azureDevOps: AZURE_DEVOPS,
  github: GITHUB,
};

/** Whether a step runs once per environment (its names carry `{environment}`). */
export function perEnvironment(step: ProvisioningStep): boolean {
  return AZURE_DEVOPS[step].stage.includes(ENVIRONMENT_PLACEHOLDER);
}

function fill(pattern: string, step: ProvisioningStep, environment: string | undefined): string {
  if (!pattern.includes(ENVIRONMENT_PLACEHOLDER)) {
    if (environment !== undefined) throw new Error(`provisioning step ${step} runs once per run, not per environment`);
    return pattern;
  }
  if (environment === undefined || !ENVIRONMENT_NAME_RE.test(environment)) throw new Error(`provisioning step ${step} needs an environment name`);
  return pattern.replace(ENVIRONMENT_PLACEHOLDER, environment);
}

/** The stage (job) name of a step on a provider; `environment` for a per-environment step. */
export function stageName(provider: StageProvider, step: ProvisioningStep, environment?: string): string {
  return fill(PROVISIONING_STAGES[provider][step].stage, step, environment);
}

/** The status artifact of a step on a provider, or undefined where the portal reads none. */
export function artifactName(provider: StageProvider, step: ProvisioningStep, environment?: string): string | undefined {
  const pattern = PROVISIONING_STAGES[provider][step].artifact;
  return pattern === undefined ? undefined : fill(pattern, step, environment);
}

/**
 * A batch's status artifact on GitHub (ADR-0090 section 3): the step's artifact with `-b{n}`, n from 1
 * (`azure_dev-b1`, `github_repository-b2`). An environment's name has no hyphen, so the suffix can't be confused with
 * it.
 */
export function batchArtifactName(artifact: string, batch: number): string {
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 9999) throw new Error(`batch ${batch} is not a batch number (1 to 9999)`);
  return `${artifact}-b${batch}`;
}

const BATCH_SUFFIX_RE = /^(.+)-b([1-9][0-9]{0,3})$/;

/** The artifact and the batch of a batch's status artifact (`azure_dev-b1`: azure_dev, 1); undefined for any other name. */
export function batchOfArtifact(name: string): { artifact: string; batch: number } | undefined {
  const m = BATCH_SUFFIX_RE.exec(name);
  return m ? { artifact: m[1]!, batch: Number(m[2]) } : undefined;
}

export interface StepRef {
  step: ProvisioningStep;
  environment?: string;
}

function match(pattern: string, name: string): string | true | undefined {
  const at = pattern.indexOf(ENVIRONMENT_PLACEHOLDER);
  if (at < 0) return pattern === name ? true : undefined;
  const head = pattern.slice(0, at);
  const tail = pattern.slice(at + ENVIRONMENT_PLACEHOLDER.length);
  if (!name.startsWith(head) || !name.endsWith(tail) || name.length <= head.length + tail.length) return undefined;
  const environment = name.slice(head.length, name.length - tail.length);
  return ENVIRONMENT_NAME_RE.test(environment) ? environment : undefined;
}

function lookup(provider: StageProvider, name: string, field: keyof StepNames): StepRef | undefined {
  for (const step of PROVISIONING_STEPS) {
    const pattern = PROVISIONING_STAGES[provider][step][field];
    if (pattern === undefined) continue;
    const m = match(pattern, name);
    if (m === true) return { step };
    if (m !== undefined) return { step, environment: m };
  }
  return undefined;
}

/** The step (and environment) a stage or job name of a provider's run stands for; undefined for any other name. */
export function stepOfStage(provider: StageProvider, stage: string): StepRef | undefined {
  return lookup(provider, stage, "stage");
}

/** The step (and environment) whose status artifact this is on a provider; undefined for any other name. */
export function stepOfArtifact(provider: StageProvider, artifact: string): StepRef | undefined {
  return lookup(provider, artifact, "artifact");
}
