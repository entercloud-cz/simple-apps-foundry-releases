/**
 * The CI system the CLI runs in (ADR-0081 section 4, US16.03), decided as `scripts/ci.sh` decides it: from the
 * runner's own variables. An Azure Pipelines agent sets TF_BUILD=True, a GitHub runner GITHUB_ACTIONS=true (a
 * workflow can't override GITHUB_* variables). Both at once means a variable pretends to be the other provider, and
 * the CLI refuses. Neither: a local run, which is treated as Azure DevOps.
 */
export type CiProvider = "azure-devops" | "github";

export function ciProvider(env: NodeJS.ProcessEnv = process.env): CiProvider {
  if (env.TF_BUILD && env.GITHUB_ACTIONS) throw new Error("TF_BUILD and GITHUB_ACTIONS are both set; refusing to run (a variable must not set either).");
  return env.GITHUB_ACTIONS === "true" ? "github" : "azure-devops";
}

/** The variable that holds the run's ID: BUILD_BUILDID on Azure DevOps, GITHUB_RUN_ID on GitHub. */
export function runIdVariable(env: NodeJS.ProcessEnv = process.env): "BUILD_BUILDID" | "GITHUB_RUN_ID" {
  return ciProvider(env) === "github" ? "GITHUB_RUN_ID" : "BUILD_BUILDID";
}
