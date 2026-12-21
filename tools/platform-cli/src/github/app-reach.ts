import { CheckFailed } from "../pipeline/common.js";
import { githubCoreRepository, githubDeliveryProperty, githubInstanceProperty, githubPlatformConfigRepository, githubRepository, githubWorkflowsRuleset } from "./names.js";
import type { GithubAppRole } from "./names.js";

/**
 * Where the instance's two GitHub Apps may be installed (ADR-0086), judged the same way by `platform github apps create`
 * (which reads an installation's repositories with that App's own token) and by `platform github bootstrap --phase
 * organization` (which reads the organisation's installations with a person's token):
 *
 * - the automation App (administration, contents, workflows and environments write) only on the app and website
 *   repositories provisioning manages: never on {prefix}-platform-config, never on {prefix}-core, so never on all
 *   repositories. On those two it could change or delete the rulesets and environments that protect them, and move a
 *   release tag of core that every platform credential accepts. Until the first app repository it needs no installation:
 *   nothing calls it before the provisioning workflow (US16.12);
 * - the portal App on {prefix}-platform-config and the app repositories it serves, never on core, where it calls
 *   nothing. With scm.github.repositoryAccess all it may be on all repositories; its writes are held to repositories
 *   marked saf-instance={prefix} by the portal itself (portal/api/src/github/instance-mark.ts).
 */

export interface InstallationReach {
  /** GitHub's repository_selection: all or selected. */
  selection: string;
  /** The selected repositories' names, when they could be read; undefined when not (GitHub refuses that list to a person's token, GH-36). */
  repositories?: readonly string[];
  /** Where an owner changes the installation's repository access on GitHub. */
  settingsUrl: string;
}

export interface ReachVerdict {
  status: "ok" | "warn" | "blocked";
  detail: string;
}

/** The platform repositories an installation reaches that the automation App may never reach: all of them for all. */
export function forbiddenForAutomation(prefix: string, inst: InstallationReach): string[] {
  const forbidden = [githubPlatformConfigRepository(prefix), githubCoreRepository(prefix)];
  if (inst.selection !== "selected") return forbidden;
  const lower = new Set((inst.repositories ?? []).map((r) => r.toLowerCase()));
  return forbidden.filter((r) => lower.has(r.toLowerCase()));
}

const selectedRepositories = (n: number): string => `${n} selected ${n === 1 ? "repository" : "repositories"}`;

/**
 * The slug of `name` when it names one of the instance's app or website repositories: {prefix}-{slug} as
 * githubRepository makes it for a valid slug, GitHub's names compared case aside. Undefined for every other repository:
 * {prefix}-core, {prefix}-platform-config and the organisation's other work.
 */
export function appRepositorySlug(prefix: string, name: string): string | undefined {
  const lower = name.toLowerCase();
  if (!lower.startsWith(`${prefix}-`)) return undefined;
  const slug = lower.slice(prefix.length + 1);
  try {
    return githubRepository(prefix, slug) === lower ? slug : undefined;
  } catch (e) {
    if (e instanceof CheckFailed) return undefined;
    throw e;
  }
}

/**
 * What the caller read of the selected repositories' mark saf-delivery={prefix}: those not marked, or why the marks
 * couldn't be read (`unread`).
 */
export type DeliveryMarks = readonly string[] | { unread: string };

/**
 * The automation App's installation: blocked when it reaches platform-config or core (or all repositories), ok when it
 * isn't installed or holds app repositories only, warn when its selected repositories couldn't be read, when some of
 * them (`marks`, as the caller read the organisation's properties) aren't marked saf-delivery={prefix}, so the
 * organisation ruleset {prefix}-workflows doesn't keep their workflow files (ADR-0090 section 5), or when their marks
 * couldn't be read: never ok on marks it didn't see.
 */
export function automationReach(prefix: string, org: string, inst: InstallationReach | null, marks: DeliveryMarks = []): ReachVerdict {
  const config = githubPlatformConfigRepository(prefix);
  const core = githubCoreRepository(prefix);
  if (!inst) {
    return { status: "ok", detail: `not installed: nothing calls it before the provisioning workflow (US16.12), and it is installed on the app repositories only, never on ${config} or ${core} (ADR-0086)` };
  }
  const why = `with administration, contents, workflows and environments write it could change or delete the rulesets and environments that protect them, and move a release tag of ${core} that every platform credential accepts`;
  if (inst.selection !== "selected") {
    return {
      status: "blocked",
      detail: `installed on all repositories of ${org}, ${config} and ${core} among them: ${why}. An organisation owner uninstalls it, or switches it to Only select repositories with the app repositories only (${inst.settingsUrl}, Repository access); never ${config} or ${core} (ADR-0086)`,
    };
  }
  if (inst.repositories === undefined) {
    return {
      status: "warn",
      detail: `installed on selected repositories that your token can't list (GitHub answers that list to a GitHub App's own token only): look at ${inst.settingsUrl} that neither ${config} nor ${core} is among them (ADR-0086)`,
    };
  }
  const hits = forbiddenForAutomation(prefix, inst);
  if (hits.length) {
    return {
      status: "blocked",
      detail: `installed on ${hits.join(" and ")}: ${why}. An organisation owner removes ${hits.length === 1 ? "it" : "them"} from the installation (${inst.settingsUrl}, Repository access), or uninstalls the App while it holds no app repository (ADR-0086)`,
    };
  }
  const mark = `${githubDeliveryProperty()}=${prefix}`;
  if (!Array.isArray(marks)) {
    const n = inst.repositories.length;
    return {
      status: "warn",
      detail: `${selectedRepositories(n)}, neither ${config} nor ${core}, but ${n === 1 ? "its" : "their"} mark ${mark} couldn't be read (${(marks as { unread: string }).unread}), so this row can't say whether the organisation ruleset ${githubWorkflowsRuleset(prefix)} keeps ${n === 1 ? "its" : "their"} workflow files (ADR-0090 section 5): run the phase again, or look at each repository's Custom properties`,
    };
  }
  const unmarked = marks as readonly string[];
  if (unmarked.length) {
    return {
      status: "warn",
      detail: `${selectedRepositories(inst.repositories.length)}, neither ${config} nor ${core}, but ${unmarked.join(", ")} ${unmarked.length === 1 ? "isn't" : "aren't"} marked ${mark}, so the organisation ruleset ${githubWorkflowsRuleset(prefix)} doesn't keep ${unmarked.length === 1 ? "its" : "their"} workflow files (ADR-0090 section 5). An organisation owner removes from the installation what isn't an app or website repository of the instance (${inst.settingsUrl}, Repository access), and sets ${mark} on one that is (its settings, Custom properties; ADR-0086)`,
    };
  }
  return { status: "ok", detail: `${selectedRepositories(inst.repositories.length)}, neither ${config} nor ${core} (ADR-0086)` };
}

/**
 * The portal App's installation: ok on platform-config and app repositories, warn when it is missing (while the App
 * exists), lacks platform-config, holds core, or reaches all repositories although scm.github.repositoryAccess is
 * selected. Never blocked: the portal holds its writes to the instance's marked repositories itself.
 */
export function portalReach(prefix: string, org: string, inst: InstallationReach | null, exists: boolean, repositoryAccess: "selected" | "all"): ReachVerdict {
  const config = githubPlatformConfigRepository(prefix);
  const core = githubCoreRepository(prefix);
  const mark = `${githubInstanceProperty()}=${prefix}`;
  if (!inst) {
    if (!exists) return { status: "ok", detail: "no App yet: instance.sh github-apps creates it" };
    return { status: "warn", detail: `not installed: the portal can't read ${config}. An organisation owner installs it on ${config} (Only select repositories) from the App's page (ADR-0086)` };
  }
  if (inst.selection !== "selected") {
    if (repositoryAccess === "all") return { status: "ok", detail: `all repositories (scm.github.repositoryAccess all); the portal writes only to repositories marked ${mark} (ADR-0086)` };
    return {
      status: "warn",
      detail: `installed on all repositories of ${org} while scm.github.repositoryAccess is selected: it reaches ${core} and the organisation's other repositories. The portal writes only to repositories marked ${mark}, but an organisation owner narrows it to ${config} and the app repositories (${inst.settingsUrl}, Repository access; ADR-0086)`,
    };
  }
  if (inst.repositories === undefined) {
    return { status: "ok", detail: `selected repositories (your token can't list them): ${config} and the app repositories, never ${core} (ADR-0086)` };
  }
  const has = (name: string): boolean => inst.repositories!.some((r) => r.toLowerCase() === name.toLowerCase());
  const problems: string[] = [];
  if (!has(config)) problems.push(`${config} is not among its repositories, so the portal can't read its configuration: an organisation owner adds it`);
  if (has(core)) problems.push(`${core} is among its repositories, where the portal calls nothing: an organisation owner removes it`);
  if (problems.length) return { status: "warn", detail: `${problems.join("; ")} (${inst.settingsUrl}, Repository access; ADR-0086)` };
  return { status: "ok", detail: `${selectedRepositories(inst.repositories.length)}, ${config} among them, not ${core} (ADR-0086)` };
}

/** Each role's verdict. */
export function appReach(
  role: GithubAppRole,
  prefix: string,
  org: string,
  inst: InstallationReach | null,
  exists: boolean,
  repositoryAccess: "selected" | "all",
  marks: DeliveryMarks = [],
): ReachVerdict {
  return role === "automation" ? automationReach(prefix, org, inst, marks) : portalReach(prefix, org, inst, exists, repositoryAccess);
}
