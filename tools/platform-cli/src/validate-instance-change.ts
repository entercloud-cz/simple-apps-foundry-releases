import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostsApps, tryAzureNamesOf } from "./hosts-apps.js";
import type { AzureNamesSetting } from "./hosts-apps.js";
import { isRefusedNameWord } from "./naming-guards.js";
import { changedNetworkFields } from "./network-change.js";
import { schemaDir } from "./schema.js";
import type { ParsedYaml } from "./schema.js";
import { lineAt, pathOf } from "./validate-app.js";
import type { Finding } from "./validate-app.js";

/**
 * Two rules of `platform validate instance` beyond the file itself (ADR-0027 amendment 2026-11-12):
 *
 * - Warnings (never fail the run): `observability.logRetentionDays` shorter than
 *   `lifecycle.unusedAfterDaysWithoutRequests`. The Lifecycle tab looks for an app's requests in the
 *   environment workspaces (ADR-0054); with shorter logs an unused app can never show as unused.
 *   checkId log-retention-lifecycle (explanations.ts INSTANCE_CHECK_IDS). And
 *   `decommission.allowImmediateWithProduction` true (ADR-0056 amendment 2026-11-21): apps with
 *   production may be deleted immediately, which is for developing the platform, never for a
 *   production deployment. checkId decommission-immediate-with-production. And `naming.prefix` one of the refused
 *   words (ADR-0084 section 4): a running instance keeps its prefix, so it only warns; onboarding refuses a new one.
 *   checkId prefix-refused-word.
 * - With `--base` (the target branch of a pull request): the network fields of an environment that an
 *   app uses never change (network-change.ts). checkId environment-network-in-use.
 * - With `--base`, an environment's names in Azure (ADR-0084 section 2): an environment added by the change is in
 *   the role convention (environment-naming-new-role); the convention, the token and the role of the names never
 *   change (environment-naming-fixed), except that an environment that was never bootstrapped may go from legacy
 *   to role, which validation can't see (it can't see Azure) and so only warns about (environment-naming-legacy-to-role).
 */

let schema: unknown;
/** A default of config/schema/instance.schema.json by JSON pointer below the root (the dist copy). */
function schemaDefault(pointer: string): unknown {
  schema ??= JSON.parse(readFileSync(join(schemaDir(), "instance.schema.json"), "utf8")) as unknown;
  let node = schema as Record<string, unknown> | undefined;
  for (const part of pointer.split("/")) node = node?.[part] as Record<string, unknown> | undefined;
  return node?.default;
}

export interface InstanceWarningView {
  naming?: { prefix?: string };
  observability?: { logRetentionDays?: number };
  lifecycle?: { unusedAfterDaysWithoutRequests?: number };
  decommission?: { allowImmediateWithProduction?: boolean };
}

/** What `platform validate instance` reports without failing. */
export function instanceWarnings(inst: InstanceWarningView, parsed?: ParsedYaml): Finding[] {
  const out: Finding[] = [];
  const retention = inst.observability?.logRetentionDays ?? (schemaDefault("properties/observability/properties/logRetentionDays") as number);
  const unused = inst.lifecycle?.unusedAfterDaysWithoutRequests ?? (schemaDefault("properties/lifecycle/properties/unusedAfterDaysWithoutRequests") as number);
  if (typeof retention === "number" && typeof unused === "number" && retention < unused) {
    const segs = inst.observability?.logRetentionDays !== undefined ? ["observability", "logRetentionDays"] : ["lifecycle", "unusedAfterDaysWithoutRequests"];
    const line = lineAt(parsed, segs);
    out.push({
      path: pathOf(segs),
      message: `the platform's logs are kept ${retention} days (observability.logRetentionDays), but an app counts as unused only after ${unused} days without requests (lifecycle.unusedAfterDaysWithoutRequests): the Lifecycle tab can never show an unused app. Keep the logs at least ${unused} days.`,
      checkId: "log-retention-lifecycle",
      ...(line !== undefined ? { line } : {}),
    });
  }
  // ADR-0084 section 4: only a warning, because an existing prefix is in the names of everything in Azure and can't change;
  // onboarding (the plan, the facts, B01's status before the first bootstrap) refuses a new one.
  const prefix = inst.naming?.prefix;
  if (typeof prefix === "string" && isRefusedNameWord(prefix)) {
    const segs = ["naming", "prefix"];
    const line = lineAt(parsed, segs);
    out.push({
      path: pathOf(segs),
      message: `"${prefix.slice(0, 20)}" is a word that the names of Azure resources already contain (a type such as rg or kv, a role, a network mode or a name such as portal), so it shouldn't be the instance prefix (ADR-0084 section 4). A running instance keeps its prefix, which is why this only warns; a new instance must choose another, such as the short name of the company: onboarding refuses it before the first bootstrap.`,
      checkId: "prefix-refused-word",
      ...(line !== undefined ? { line } : {}),
    });
  }
  if (inst.decommission?.allowImmediateWithProduction === true) {
    const segs = ["decommission", "allowImmediateWithProduction"];
    const line = lineAt(parsed, segs);
    out.push({
      path: pathOf(segs),
      message:
        "apps with production may be deleted immediately (decommission.allowImmediateWithProduction): this is for developing the platform, not for a production deployment. A merged decommission request with immediate: true then deletes an app's production data and users within the next provisioning runs, without a grace period, and nothing can be cancelled. Set it to false (or remove it) on an instance that runs apps people rely on.",
      checkId: "decommission-immediate-with-production",
      ...(line !== undefined ? { line } : {}),
    });
  }
  return out;
}

export interface EnvironmentNetworkView {
  environments: { name: string; hub?: unknown; networkModes?: object | null; azureNames?: AzureNamesSetting }[];
}

/**
 * Against the base version: an environment that `inUse` names keeps every network field. The
 * environment is matched by name; one that is new or gone isn't compared.
 */
export function instanceChangeChecks(base: EnvironmentNetworkView, head: EnvironmentNetworkView, inUse: ReadonlySet<string>, parsed?: ParsedYaml): Finding[] {
  const out: Finding[] = namingChange(base, head, parsed).errors;
  const before = new Map(base.environments.map((e) => [e.name, e]));
  head.environments.forEach((env, i) => {
    const old = before.get(env.name);
    if (!old || !inUse.has(env.name)) return;
    const changed = changedNetworkFields(old, env);
    if (changed.length === 0) return;
    const first = changed[0]!.path.split(".");
    const segs = ["environments", i, ...first];
    const line = lineAt(parsed, segs);
    out.push({
      path: pathOf(["environments", i]),
      message: `${changed.map((f) => f.path).join(", ")} of environment ${env.name} changed, but apps run in ${env.name}: the network of an environment with apps doesn't change (their Container Apps, private endpoints and firewall rules depend on it). Keep the values of the target branch.`,
      checkId: "environment-network-in-use",
      ...(line !== undefined ? { line } : {}),
    });
  });
  return out;
}

/** What `platform validate instance --base` warns about in the change (ADR-0084 section 2): never fails the run. */
export function instanceChangeWarnings(base: EnvironmentNetworkView, head: EnvironmentNetworkView, parsed?: ParsedYaml): Finding[] {
  return namingChange(base, head, parsed).warnings;
}

/**
 * The names in Azure of the environments, against the base (ADR-0084 section 2). Environments are matched by name; one
 * that is gone isn't compared. The effective naming input is read as the names read it (azureNamesOf: a missing
 * azureNames is the legacy convention, whose token is the environment's name).
 */
function namingChange(base: EnvironmentNetworkView, head: EnvironmentNetworkView, parsed?: ParsedYaml): { errors: Finding[]; warnings: Finding[] } {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const before = new Map(base.environments.map((e) => [e.name, e]));
  const report = (to: Finding[], segs: (string | number)[], message: string, checkId: string): void => {
    const line = lineAt(parsed, segs);
    to.push({ path: pathOf(segs), message, checkId, ...(line !== undefined ? { line } : {}) });
  };
  head.environments.forEach((env, i) => {
    const old = before.get(env.name);
    const at = env.azureNames === undefined ? ["environments", i] : ["environments", i, "azureNames"];
    if (!old) {
      if (env.azureNames?.convention !== "role") {
        report(errors, at, `environment ${env.name} is new, so its names in Azure follow the role convention: write azureNames: { convention: role, token: ... } (ADR-0084 section 2). Only an environment that existed before that release keeps the legacy convention.`, "environment-naming-new-role");
      }
      return;
    }
    // The role is read from the modes, so a change of it is found even where the names refuse the head (named platform, with modes).
    if (hostsApps(old) !== hostsApps(env)) {
      const hosts = (e: { networkModes?: object | null }): string => (hostsApps(e) ? "hosts apps (role apps)" : "hosts no app (role platform)");
      report(errors, ["environments", i, "networkModes"], `environment ${env.name} ${hosts(old)} on the target branch and ${hosts(env)} now, but the role is part of its names in Azure and never changes (ADR-0084 section 2). Keep its network modes as they are there.`, "environment-naming-fixed");
      return;
    }
    const was = tryAzureNamesOf(old);
    const now = tryAzureNamesOf(env);
    if (was === undefined || now === undefined) return; // an environment the names refuse has its own finding
    if (was.convention === "legacy" && now.convention === "role") {
      report(
        warnings,
        at,
        `environment ${env.name} goes from the legacy convention to the role convention: every name of the environment in Azure changes (rg-{prefix}-platform-${was.token} becomes rg-{prefix}-${now.role}-${now.token}, and so on). That is only right while the environment was never bootstrapped, which this check can't see; with a bootstrap record (bootstrap-{prefix}-${was.token}) the bootstrap and the platform pipeline refuse it (ADR-0084 section 2).`,
        "environment-naming-legacy-to-role",
      );
    } else if (was.convention !== now.convention || was.token !== now.token) {
      report(
        errors,
        at,
        `the names of environment ${env.name} in Azure changed: ${was.convention === "role" ? `convention role, token ${was.token}` : "convention legacy"} on the target branch, ${now.convention === "role" ? `convention role, token ${now.token}` : "convention legacy"} now. The convention and the token never change (ADR-0084 section 2). Keep the values of the target branch.`,
        "environment-naming-fixed",
      );
    }
  });
  return { errors, warnings };
}
