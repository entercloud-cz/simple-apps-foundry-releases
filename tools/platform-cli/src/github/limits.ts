import { hostsApps } from "../hosts-apps.js";

/**
 * What a GitHub instance can hold that an Azure DevOps one can (ADR-0090 sections 2 and 4): one definition for the
 * validation that refuses more (`platform validate`, and the portal's settings through the same library) and for the
 * provisioning plan that batches by level (`platform provisioning plan-units`). Browser-safe: no Node imports.
 *
 *   levels        core's provisioning and delivery workflows write each per-environment job four times, one per
 *                 level of the promotion chain (section 2): an environment at level five has no job to run in.
 *   environments  the Entra provisioning identity takes one credential for each environment that hosts apps, and an
 *                 identity holds at most 20 (section 4).
 *
 * Azure DevOps expands one stage per environment when it compiles the pipeline, and its service connections aren't
 * federated credentials of one identity: neither cap applies there.
 */

/** Levels of core's provisioning and delivery workflows (ADR-0090 section 2). */
export const GITHUB_MAX_LEVELS = 4;
/** Federated credentials an identity holds (ADR-0090 section 4): environments that host apps, one each. */
export const GITHUB_MAX_APP_ENVIRONMENTS = 20;

/** The fields of an environment the levels and the cap read. */
export interface LevelEnvironment {
  name: string;
  promoteFrom?: string | undefined;
  networkModes?: object | null | undefined;
}

/**
 * Each environment's level (ADR-0090 section 2): 1 without promoteFrom, the source's level plus one with it. An
 * environment whose chain loops or names no environment has no level (undefined): validation reports those on their
 * own (environmentChecks), and the plan refuses them. The first of two environments with one name counts.
 */
export function environmentLevels(envs: readonly LevelEnvironment[]): Map<string, number | undefined> {
  const byName = new Map<string, LevelEnvironment>();
  for (const e of envs) if (!byName.has(e.name)) byName.set(e.name, e);
  const out = new Map<string, number | undefined>();
  const levelOf = (name: string, seen: Set<string>): number | undefined => {
    if (out.has(name)) return out.get(name);
    const e = byName.get(name);
    if (!e || seen.has(name)) return undefined;
    if (e.promoteFrom === undefined) return 1;
    seen.add(name);
    const from = levelOf(e.promoteFrom, seen);
    return from === undefined ? undefined : from + 1;
  };
  for (const name of byName.keys()) out.set(name, levelOf(name, new Set()));
  return out;
}

/** The chain an environment promotes along, from its build environment ("dev -> test -> prod"). */
export function promotionChain(envs: readonly LevelEnvironment[], name: string): string[] {
  const byName = new Map<string, LevelEnvironment>();
  for (const e of envs) if (!byName.has(e.name)) byName.set(e.name, e);
  const chain: string[] = [];
  for (let cur = byName.get(name); cur && !chain.includes(cur.name); cur = cur.promoteFrom === undefined ? undefined : byName.get(cur.promoteFrom)) chain.unshift(cur.name);
  return chain;
}

/** "1st", "2nd", "21st", "112th". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

export interface GithubLimitFinding {
  /** The environment's index in instance.yaml environments. */
  index: number;
  name: string;
  kind: "level" | "environments";
  message: string;
}

/**
 * What a GitHub instance refuses (ADR-0090 sections 2 and 4), in instance.yaml's order: every environment above level
 * four, and every environment that hosts apps after the 20th. Only for a GitHub instance; the caller decides that.
 */
export function githubLimitFindings(envs: readonly LevelEnvironment[]): GithubLimitFinding[] {
  const out: GithubLimitFinding[] = [];
  const levels = environmentLevels(envs);
  const counted = new Set<string>();
  let hosting = 0;
  envs.forEach((e, index) => {
    const level = levels.get(e.name);
    if (level !== undefined && level > GITHUB_MAX_LEVELS && !counted.has(`level:${e.name}`)) {
      counted.add(`level:${e.name}`);
      out.push({
        index,
        name: e.name,
        kind: "level",
        message: `environment "${e.name}" is at level ${level} of its promotion chain (${promotionChain(envs, e.name).join(" -> ")}). On a GitHub instance provisioning and delivery run at most ${GITHUB_MAX_LEVELS} levels, so an environment at level ${GITHUB_MAX_LEVELS + 1} or more has no job to run in (ADR-0090 section 2). Promote it from an environment nearer the start of the chain.`,
      });
    }
    if (!hostsApps(e) || counted.has(`hosts:${e.name}`)) return;
    counted.add(`hosts:${e.name}`);
    hosting += 1;
    if (hosting > GITHUB_MAX_APP_ENVIRONMENTS) {
      out.push({
        index,
        name: e.name,
        kind: "environments",
        message: `environment "${e.name}" is the ${ordinal(hosting)} environment that hosts apps. On a GitHub instance at most ${GITHUB_MAX_APP_ENVIRONMENTS} environments host apps: the Entra provisioning identity takes one credential for each environment that hosts apps, and an identity holds at most ${GITHUB_MAX_APP_ENVIRONMENTS} (ADR-0090 section 4). Remove an environment, or use an existing one.`,
      });
    }
  });
  return out;
}
