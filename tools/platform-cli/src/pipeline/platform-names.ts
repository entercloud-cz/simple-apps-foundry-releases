import { adoPlatformEnvironment, adoPlatformPipeline, githubPlatformYaml, provisioningServiceConnection } from "../naming.js";
import {
  githubEntraCredential,
  githubEntraEnvironment,
  githubPlatformCredential,
  githubPlatformEnvironment,
  githubPlatformPlanCredential,
  githubPlatformPlanEnvironment,
  githubProvisioningCredential,
  githubProvisioningEnvironment,
} from "../github/names.js";
import { azureNamesOf, hostsApps } from "../hosts-apps.js";
import type { AzureNames } from "../hosts-apps.js";
import { platformInputsJson, platformYaml } from "../provisioning/generate.js";
import { CheckFailed, loadInstance } from "./common.js";

/**
 * `platform pipeline platform-names --instance <instance.yaml> --env <logical name> --output <file>` (ADR-0084 section 7): the
 * names of one environment's platform deploy in the scopes the environments share, so a platform workflow or pipeline takes
 * them from the CLI instead of building them in its shell. The environment is the logical name the caller's file gave it
 * (`platform.yml` is the platform environment, `platform-{env}.yml` another). The platform environment's names drop the doubled
 * word (`platform`, `platform-plan`, `github-platform`, `\platform\environment`, `sc-platform-provisioning`) and it has no Entra
 * environment (it hosts no app). The names are the functions of src/naming.ts and src/github/names.ts, which
 * test/naming-vectors.test.ts holds equal to naming.bicep.
 */
export interface PlatformNames {
  /** The logical name of the environment (what its caller file is named after). */
  environment: string;
  /** Whether it offers a network mode; false for the platform environment. */
  hostsApps: boolean;
  /** Its naming input (exactly naming.bicep's `environmentNaming`), for the names of its own resources. */
  azureNames: AzureNames;
  github: {
    /** The workflow file in platform-config that calls core's saf-platform.yml. */
    workflow: string;
    /** The generated inputs file the workflow's merge trigger names. */
    inputs: string;
    /** The GitHub environment of the plan job (no reviewer) and of the deploy job (the platform team reviews). */
    planEnvironment: string;
    deployEnvironment: string;
    /** The Entra changes' review with approvals.entraChanges separate; "" for the platform environment. */
    entraEnvironment: string;
    /**
     * The federated credential the Entra provisioning identity signs in with in entraEnvironment, for the provisioning
     * workflow's job `entra` of this environment (ADR-0090 section 4), which checks its sign-in against it; "" for the
     * platform environment.
     */
    entraCredential: string;
    /** The federated credentials of the environment's provisioning identity for the two jobs (subjects `environment:...`). */
    planCredential: string;
    deployCredential: string;
    /**
     * The provisioning workflow's jobs in this environment (ADR-0090 section 4): their GitHub environment
     * (`provisioning-{env}`, no reviewer) and the federated credential of the environment's provisioning identity there.
     */
    provisioningEnvironment: string;
    provisioningCredential: string;
  };
  azureDevOps: {
    /** The pipeline's YAML in platform-config, its name under \platform, the environment that carries its Approval, and the service connection. */
    pipelineYaml: string;
    pipeline: string;
    environment: string;
    serviceConnection: string;
  };
}

export function platformNames(args: { instance: string; env: string }): PlatformNames {
  const instance = loadInstance(args.instance);
  const e = instance.environments.find((i) => i.name === args.env);
  if (!e) throw new CheckFailed([`instance.yaml has no environment "${args.env}" (${instance.environments.map((i) => i.name).join(", ")}).`]);
  const apps = hostsApps(e);
  return {
    environment: e.name,
    hostsApps: apps,
    azureNames: azureNamesOf(e),
    github: {
      workflow: githubPlatformYaml(e.name),
      inputs: platformInputsJson(e.name),
      planEnvironment: githubPlatformPlanEnvironment(e.name),
      deployEnvironment: githubPlatformEnvironment(e.name),
      entraEnvironment: apps ? githubEntraEnvironment(e.name) : "",
      entraCredential: apps ? githubEntraCredential(e.name) : "",
      planCredential: githubPlatformPlanCredential(e.name),
      deployCredential: githubPlatformCredential(e.name),
      provisioningEnvironment: githubProvisioningEnvironment(e.name),
      provisioningCredential: githubProvisioningCredential(e.name),
    },
    azureDevOps: {
      pipelineYaml: platformYaml(e.name),
      pipeline: adoPlatformPipeline(e.name),
      environment: adoPlatformEnvironment(e.name),
      serviceConnection: provisioningServiceConnection(e.name),
    },
  };
}

export function formatPlatformNames(n: PlatformNames): string {
  return `OK  platform deploy of ${n.environment}: GitHub ${n.github.workflow} (environments ${n.github.planEnvironment}, ${n.github.deployEnvironment}), Azure DevOps \\platform\\${n.azureDevOps.pipeline} (environment ${n.azureDevOps.environment})\n`;
}
