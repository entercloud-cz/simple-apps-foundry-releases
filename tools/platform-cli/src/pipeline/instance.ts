import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { azureNamesOf, hostsApps } from "../hosts-apps.js";
import type { AzureNames } from "../hosts-apps.js";
import { parseYaml } from "../schema.js";
import { CheckFailed, ENV_NAME_RE, KiB, MiB, envVar, exactKeys, isObject, isRunId, loadInstance, own, parseEnvironmentsParam, parseJsonText, parseRunId, readText, slugProblem } from "./common.js";
import type { EnvParam } from "./common.js";
import { isEnvironmentStub } from "./reads.js";

// ------------------------------------------------------------------------------------------
// validate-run
// ------------------------------------------------------------------------------------------

export interface RunSummary {
  slug: string;
  defaultBranch: string;
  /** app (the parameter has no kind) or website (ADR-0080): equal to apps/{slug}/app.yaml's kind. */
  kind: "app" | "website";
  environments: EnvParam[];
  action: "deliver" | "redeploy";
  targetEnvironment: string;
  sourceRunId: number;
  coreRef: string;
}

/**
 * The queue-time parameters: deliver => targetEnvironment none and sourceRunId 0; redeploy =>
 * targetEnvironment one of the run's environments and sourceRunId > 0. sourceRunId is a `number`
 * template parameter; a string of digits is accepted too.
 * TODO(verify): convertToJson(parameters) renders a number parameter as a JSON number.
 */
export function actionProblems(params: Record<string, unknown>, envs: EnvParam[]): { problems: string[]; action: RunSummary["action"]; target: string; sourceRunId: number } {
  const problems: string[] = [];
  const action = own(params, "action");
  const target = own(params, "targetEnvironment");
  const rawRun = own(params, "sourceRunId");
  if (action !== "deliver" && action !== "redeploy") problems.push('parameters.action must be "deliver" or "redeploy".');
  if (typeof target !== "string" || !(target === "none" || ENV_NAME_RE.test(target))) problems.push('parameters.targetEnvironment must be "none" or an environment name.');
  // 0 (none) or a run ID; GitHub's run IDs are above 2^31 (ADR-0081 section 9).
  const sourceRunId = rawRun === 0 || rawRun === "0" ? 0 : typeof rawRun === "number" ? (isRunId(rawRun) ? rawRun : NaN) : (parseRunId(rawRun) ?? NaN);
  if (!Number.isSafeInteger(sourceRunId)) problems.push("parameters.sourceRunId must be a run id (a whole number, 0 for none).");
  if (!problems.length) {
    if (action === "deliver") {
      if (target !== "none") problems.push(`parameters: action deliver takes no targetEnvironment (got "${String(target)}"); use action redeploy to deploy an earlier run.`);
      if (sourceRunId !== 0) problems.push("parameters: action deliver takes no sourceRunId (must be 0).");
    } else {
      if (target === "none") problems.push("parameters: action redeploy needs a targetEnvironment.");
      else if (!envs.some((e) => e.name === target)) problems.push(`parameters: targetEnvironment "${String(target)}" is not one of this pipeline's environments (${envs.map((e) => e.name).join(", ")}).`);
      if (sourceRunId === 0) problems.push("parameters: action redeploy needs a sourceRunId (the run whose build is deployed).");
    }
  }
  return { problems, action: action === "redeploy" ? "redeploy" : "deliver", target: typeof target === "string" ? target : "none", sourceRunId: Number.isSafeInteger(sourceRunId) ? sourceRunId : 0 };
}

/**
 * Checks the template parameters (env SAF_PARAMS_JSON) against instance.yaml and the core ref the
 * run resolved (env RESOURCES_REPOSITORIES_CORE_REF).
 */
export function validateRun(args: { instance: string }, env: NodeJS.ProcessEnv): RunSummary {
  const instance = loadInstance(args.instance, "validate-run");
  const raw = envVar("SAF_PARAMS_JSON", env);
  if (raw.length > 64 * KiB) throw new CheckFailed(["SAF_PARAMS_JSON is larger than 64 KiB."]);
  const params = parseJsonText(raw, "SAF_PARAMS_JSON");
  if (!isObject(params)) throw new CheckFailed(["SAF_PARAMS_JSON must be a JSON object { app, environments }."]);
  const problems: string[] = exactKeys(params, ["app", "environments", "action", "targetEnvironment", "sourceRunId"], "parameters");

  const app = own(params, "app");
  let slug = "";
  let defaultBranch = "";
  let kind: RunSummary["kind"] = "app";
  if (!isObject(app)) problems.push("parameters.app must be an object { slug, defaultBranch[, kind] }.");
  else {
    // ADR-0080: `kind` only for a website (platform generate writes it only then). A website builds nothing (amended
    // 2026-11-30): a delivery.yml that still names a build is refused here, at run time, never at compile time (a template
    // error would drop the repository trigger, WEB-11).
    if (Object.hasOwn(app, "build")) problems.push("parameters.app.build: a website publishes the plain files of public/ and builds nothing; run `platform generate` in platform-config to write delivery.yml without it.");
    const keys = ["slug", "defaultBranch", ...(Object.hasOwn(app, "kind") ? ["kind"] : []), ...(Object.hasOwn(app, "build") ? ["build"] : [])];
    problems.push(...exactKeys(app, keys, "parameters.app"));
    const k = own(app, "kind");
    if (k !== undefined && k !== "app" && k !== "website") problems.push('parameters.app.kind must be "app" or "website".');
    else if (k === "website") kind = "website";
    const s = own(app, "slug");
    const sp = slugProblem(s, "parameters.app.slug");
    if (sp) problems.push(sp);
    else slug = s as string;
    const b = own(app, "defaultBranch");
    if (typeof b !== "string" || !/^refs\/heads\/[^\s\x00-\x1f\x7f]+$/u.test(b)) {
      problems.push('parameters.app.defaultBranch must be a branch ref starting with "refs/heads/".');
    } else defaultBranch = b;
  }

  let envs: EnvParam[] = [];
  try {
    envs = parseEnvironmentsParam(own(params, "environments"), "parameters.environments", { capacity: true });
  } catch (e) {
    if (e instanceof CheckFailed) problems.push(...e.problems);
    else throw e;
  }
  for (const e of envs) {
    const match = instance.environments.find((i) => i.name === e.name);
    if (!match) {
      problems.push(`parameters.environments: "${e.name}" is not an environment of this instance (${instance.environments.map((i) => i.name).join(", ")}).`);
      continue;
    }
    // A GitHub app's view holds an environment that isn't the app's by its name and kind only (ADR-0090 section 8 as
    // amended 2026-12-10): no run delivers there.
    if (isEnvironmentStub(match)) {
      problems.push(`parameters.environments: "${e.name}" is not an environment of this app: instance.yaml holds only its name and kind (the view of a GitHub instance carries the platform data of the app's own environments only, ADR-0090 section 8 as amended 2026-12-10).`);
      continue;
    }
    if (match.kind !== e.kind) problems.push(`parameters.environments: "${e.name}" has kind "${e.kind}", instance.yaml says "${match.kind}".`);
    // The platform environment (ADR-0084 section 1) hosts no app: nothing is delivered there, so no run names it.
    if (!hostsApps(match)) problems.push(`parameters.environments: "${e.name}" hosts no app (it is the platform environment, which offers no network mode); an app is delivered to an environment that does.`);
    // A website promotes nothing (ADR-0080 amended 2026-11-29): its one environment is published directly.
    const pf = kind === "website" ? "" : (match.promoteFrom ?? "");
    if (pf !== e.promoteFrom) problems.push(`parameters.environments: "${e.name}" has promoteFrom "${e.promoteFrom}", ${kind === "website" ? "but a website promotes nothing (promoteFrom '')" : `instance.yaml says "${pf}"`}.`);
  }
  if (kind === "website" && envs.length !== 1) problems.push(`parameters.environments: a website is published in exactly one environment (got ${envs.length}).`);
  problems.push(...promotionProblems(envs));

  const coreRef = env.RESOURCES_REPOSITORIES_CORE_REF ?? "";
  const expected = `refs/tags/${instance.coreVersion}`;
  if (!coreRef) problems.push("environment variable RESOURCES_REPOSITORIES_CORE_REF is not set.");
  else if (coreRef !== expected) problems.push(`the core repository resolved to "${coreRef}", but instance.yaml pins coreVersion ${instance.coreVersion} (expected ${expected}).`);

  const act = actionProblems(params, envs);
  problems.push(...act.problems);
  if (slug) problems.push(...kindProblems(args.instance, slug, kind));

  if (problems.length) throw new CheckFailed(problems);
  return { slug, defaultBranch, kind, environments: envs, action: act.action, targetEnvironment: act.target, sourceRunId: act.sourceRunId, coreRef };
}

/**
 * ADR-0080: the run's kind is the kind of apps/{slug}/app.yaml next to instance.yaml in platform-config, so
 * a delivery.yml can't run a website's stages for an app or an app's for a website. A pipeline without
 * the app definition beside instance.yaml (a test layout) is checked only when it says website.
 */
export function kindProblems(instancePath: string, slug: string, kind: RunSummary["kind"]): string[] {
  const file = join(dirname(instancePath), "apps", slug, "app.yaml");
  if (!existsSync(file)) return kind === "website" ? [`parameters.app.kind is website, but platform-config has no apps/${slug}/app.yaml next to instance.yaml.`] : [];
  const parsed = parseYaml(readText(file, 1 * MiB, `apps/${slug}/app.yaml`, { noFollow: true }));
  const data = parsed.data;
  const declared = isObject(data) && own(data, "kind") === "website" ? "website" : "app";
  if (parsed.parseErrors.length) return [`apps/${slug}/app.yaml doesn't parse, so the run's kind can't be checked.`];
  if (declared !== kind) return [`parameters.app.kind is ${kind}, but apps/${slug}/app.yaml is ${declared === "website" ? "a website (kind website)" : "an app"}; run \`platform generate\` in platform-config.`];
  return [];
}

/**
 * Promotion chains inside the run's environment list: promoteFrom names an environment of the
 * list, not the environment itself, and following promoteFrom never loops.
 */
export function promotionProblems(envs: EnvParam[]): string[] {
  const problems: string[] = [];
  const byName = new Map(envs.map((e) => [e.name, e]));
  for (const e of envs) {
    if (e.promoteFrom === "") continue;
    if (e.promoteFrom === e.name) problems.push(`parameters.environments: "${e.name}" cannot promote from itself.`);
    else if (!byName.has(e.promoteFrom)) {
      problems.push(`parameters.environments: "${e.name}" promotes from "${e.promoteFrom}", which is not in this pipeline's environment list.`);
    }
  }
  if (problems.length) return problems;
  const reported = new Set<string>();
  for (const start of envs) {
    const seen: string[] = [];
    let cur: EnvParam | undefined = start;
    while (cur && cur.promoteFrom !== "") {
      if (seen.includes(cur.name)) {
        const loop = seen.slice(seen.indexOf(cur.name));
        const key = [...loop].sort().join(",");
        if (!reported.has(key)) {
          reported.add(key);
          problems.push(`parameters.environments: promoteFrom forms a cycle (${[...loop, cur.name].join(" -> ")}).`);
        }
        break;
      }
      seen.push(cur.name);
      cur = byName.get(cur.promoteFrom);
    }
  }
  return problems;
}

export function formatRunSummary(r: RunSummary): string {
  const what = r.action === "redeploy" ? `redeploy of run ${r.sourceRunId} to ${r.targetEnvironment}` : "deliver";
  return `OK  ${what}: ${r.kind === "website" ? "website" : "app"} ${r.slug} (default branch ${r.defaultBranch}), environments ${r.environments.map((e) => `${e.name}/${e.kind}${e.promoteFrom ? ` (from ${e.promoteFrom})` : ""}`).join(", ")}, core ${r.coreRef}\n`;
}

// ------------------------------------------------------------------------------------------
// instance-env
// ------------------------------------------------------------------------------------------

export interface InstanceEnvOutput {
  prefix: string;
  name: string;
  kind: "prod" | "nonprod";
  subscriptionId: string;
  region: string;
  promoteFrom: string;
  vaultGeneration: number;
  /** instance.yaml coreVersion: the core this run runs (the pipelines check the core ref against it). */
  coreVersion: string;
  /**
   * The environment's naming input (ADR-0084 sections 2 and 3), exactly naming.bicep's `environmentNaming` {convention, role,
   * token}: what the environment's own names take (its group, vaults, registry, Front Door profile, job identity). The token
   * of a legacy environment is its name. It comes from instance.yaml, a platform-owned source (ADR-0029, hard rule 3): a
   * script that names a resource of the environment reads it here, never from the app's repository.
   */
  azureNames: AzureNames;
  /** Whether the environment offers a network mode: false for the platform environment, which hosts no app. */
  hostsApps: boolean;
}

export function instanceEnv(args: { instance: string; env: string }): InstanceEnvOutput {
  const instance = loadInstance(args.instance, "instance-env");
  const e = instance.environments.find((i) => i.name === args.env);
  if (!e) throw new CheckFailed([`instance.yaml has no environment "${args.env}" (${instance.environments.map((i) => i.name).join(", ")}).`]);
  if (isEnvironmentStub(e)) {
    throw new CheckFailed([
      `instance.yaml holds only the name and kind of the environment "${args.env}": it is not an environment of this app, and the view of a GitHub instance carries the platform data of the app's own environments only (ADR-0090 section 8 as amended 2026-12-10).`,
    ]);
  }
  return {
    prefix: instance.naming.prefix,
    name: e.name,
    kind: e.kind,
    subscriptionId: e.subscriptionId,
    region: e.region ?? instance.defaultRegion,
    promoteFrom: e.promoteFrom ?? "",
    vaultGeneration: e.vaultGeneration ?? 0,
    coreVersion: instance.coreVersion,
    azureNames: azureNamesOf(e),
    hostsApps: hostsApps(e),
  };
}

// ------------------------------------------------------------------------------------------
// portal-target
// ------------------------------------------------------------------------------------------

/** Where the deploy report step posts (ADR-0037); '' = not set in instance.yaml. */
export interface PortalTarget {
  clientId: string;
  apiBaseUrl: string;
}

/**
 * portal.clientId and portal.apiBaseUrl from the schema-validated instance.yaml (GUID; https
 * origin without path, query, fragment or trailing slash). The report step skips when either is ''. Its reader
 * portal-target puts both into a GitHub app's view (ADR-0090 section 8), so its deploy events reach the portal too.
 */
export function portalTarget(args: { instance: string }): PortalTarget {
  const instance = loadInstance(args.instance, "portal-target");
  return { clientId: instance.portal?.clientId ?? "", apiBaseUrl: instance.portal?.apiBaseUrl ?? "" };
}

export function formatPortalTarget(t: PortalTarget): string {
  if (t.clientId && t.apiBaseUrl) return `OK  portal API ${t.apiBaseUrl} (audience api://${t.clientId})\n`;
  const missing = [t.clientId ? "" : "portal.clientId", t.apiBaseUrl ? "" : "portal.apiBaseUrl"].filter(Boolean).join(" and ");
  return `SKIP  instance.yaml has no ${missing}: no deploy events for the portal (ADR-0037)\n`;
}
