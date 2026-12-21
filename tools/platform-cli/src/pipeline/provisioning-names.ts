import { GITHUB_PLAN_READ_JOB } from "../github/batches.js";
import { githubAutomationCredential, githubAutomationEnvironment, githubEntraEnvironment, githubProvisioningCredential, githubProvisioningEnvironment } from "../github/names.js";
import { hostsApps } from "../hosts-apps.js";
import { ENVIRONMENT_PLACEHOLDER, stageName } from "../provisioning-stages.js";
import { GITHUB_PROVISIONING_YAML, PROVISIONING_INPUTS_JSON, provisioningEnvironments, provisioningHostEnvironment } from "../provisioning/generate.js";
import { loadInstanceFile } from "../provisioning/model.js";
import { CheckFailed } from "./common.js";

/**
 * `platform pipeline provisioning-names --instance <instance.yaml> --output <file>` (ADR-0090 sections 1, 4 and 13,
 * US16.12): what core's provisioning workflow on GitHub (.github/workflows/saf-provisioning.yml) takes from instance.yaml
 * instead of building it in its text (as `platform-names` is for the platform workflow, check-workflows.py W16):
 *
 *   workflow            the caller's file in platform-config, which the job validate compares with the run's
 *   environments        the provisioning pipeline's environment list (provisioningEnvironments, build environments
 *                       first), what core-job.sh hands the provisioning scripts as SAF_ENVIRONMENTS_JSON, as the Azure
 *                       DevOps templates hand them their parameter
 *   hostEnvironment     portal.hostEnvironment
 *   plan                the matrix of the plan's read (`include`): one entry per environment, the host's too (the batches
 *                       of src/github/batches.ts count one per environment, GITHUB_PLAN_READ_JOB). Each entry: `job`,
 *                       the step's GitHub name (`plan`, provisioning-stages.ts, ADR-0090 section 13: the job's
 *                       `name: ${{ matrix.job }}`, so GitHub adds no matrix values to it and the portal shows the plan's
 *                       jobs as one step); `environment` and its `promoteFrom`; `githubEnvironment`, the job's GitHub
 *                       environment `provisioning-{env}`, and `credential`, the environment's provisioning identity's
 *                       federated credential there (section 4); `artifact`, GITHUB_PLAN_READ_JOB of the environment
 *                       (`plan_{env}`), where every later job reads the plan of the environment, as on Azure DevOps
 *   host                the job decide (ADR-0090 section 4: in the portal host's provisioning-{env}, the decision and
 *                       the host's Entra plan, ADR-0050) and the Entra steps' script: `environment`, portal.hostEnvironment
 *                       (SAF_ENV_NAME of entra-plan.sh and entra.sh, whose subscription holds the Entra records groups,
 *                       ADR-0063); `githubEnvironment`, its GitHub environment `provisioning-{host}`, and `credential`,
 *                       the host's provisioning identity's federated credential there (the batches of the job
 *                       entra_plan name the same two, src/github/batches.ts)
 *   automation          the jobs that call GitHub as the automation App (the plan's read of GitHub, github_repository,
 *                       github_delivery; section 4): `githubEnvironment`, the GitHub environment `github`, and
 *                       `credential`, the federated credential of the App's signer id-{prefix}-github-automation there
 *                       (github-automation), which the jobs check their sign-in against
 *   githubEnvironments  every GitHub environment the run may name, in the order it names them: what the job validate's
 *                       `platform pipeline environments-check --workflow provisioning` reads first (section 15): the
 *                       plan's provisioning-{env}, github, then platform-entra-{env} of every environment that hosts
 *                       apps, where the Entra job of {env} signs in as the Entra provisioning identity (section 4; its
 *                       matrix entries name it, src/github/batches.ts). Whether a run reaches Entra is the plan's
 *                       decision, so every one is checked in every run.
 *
 * Every name is a function of src/github/names.ts (held to naming.bicep by test/naming-vectors.test.ts) or of
 * provisioning-stages.ts; the workflow builds none.
 */
export interface ProvisioningRead {
  job: string;
  environment: string;
  promoteFrom: string;
  githubEnvironment: string;
  credential: string;
  artifact: string;
}

export interface ProvisioningNames {
  workflow: string;
  inputs: string;
  hostEnvironment: string;
  environments: { name: string; kind: "prod" | "nonprod"; promoteFrom: string }[];
  plan: { include: ProvisioningRead[] };
  host: { environment: string; githubEnvironment: string; credential: string };
  automation: { githubEnvironment: string; credential: string };
  githubEnvironments: string[];
}

/** The plan's read of one environment: its matrix entry. */
export function planRead(environment: string, promoteFrom: string): ProvisioningRead {
  return {
    job: stageName("github", "plan"),
    environment,
    promoteFrom,
    githubEnvironment: githubProvisioningEnvironment(environment),
    credential: githubProvisioningCredential(environment),
    artifact: GITHUB_PLAN_READ_JOB.replace(ENVIRONMENT_PLACEHOLDER, environment),
  };
}

export function provisioningNames(args: { instance: string }): ProvisioningNames {
  const inst = loadInstanceFile(args.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github: the provisioning workflow runs on a GitHub instance (Azure DevOps has its pipeline)."]);
  const environments = provisioningEnvironments(inst);
  const hostEnvironment = provisioningHostEnvironment(inst);
  const include = environments.map((e) => planRead(e.name, e.promoteFrom));
  const automation = { githubEnvironment: githubAutomationEnvironment(), credential: githubAutomationCredential() };
  // ADR-0090 section 4: the Entra job of each environment that hosts apps, in its own platform-entra-{env}.
  const entra = inst.environments.filter((e) => hostsApps(e)).map((e) => githubEntraEnvironment(e.name));
  return {
    workflow: GITHUB_PROVISIONING_YAML,
    inputs: PROVISIONING_INPUTS_JSON,
    hostEnvironment,
    environments,
    plan: { include },
    host: { environment: hostEnvironment, githubEnvironment: githubProvisioningEnvironment(hostEnvironment), credential: githubProvisioningCredential(hostEnvironment) },
    automation,
    githubEnvironments: [...include.map((r) => r.githubEnvironment), automation.githubEnvironment, ...entra],
  };
}

export function formatProvisioningNames(n: ProvisioningNames): string {
  return `OK  provisioning workflow ${n.workflow}: the plan reads ${n.plan.include.map((r) => r.environment).join(", ")} (environments ${n.githubEnvironments.join(", ")}); host ${n.hostEnvironment}\n`;
}
