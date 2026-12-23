import { CELL_ID_RE } from "../capacity.js";
import { appSourceVariables, ciProvider, coreRefVariable, runIdVariable } from "../ci.js";
import type { AzureNames } from "../hosts-apps.js";
import { compareVersions, isCoreVersion, readUnitManifest } from "../provisioning/units.js";
import { toolVersion } from "../run.js";
import {
  CORE_VERSION_RE,
  COMMIT_RE,
  CheckFailed,
  DIGEST_RE,
  ENV_NAME_RE,
  MiB,
  REF_RE,
  exactKeys,
  isObject,
  own,
  readJson,
  slugProblem,
} from "./common.js";
import type { InstanceEnvOutput } from "./instance.js";
import { parseTimestamp } from "./scan.js";

// ------------------------------------------------------------------------------------------
// release-manifest
// ------------------------------------------------------------------------------------------

export interface ReleaseManifest {
  schemaVersion: 1;
  slug: string;
  runId: number;
  commit: string;
  appRef: string;
  digest: string;
  tag: string;
  verdict: Record<string, unknown>;
  dbUpdatedAt: string;
  coreVersion: string;
  cliVersion: string;
  releaseInputs: Record<string, unknown>;
}

function checkReleaseInputsShape(ri: unknown, label: string): Record<string, unknown> {
  if (!isObject(ri)) throw new CheckFailed([`${label} must be a JSON object.`]);
  // `warnings` (ADR-0053): release-inputs of this core version; earlier ones have none.
  const problems = exactKeys(ri, Object.hasOwn(ri, "warnings") ? ["slug", "build", "deployBranches", "environments", "warnings"] : ["slug", "build", "deployBranches", "environments"], label);
  const warnings = own(ri, "warnings");
  if (warnings !== undefined && (!Array.isArray(warnings) || !warnings.every((w) => typeof w === "string"))) problems.push(`${label} warnings must be a list of strings.`);
  const sp = slugProblem(own(ri, "slug"), `${label} slug`);
  if (sp) problems.push(sp);
  if (!isObject(own(ri, "build"))) problems.push(`${label} build must be an object.`);
  if (!Array.isArray(own(ri, "deployBranches"))) problems.push(`${label} deployBranches must be a list.`);
  const envs = own(ri, "environments");
  if (!isObject(envs) || Object.keys(envs).length === 0) problems.push(`${label} environments must be a non-empty object.`);
  if (problems.length) throw new CheckFailed(problems);
  return ri;
}

export function releaseManifest(
  args: { digest: string; releaseInputs: string; verdict: string; trivyDbMetadata: string; coreVersion: string },
  env: NodeJS.ProcessEnv,
): ReleaseManifest {
  const problems: string[] = [];
  if (!DIGEST_RE.test(args.digest)) problems.push("--digest must be sha256:<64 lowercase hex>.");
  if (!CORE_VERSION_RE.test(args.coreVersion)) problems.push("--core-version must look like v1.2.3.");
  // The app's commit and ref: Azure DevOps' app repository resource, GitHub's run (its own repository, US16.14).
  const source = appSourceVariables(env);
  const commit = env[source.commit] ?? "";
  if (!COMMIT_RE.test(commit)) problems.push(`${source.commit} must be a 40-character lowercase commit SHA.`);
  const appRef = env[source.ref] ?? "";
  if (!REF_RE.test(appRef) || appRef.length > 1024) problems.push(`${source.ref} must be a git ref (refs/...).`);
  const runVar = runIdVariable(env);
  const buildId = env[runVar] ?? "";
  if (!/^[0-9]{1,15}$/.test(buildId)) problems.push(`${runVar} must be a number.`);
  if (problems.length) throw new CheckFailed(problems);

  const releaseInputs = checkReleaseInputsShape(readJson(args.releaseInputs, 16 * MiB, "release inputs"), "release inputs");

  const verdict = readJson(args.verdict, 64 * MiB, "scan verdict");
  if (!isObject(verdict)) throw new CheckFailed(["scan verdict must be a JSON object."]);
  const provider = own(verdict, "provider");
  const pass = own(verdict, "pass");
  if ((provider !== "trivy" && provider !== "defender") || !(pass === true || pass === false || pass === null)) {
    throw new CheckFailed(["scan verdict is not a scan-gate verdict (provider, pass)."]);
  }

  const meta = readJson(args.trivyDbMetadata, 64 * 1024, "Trivy DB metadata");
  const dbUpdatedAt = isObject(meta) ? own(meta, "UpdatedAt") : undefined;
  if (parseTimestamp(dbUpdatedAt) === undefined) throw new CheckFailed(["Trivy DB metadata has no valid UpdatedAt."]);

  return {
    schemaVersion: 1,
    slug: own(releaseInputs, "slug") as string,
    runId: Number(buildId),
    commit,
    appRef,
    digest: args.digest,
    tag: commit,
    verdict,
    dbUpdatedAt: dbUpdatedAt as string,
    coreVersion: args.coreVersion,
    cliVersion: toolVersion(),
    releaseInputs,
  };
}

// ------------------------------------------------------------------------------------------
// release-params
// ------------------------------------------------------------------------------------------

/** Keys of release.bicep that provisioning owns: copied unchanged from the last release-<slug> deployment. */
export const PLATFORM_OWNED = [
  "generation",
  "vaultGeneration",
  "location",
  "networkMode",
  "externalOnlyNetwork",
  "landingZone",
  "frontDoor",
  "customDomains",
  "authentication",
] as const;

/**
 * release.bicep `cell` (ADR-0053), provisioning-owned like PLATFORM_OWNED, but a record written before
 * the parameter existed has none: every app ran in cell 01 then, so its absence means 01.
 */
export const RECORD_CELL_DEFAULT = "01";

export interface ReleaseParams {
  prefix: string;
  environmentName: string;
  /**
   * The environment's naming input (ADR-0084 sections 2 and 3, naming.bicep's `environmentNaming`): what names its group,
   * workspace, vaults and job identity in release.bicep. Platform-owned like the rest: the last release record's, or, for a record
   * written before ADR-0084, the legacy convention with the environment's name as its token; checked against instance.yaml's
   * (`instance-env`) so a record and the instance never disagree. Never read from the app's repository (ADR-0029).
   */
  environmentNaming: AzureNames;
  slug: string;
  generation: number;
  vaultGeneration: number;
  location: string;
  networkMode: string;
  /** The capacity cell from the record (RECORD_CELL_DEFAULT for a record without it). */
  cell: string;
  externalOnlyNetwork: unknown;
  image: { digest: string };
  runtime: unknown;
  env: unknown;
  secrets: unknown;
  landingZone: unknown;
  frontDoor: unknown;
  customDomains: unknown;
  authentication: unknown;
  /**
   * Build run that produced the image (id, commit), and the run that deploys it (deployRunId: this run, which after going
   * back to run N is not N). release.bicep writes them to the tags saf-run-id, saf-commit and saf-deploy-run-id; deploy.sh's
   * newer-run guard compares saf-deploy-run-id with its own run, so no older run overwrites a newer one's deployment.
   */
  run: { id: string; commit: string; deployRunId: string };
  /**
   * The core release this run runs (runCore: its core ref; not the release manifest's, which is the build's):
   * release.bicep writes it to the Container App's tag saf-core (ADR-0049 section 7, ADR-0092 section 1). A redeploy
   * of an older build applies this core's template too.
   */
  coreVersion: string;
  /**
   * The release template this run applies: `since` of the unit `release` in its core's infra/app/units.json (ADR-0092
   * section 1). release.bicep writes it to the tag saf-template, which releaseTemplate reads before a deploy.
   */
  templateVersion: string;
}

/** Reads `{ "<param>": { "value": ... } }` (the ARM shape of properties.parameters). */
function recordValue(record: Record<string, unknown>, name: string, problems: string[]): unknown {
  const entry = own(record, name);
  if (!isObject(entry) || !Object.hasOwn(entry, "value")) {
    problems.push(`deployment record has no parameter "${name}" (expected { "value": ... }).`);
    return undefined;
  }
  const extra = Object.keys(entry).filter((k) => k !== "value" && k !== "type");
  if (extra.length) problems.push(`deployment record parameter "${name}" has unexpected keys: ${extra.join(", ")}.`);
  return entry.value;
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** An environment's naming input as the record or instance-env writes it: exactly {convention, role, token}. */
function isAzureNames(v: unknown): v is AzureNames {
  return (
    isObject(v) &&
    exactKeys(v, ["convention", "role", "token"], "naming").length === 0 &&
    (own(v, "convention") === "legacy" || own(v, "convention") === "role") &&
    (own(v, "role") === "platform" || own(v, "role") === "apps") &&
    typeof own(v, "token") === "string" &&
    /^[a-z][a-z0-9]{1,7}$/.test(own(v, "token") as string)
  );
}

const describeNaming = (n: AzureNames): string => `${n.convention} convention, token ${n.token}`;

/**
 * The environment's naming input for release.bicep (ADR-0084 W5). The record's own value is copied, like every platform-owned
 * value; a record written before ADR-0084 has none and means the legacy convention, as a record without `cell` means 01. It must
 * be the one instance.yaml gives (a convention and a token never change, section 2), or the deployment would name another
 * environment's resources: a mismatch stops the run with both values. Neither source is the app's repository.
 */
export function recordNaming(record: Record<string, unknown>, env: InstanceEnvOutput, problems: string[]): AzureNames | undefined {
  const written = Object.hasOwn(record, "environmentNaming");
  let naming: AzureNames;
  if (!written) {
    naming = { convention: "legacy", role: "apps", token: env.name };
  } else {
    const rp: string[] = [];
    const value = recordValue(record, "environmentNaming", rp);
    problems.push(...rp);
    if (rp.length) return undefined;
    if (!isAzureNames(value)) {
      problems.push("deployment record environmentNaming must be { convention: legacy | role, role: platform | apps, token } (ADR-0084).");
      return undefined;
    }
    naming = value;
  }
  const instance = env.azureNames;
  if (naming.convention !== instance.convention || naming.role !== instance.role || naming.token !== instance.token) {
    problems.push(
      `the release record names ${env.name} in the ${describeNaming(naming)}${written ? "" : " (it was written before ADR-0084, so it has no naming input)"}, but instance.yaml says ${describeNaming(instance)}. An environment's convention and token never change (ADR-0084 section 2): the environment was rebuilt or instance.yaml was edited; provisioning must run its release again.`,
    );
    return undefined;
  }
  return naming;
}

function checkEnvJson(v: unknown): InstanceEnvOutput {
  if (!isObject(v)) throw new CheckFailed(["environment file must be a JSON object (output of instance-env)."]);
  const problems = exactKeys(v, ["prefix", "name", "kind", "subscriptionId", "region", "promoteFrom", "vaultGeneration", "azureNames", "hostsApps"], "environment file");
  if (!isAzureNames(own(v, "azureNames"))) problems.push("environment file azureNames must be { convention, role, token } (output of instance-env, ADR-0084).");
  if (typeof own(v, "hostsApps") !== "boolean") problems.push("environment file hostsApps must be true or false.");
  if (typeof own(v, "prefix") !== "string" || !/^[a-z][a-z0-9]{1,7}$/.test(own(v, "prefix") as string)) problems.push("environment file prefix is invalid.");
  if (typeof own(v, "name") !== "string" || !ENV_NAME_RE.test(own(v, "name") as string)) problems.push("environment file name is invalid.");
  if (problems.length) throw new CheckFailed(problems);
  return v as unknown as InstanceEnvOutput;
}

function checkAppOwned(e: unknown, envName: string): { runtime: Record<string, unknown>; env: unknown[]; secrets: string[] } {
  const label = `release manifest releaseInputs.environments.${envName}`;
  if (!isObject(e)) throw new CheckFailed([`${label} is missing: this build has no release inputs for environment "${envName}".`]);
  const problems = exactKeys(e, ["runtime", "env", "secrets"], label);
  const runtime = own(e, "runtime");
  if (!isObject(runtime)) problems.push(`${label}.runtime must be an object.`);
  else {
    problems.push(...exactKeys(runtime, ["port", "size", "minReplicas", "maxReplicas", "livenessPath", "readinessPath"], `${label}.runtime`));
    for (const k of ["port", "minReplicas", "maxReplicas"]) if (!isNonNegInt(own(runtime, k))) problems.push(`${label}.runtime.${k} must be an integer.`);
    for (const k of ["size", "livenessPath", "readinessPath"]) if (typeof own(runtime, k) !== "string") problems.push(`${label}.runtime.${k} must be a string.`);
  }
  const env = own(e, "env");
  if (!Array.isArray(env)) problems.push(`${label}.env must be a list.`);
  else {
    env.forEach((x: unknown, i: number) => {
      if (!isObject(x)) return problems.push(`${label}.env[${i}] must be an object.`);
      problems.push(...exactKeys(x, ["name", "value", "secret"], `${label}.env[${i}]`));
      const value = own(x, "value");
      const secret = own(x, "secret");
      if (typeof own(x, "name") !== "string") problems.push(`${label}.env[${i}].name must be a string.`);
      const ok = (typeof value === "string" && secret === null) || (value === null && typeof secret === "string");
      if (!ok) problems.push(`${label}.env[${i}] needs exactly one of value and secret (the other null).`);
      return undefined;
    });
  }
  const secrets = own(e, "secrets");
  if (!Array.isArray(secrets) || secrets.some((s) => typeof s !== "string")) problems.push(`${label}.secrets must be a list of names.`);
  if (problems.length) throw new CheckFailed(problems);
  return { runtime: runtime as Record<string, unknown>, env: env as unknown[], secrets: secrets as string[] };
}

/**
 * The core release a delivery job runs, and the release template it applies (ADR-0092 section 1). The release is its
 * core ref, refs/tags/<version> (coreRefVariable): on GitHub the tag the job `core` took from the run's OIDC token, which
 * delivery-core checked against the app's caller; on Azure DevOps the repository resource `core`, which validate-run
 * holds equal to instance.yaml's coreVersion. The template is `since` of the unit `release` in that core's
 * infra/app/units.json (`units`), which readUnitManifest checks: a release, never `unreleased`, never after the core.
 */
export function runCore(units: string, runEnv: NodeJS.ProcessEnv = process.env): { coreVersion: string; templateVersion: string } {
  const refVar = coreRefVariable(runEnv);
  const ref = runEnv[refVar] ?? "";
  const coreVersion = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : "";
  if (!isCoreVersion(coreVersion)) throw new CheckFailed([`${refVar} must be refs/tags/<core version>: delivery runs core from a release tag, which it writes to the tag saf-core.`]);
  return { coreVersion, templateVersion: readUnitManifest(units, coreVersion).units.release.since };
}

export function releaseParams(args: { record: string; manifest: string; env: string; units: string }, runEnv: NodeJS.ProcessEnv = process.env): ReleaseParams {
  const envJson = checkEnvJson(readJson(args.env, 64 * 1024, "environment file"));
  // The run that deploys (BUILD_BUILDID, GITHUB_RUN_ID): the tag saf-deploy-run-id, which the newer-run guard reads.
  const deployRunVar = runIdVariable(runEnv);
  const deployRunId = runEnv[deployRunVar] ?? "";
  if (!/^[0-9]{1,18}$/.test(deployRunId)) throw new CheckFailed([`${deployRunVar} must be a number: the run that deploys is written to the tag saf-deploy-run-id.`]);
  const core = runCore(args.units, runEnv);

  const manifest = readJson(args.manifest, 16 * MiB, "release manifest");
  if (!isObject(manifest) || own(manifest, "schemaVersion") !== 1) throw new CheckFailed(["release manifest must be a JSON object with schemaVersion 1."]);
  const slug = own(manifest, "slug");
  const digest = own(manifest, "digest");
  const problems: string[] = [];
  const sp = slugProblem(slug, "release manifest slug");
  if (sp) problems.push(sp);
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) problems.push("release manifest digest must be sha256:<64 lowercase hex>.");
  const runId = own(manifest, "runId");
  const commit = own(manifest, "commit");
  if (!isNonNegInt(runId)) problems.push("release manifest runId must be a non-negative integer.");
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) problems.push("release manifest commit must be a 40-character lowercase commit SHA.");
  const ri = own(manifest, "releaseInputs");
  if (!isObject(ri) || own(ri, "slug") !== slug) problems.push("release manifest releaseInputs.slug does not match its slug.");
  if (problems.length) throw new CheckFailed(problems);
  const envs = own(ri as Record<string, unknown>, "environments");
  const appOwned = checkAppOwned(isObject(envs) ? own(envs, envJson.name) : undefined, envJson.name);

  const record = readJson(args.record, 4 * MiB, "deployment record");
  if (!isObject(record)) throw new CheckFailed(["deployment record must be a JSON object (az deployment group show --query properties.parameters)."]);
  const rp: string[] = [];
  const rPrefix = recordValue(record, "prefix", rp);
  const rEnv = recordValue(record, "environmentName", rp);
  const rSlug = recordValue(record, "slug", rp);
  const owned: Record<string, unknown> = {};
  for (const k of PLATFORM_OWNED) owned[k] = recordValue(record, k, rp);
  const cell = Object.hasOwn(record, "cell") ? recordValue(record, "cell", rp) : RECORD_CELL_DEFAULT;
  if (rp.length) throw new CheckFailed(rp);
  const naming = recordNaming(record, envJson, problems);
  if (!envJson.hostsApps) problems.push(`environment "${envJson.name}" hosts no app (it is the platform environment): an app is never released there (ADR-0084 section 1).`);

  if (rPrefix !== envJson.prefix) problems.push(`deployment record prefix "${String(rPrefix)}" does not match the environment's prefix "${envJson.prefix}".`);
  if (rEnv !== envJson.name) problems.push(`deployment record environmentName "${String(rEnv)}" does not match the environment "${envJson.name}".`);
  if (rSlug !== slug) problems.push(`deployment record slug "${String(rSlug)}" does not match the release manifest slug "${String(slug)}".`);
  if (!isNonNegInt(owned.generation)) problems.push("deployment record generation must be a non-negative integer.");
  if (!isNonNegInt(owned.vaultGeneration)) problems.push("deployment record vaultGeneration must be a non-negative integer.");
  if (typeof owned.location !== "string" || !owned.location) problems.push("deployment record location must be a non-empty string.");
  if (typeof owned.networkMode !== "string") problems.push("deployment record networkMode must be a string.");
  if (typeof cell !== "string" || !CELL_ID_RE.test(cell)) problems.push("deployment record cell must be two digits, 01 to 99 (ADR-0053).");
  for (const k of ["landingZone", "frontDoor", "authentication"] as const) if (!isObject(owned[k])) problems.push(`deployment record ${k} must be an object.`);
  if (!Array.isArray(owned.customDomains)) problems.push("deployment record customDomains must be a list.");
  if (problems.length) throw new CheckFailed(problems);

  return {
    prefix: envJson.prefix,
    environmentName: envJson.name,
    environmentNaming: naming as AzureNames,
    slug: slug as string,
    generation: owned.generation as number,
    vaultGeneration: owned.vaultGeneration as number,
    location: owned.location as string,
    networkMode: owned.networkMode as string,
    cell: cell as string,
    externalOnlyNetwork: owned.externalOnlyNetwork,
    image: { digest: digest as string },
    runtime: appOwned.runtime,
    env: appOwned.env,
    secrets: appOwned.secrets,
    landingZone: owned.landingZone,
    frontDoor: owned.frontDoor,
    customDomains: owned.customDomains,
    authentication: owned.authentication,
    run: { id: String(runId), commit: commit as string, deployRunId },
    coreVersion: core.coreVersion,
    templateVersion: core.templateVersion,
  };
}

// ------------------------------------------------------------------------------------------
// release-template: the deploy never applies an older release template (ADR-0092 section 1)
// ------------------------------------------------------------------------------------------

export interface ReleaseTemplateCheck {
  coreVersion: string;
  templateVersion: string;
  /** The Container App's tag saf-template, null without it (a release applied before the tag). */
  deployed: string | null;
}

/**
 * deploy.sh, beside the newer-run guard, before anything is published or applied: the Container App's tag saf-template
 * (`app`: release-lib.sh's app-current.json, `{tags, image}`) against the release template this run applies (runCore).
 * Fails closed only when the tag names a newer template: a release applied by a newer core (the instance's upgrade,
 * provisioning's `release`) is never overwritten by an older one. The same template, an older one or no tag (a release
 * applied before the tag) goes on, and release.bicep writes the tag. A tag that is no core version fails too: the
 * deploy can't tell that it isn't newer. Neither refusal lasts: plan-units runs `release` for such a tag, and on Azure
 * DevOps for one newer than the instance's core applies (a core rollback), in any provisioning run (plan-facts
 * containerAppTemplate); a GitHub rollback moves the callers back first (US17.17).
 */
export function releaseTemplate(args: { units: string; app: string }, runEnv: NodeJS.ProcessEnv = process.env): ReleaseTemplateCheck {
  const core = runCore(args.units, runEnv);
  const app = readJson(args.app, 64 * 1024, "the Container App's tags");
  const tags = isObject(app) ? own(app, "tags") : undefined;
  if (!isObject(app) || (tags !== undefined && tags !== null && !isObject(tags))) throw new CheckFailed(["the Container App's tags must be a JSON object { tags, image } (az resource show)."]);
  const tag = isObject(tags) ? own(tags, "saf-template") : undefined;
  if (tag === undefined || tag === null) return { ...core, deployed: null };
  if (!isCoreVersion(tag)) {
    throw new CheckFailed(["the Container App's tag saf-template is not a core version: this deploy can't tell whether it would apply an older release template, so it applies none (nothing was changed). The next provisioning run, in or outside the maintenance window, applies the instance's release template and writes the tag again; then deploy again."]);
  }
  if (compareVersions(tag, core.templateVersion) <= 0) return { ...core, deployed: tag };
  const why =
    ciProvider(runEnv) === "github"
      ? `This run's core ${core.coreVersion} is older than the release the app runs: the run started before the app's upgrade, or the upgrade is still under way. Once the default branch's workflow names the new release (the upgrade's provisioning run moves it), push again; a branch merges the default branch first.`
      : `This run started with core ${core.coreVersion}. Either it started before the instance's upgrade: start a new run, which runs the instance's core. Or the instance went back to an older core (a rollback): the next provisioning run puts the instance's release template back, then start a new run.`;
  throw new CheckFailed([
    `the app runs release template ${tag} here, newer than ${core.templateVersion}, the one this run's core applies: the deploy stops, so an older template never replaces a newer one (nothing was changed). ${why}`,
  ]);
}

export function formatReleaseTemplate(r: ReleaseTemplateCheck): string {
  return r.deployed === null
    ? `OK  release template ${r.templateVersion} (core ${r.coreVersion}): the Container App has no tag saf-template yet; this deploy writes it\n`
    : `OK  release template ${r.templateVersion} (core ${r.coreVersion}): the Container App runs ${r.deployed}, not newer\n`;
}
