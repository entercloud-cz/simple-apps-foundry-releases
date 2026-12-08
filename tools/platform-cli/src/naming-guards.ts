import { PLATFORM_ENVIRONMENT } from "./hosts-apps.js";
import type { AzureNames } from "./hosts-apps.js";
import { CheckFailed } from "./pipeline/common.js";

export { PLATFORM_ENVIRONMENT };

/**
 * naming.bicep's input guards and length limit, shared by its TypeScript ports in the CLI
 * (provisioning/names.ts, github/names.ts). Invalid input throws CheckFailed with a `naming:` message,
 * as naming.bicep's fail() stops a deployment.
 */

const SHORT_TOKEN_RE = /^[a-z][a-z0-9]*$/;

/**
 * The words an environment name, an environment's `azureNames.token` and `naming.prefix` must not be (ADR-0084 section 4):
 * the segments of eight characters or fewer next to the prefix, the environment or the token in naming.bicep's name
 * patterns. Never `saf`, `prod` or `nonprod`; the environment named `platform` is the one exception. infra/tests/check-naming.py
 * derives the list and keeps this copy, the schema's `$defs.refusedWords` and the other port's equal
 * (`python3 infra/tests/check-naming.py --print-refused`). The naming functions don't refuse them (naming.bicep's `e()`
 * and `p()` don't either: every existing environment keeps its names); validation does.
 */
export const REFUSED_NAME_WORDS: readonly string[] = [
  "ado", "afd", "ag", "alert", "app", "apps", "audit", "auth", "bvault", "c01",
  "c02", "c03", "c04", "c05", "c06", "c07", "c08", "c09", "c10", "c11",
  "c12", "c13", "c14", "c15", "c16", "c17", "c18", "c19", "c20", "c21",
  "c22", "c23", "c24", "c25", "c26", "c27", "c28", "c29", "c30", "c31",
  "c32", "c33", "c34", "c35", "c36", "c37", "c38", "c39", "c40", "c41",
  "c42", "c43", "c44", "c45", "c46", "c47", "c48", "c49", "c50", "c51",
  "c52", "c53", "c54", "c55", "c56", "c57", "c58", "c59", "c60", "c61",
  "c62", "c63", "c64", "c65", "c66", "c67", "c68", "c69", "c70", "c71",
  "c72", "c73", "c74", "c75", "c76", "c77", "c78", "c79", "c80", "c81",
  "c82", "c83", "c84", "c85", "c86", "c87", "c88", "c89", "c90", "c91",
  "c92", "c93", "c94", "c95", "c96", "c97", "c98", "c99", "ca", "cae",
  "caj", "cli", "core", "cr", "dbinit", "demo", "deploy", "diag", "dns", "entra",
  "ext", "fde", "gha", "github", "http5xx", "hyb", "id", "int", "kv", "kvset",
  "latency", "lock", "log", "ng", "nsg", "peer", "pep", "pgsql", "pip", "plan",
  "platform", "portal", "recov", "replicas", "restarts", "rg", "run", "secp", "snet", "sql",
  "to", "vnet", "waf",
];

/** Whether a word is refused as an environment name, a token or a prefix. */
export const isRefusedNameWord = (word: string): boolean => REFUSED_NAME_WORDS.includes(word);

export function shortToken(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && SHORT_TOKEN_RE.test(value);
}

/** naming.bicep isSlug: 3-20 characters, a-z0-9 and single inner hyphens, not reserved. */
export function isSlug(value: string): boolean {
  const shape = value.length >= 3 && value.length <= 20 && /^[a-z][a-z0-9-]*$/.test(value);
  const hyphens = !value.endsWith("-") && !value.includes("--");
  const reserved = ["platform", "portal"].includes(value) || value.includes("microsoft") || value.includes("windows");
  return shape && hyphens && !reserved;
}

export function namePrefix(prefix: string): string {
  if (!shortToken(prefix, 2, 8)) throw new CheckFailed([`naming: invalid instance prefix "${prefix.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).`]);
  return prefix;
}

export function nameEnv(env: string): string {
  if (!shortToken(env, 2, 8)) throw new CheckFailed([`naming: invalid environment name "${env.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).`]);
  return env;
}

export function nameSlug(slug: string): string {
  if (!isSlug(slug)) throw new CheckFailed([`naming: invalid app slug "${slug.slice(0, 40)}" (3-20 characters, ^[a-z](-?[a-z0-9])+$, not platform/portal, no microsoft/windows, ADR-0020).`]);
  return slug;
}

export function nameJobKey(jobKey: string): string {
  if (!shortToken(jobKey, 2, 6)) throw new CheckFailed([`naming: invalid job key "${jobKey.slice(0, 20)}" (2-6 characters, ^[a-z][a-z0-9]{1,5}$, ADR-0020).`]);
  return jobKey;
}

export function nameFit(limit: number, name: string): string {
  if (name.length > limit) throw new CheckFailed([`naming: "${name}" is ${name.length} characters, limit ${limit}.`]);
  return name;
}

/**
 * An environment's naming input (naming.bicep `environmentNaming`, ADR-0084), validated: the convention and the role are
 * known, the token has the shape of an environment name, and the platform environment is not legacy. A plain string is a
 * legacy environment's name, which is what a caller that has only a name means (every environment was legacy before
 * ADR-0084). It is never `platform`: the platform environment is never legacy, so a string `platform`, or a legacy token
 * `platform`, would silently give it the wrong names, and throws. A caller that has the environment passes
 * `azureNamesOf(env)`.
 */
export function nameNaming(input: AzureNames | string): AzureNames {
  const n: AzureNames = typeof input === "string" ? { convention: "legacy", role: "apps", token: input } : input;
  if (n.convention !== "legacy" && n.convention !== "role") throw new CheckFailed([`naming: unknown naming convention "${String(n.convention).slice(0, 20)}" (legacy or role, ADR-0084).`]);
  if (n.role !== "platform" && n.role !== "apps") throw new CheckFailed([`naming: unknown environment role "${String(n.role).slice(0, 20)}" (platform or apps, ADR-0084).`]);
  if (n.convention === "legacy" && (n.role === "platform" || n.token === PLATFORM_ENVIRONMENT)) {
    throw new CheckFailed([`naming: the platform environment is never in the legacy convention (ADR-0084 section 2): pass its naming input (azureNamesOf(env)), not the name "${PLATFORM_ENVIRONMENT}".`]);
  }
  if (n.convention === "legacy") nameEnv(n.token);
  else if (!shortToken(n.token, 2, 8)) throw new CheckFailed([`naming: invalid environment token "${n.token.slice(0, 20)}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0084).`]);
  return n;
}

/** {role}-{token} of the role convention, the token alone of the legacy one: what replaces {env} in a hyphenated name (R1). */
export const nameRoleSegment = (n: AzureNames): string => (n.convention === "role" ? `${n.role}-${n.token}` : n.token);
/** {role}{token} without the hyphen, for the alphanumeric names (R1). */
export const nameRoleJoined = (n: AzureNames): string => (n.convention === "role" ? `${n.role}${n.token}` : n.token);
