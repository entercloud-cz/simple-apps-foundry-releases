import { CheckFailed } from "./pipeline/common.js";

/**
 * naming.bicep's input guards and length limit, shared by its TypeScript ports in the CLI
 * (provisioning/names.ts, github/names.ts). Invalid input throws CheckFailed with a `naming:` message,
 * as naming.bicep's fail() stops a deployment.
 */

const SHORT_TOKEN_RE = /^[a-z][a-z0-9]*$/;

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
