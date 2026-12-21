import { CheckFailed, MiB, isObject, own, readJson } from "../pipeline/common.js";
import { INSTALLATION_STATES, formatBudget, formatInstallation } from "./units.js";
import type { GithubPlan } from "./units.js";

/**
 * `platform provisioning github-report --units <units.json>` (ADR-0090 section 16, US16.12): the section of the run's
 * report (scripts/provisioning/report.sh, summary.md) about GitHub's write budget: what the run admitted, what the last
 * hour's runs used, and how many apps wait for the budget, from when the hour allows them at the earliest; a later run
 * (the portal's follow-up run, ADR-0081 section 8) takes them. The lines are the plan's own (formatGithub), so the
 * report and the job decide's log say the same.
 *
 * When the plan's read of the automation App's installation held the unit github (`github.installation` none or
 * forbidden, ADR-0090 section 6), a second section says why and what an organisation owner does; report.sh fails the run
 * on forbidden (ADR-0086 section 3).
 *
 * A plan without `github` (an Azure DevOps instance) has no such section: the command prints nothing. A `github` that
 * isn't a plan's fails, as report.sh's other reads of units.json do.
 */
export function githubReport(unitsFile: string): string {
  const doc = readJson(unitsFile, 64 * MiB, "--units");
  if (!isObject(doc)) throw new CheckFailed(["--units is not a plan of platform provisioning plan-units."]);
  const github = own(doc, "github");
  if (github === undefined || github === null) return "";
  if (!isGithubPlan(github)) throw new CheckFailed(["--units has a github block without the budget plan-units writes (github.budget)."]);
  const list = (lines: string[]): string => lines.map((l) => `- ${l.replace(/[^A-Za-z0-9.,:;()'_ /+-]/g, "")}`).join("\n");
  const installation = formatInstallation(github);
  return `\n### GitHub's write budget\n\n${list(formatBudget(github))}\n${installation.length ? `\n### The automation App's installation\n\n${list(installation)}\n` : ""}`;
}

function isGithubPlan(v: unknown): v is GithubPlan {
  if (!isObject(v)) return false;
  const b = own(v, "budget");
  if (!isObject(b)) return false;
  const apps = own(b, "apps");
  const num = (x: unknown): boolean => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  const from = own(b, "from");
  const installation = own(v, "installation");
  return (
    (installation === undefined ||
      (isObject(installation) &&
        (INSTALLATION_STATES as readonly unknown[]).includes(own(installation, "state")) &&
        typeof own(installation, "detail") === "string" &&
        num(own(installation, "held")))) &&
    ["limit", "used", "admitted", "waitingWrites"].every((k) => num(own(b, k))) &&
    isObject(apps) &&
    num(own(apps, "admitted")) &&
    num(own(apps, "waiting")) &&
    (from === null || typeof from === "string") &&
    Array.isArray(own(b, "runs")) &&
    (own(b, "runs") as unknown[]).every((r) => isObject(r) && num(own(r, "id")) && num(own(r, "admitted")) && typeof own(r, "counted") === "string" && typeof own(r, "reason") === "string") &&
    (own(v, "jobs") === undefined || (isObject(own(v, "jobs")) && ["total", "limit", "reserved", "batches", "batchSize"].every((k) => num(own(own(v, "jobs") as Record<string, unknown>, k)))))
  );
}
