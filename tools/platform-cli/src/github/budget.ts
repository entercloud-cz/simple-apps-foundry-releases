import { existsSync } from "node:fs";
import { join } from "node:path";
import { CheckFailed, MiB, isObject, own, readJson } from "../pipeline/common.js";

/**
 * GitHub's write budget of a provisioning run (ADR-0090 section 16). GitHub allows about 500 content-creating requests
 * an hour and doesn't say which writes count, so every write of the unit `github` counts, and the instance keeps to
 * 450 in any rolling hour. Every provisioning run spends from the same hour, so a run's plan subtracts what the runs of
 * the last hour admitted before it admits its own apps.
 *
 * The runs of the last hour come from GitHub's list of the provisioning workflow's runs (GET /repos/{owner}/{repo}/
 * actions/workflows/{workflow}/runs, per_page 100: `workflow_runs[]` with id, status, run_attempt and updated_at),
 * which bash fetches into <dir>/runs.json. `platform provisioning budget-runs` names the runs whose artifact `units`
 * the plan reads, and bash fills <dir>/<run id>/ for each (the marker contract, which bash follows and never decides):
 *
 *   units.json   the artifact `units` of the run, downloaded, when GitHub lists exactly one: the run's plan, whose
 *                `github.budget.admitted` it read
 *   none         an empty file: GitHub lists no artifact `units` for the run (bash wrote nothing else there)
 *   (nothing)    GitHub lists more than one (one per attempt of a re-run): bash writes neither file, as no one of them
 *                stands for all of the run's writes, so the run counts as below without them (the full budget, unless
 *                it hasn't started)
 *
 * plan-units reads them (--last-hour <dir>, --run-id <this run>, --run-attempt <its attempt>). The CLI never calls the
 * Actions API (ADR-0088). A list that names this run at another attempt than --run-attempt is refused: an earlier
 * attempt read it (a job re-run alone, "Re-run failed jobs"), and the last hour's writes since are not in it.
 *
 * A run counts while its writes can still be in GitHub's hour: one that isn't completed (its writes may still come),
 * or one completed less than an hour ago. Its writes release an hour after it completed (updated_at), or an hour from
 * now for one still running: a run's writes all happen before it completes, so that is never early. What a counted run
 * spends is read fail closed, so two runs never admit more than 450 between them:
 *
 *   this run             --run-id: 0 on its first attempt; on a re-run, what its earlier attempt's artifact admitted,
 *                        or the full budget when none is read (an earlier attempt may have written)
 *   a re-run running     not completed, started, run_attempt above 1: the full budget, as its artifact may still be
 *                        its earlier attempt's while it is about to plan again
 *   its plan read        units.json with github.budget.admitted: that many
 *   not started          queued, pending or requested on its first attempt: it plans after this run, reads this
 *                        run's artifact and subtracts it itself, 0
 *   never planned        no units.json and the marker none, and every attempt of it done (completed, or a re-run not
 *                        started yet): it stopped before its plan wrote one, 0
 *   anything else        the full budget (450), with the reason in the plan: a run in progress without its artifact
 *                        yet (it may be about to plan), a finished run without units.json or the marker, a
 *                        units.json that isn't JSON or has no github.budget.admitted (another core, or a cut file)
 *
 * and when the list's one page is full and every run on it still counts, the runs beyond it count the full budget too
 * (run 0). A run counted in full makes this run's apps wait for the next run; nothing passes 450. A list that doesn't
 * name this run, and isn't full, is refused: it isn't this workflow's list, or not fetched by this run.
 *
 * Verify in sandbox: GH-31 (the list's updated_at of a completed run is its completion; an in-progress run's artifact
 * can be downloaded once uploaded; what a re-run attempt's artifacts are).
 */

/** Writes the instance spends in any rolling hour (ADR-0090 section 16): below GitHub's 500. */
export const GITHUB_WRITE_BUDGET = 450;
/** The hour, in seconds. */
export const BUDGET_WINDOW = 3600;
/** At most this many runs are read from the list (one page of GitHub's answer). */
export const BUDGET_MAX_RUNS = 100;
/** The file bash writes in <dir>/<run id>/ for a run GitHub lists no artifact `units` for: empty, its name the marker. */
export const NO_UNITS_MARKER = "none";
/** A run's statuses before it started (GitHub's workflow run `status`). */
export const NOT_STARTED_STATUSES: readonly string[] = ["queued", "pending", "requested"];

export interface ListedRun {
  id: number;
  status: string;
  /** run_attempt: 1, or the re-run's attempt. */
  attempt: number;
  /** Epoch seconds. */
  updatedAt: number;
}

/** How a counted run's writes were read. */
export type RunCount = "plan" | "never-planned" | "not-started" | "self" | "full";

export interface CountedRun {
  /** The run's ID; 0 for the runs beyond the list's one page. */
  id: number;
  status: string;
  attempt: number;
  /** updated_at, ISO 8601. */
  updatedAt: string;
  /** The writes it counts for in the hour. */
  admitted: number;
  /** How: its plan read, never planned, not started, this run, or the full budget. */
  counted: RunCount;
  /** Why, for the plan's log. */
  reason: string;
  /** When its writes leave the hour, ISO 8601. */
  releasesAt: string;
}

export interface LastHour {
  /** The writes of the runs that count, still in the hour. */
  used: number;
  runs: CountedRun[];
}

const iso = (t: number): string => new Date(t * 1000).toISOString();

/** GitHub's list of workflow runs (`{ workflow_runs: [...] }`, or the list alone). */
export function parseRuns(v: unknown, label: string): ListedRun[] {
  const list = Array.isArray(v) ? v : isObject(v) && Array.isArray(own(v, "workflow_runs")) ? (own(v, "workflow_runs") as unknown[]) : undefined;
  if (!list) throw new CheckFailed([`${label} must be GitHub's list of workflow runs ({ workflow_runs: [...] }).`]);
  if (list.length > BUDGET_MAX_RUNS) throw new CheckFailed([`${label} lists ${list.length} runs; at most ${BUDGET_MAX_RUNS} (one page, per_page=${BUDGET_MAX_RUNS}).`]);
  return list.map((r, i) => {
    const id = isObject(r) ? own(r, "id") : undefined;
    const status = isObject(r) ? own(r, "status") : undefined;
    const updated = isObject(r) ? own(r, "updated_at") : undefined;
    const attempt = isObject(r) ? (own(r, "run_attempt") ?? 1) : undefined;
    const t = typeof updated === "string" ? Date.parse(updated) : NaN;
    if (
      !Number.isSafeInteger(id) ||
      (id as number) < 1 ||
      typeof status !== "string" ||
      !/^[a-z_]{1,30}$/.test(status) ||
      !Number.isFinite(t) ||
      !Number.isSafeInteger(attempt) ||
      (attempt as number) < 1
    ) {
      throw new CheckFailed([`${label} workflow_runs[${i}] has no valid id, status, run_attempt and updated_at.`]);
    }
    return { id: id as number, status, attempt: attempt as number, updatedAt: Math.floor(t / 1000) };
  });
}

/** A run that hasn't started and has no earlier attempt, so it hasn't written: it plans after this run. */
const notStarted = (r: ListedRun): boolean => NOT_STARTED_STATUSES.includes(r.status) && r.attempt === 1;

/** Whether a listed run's writes can still be in the hour at `now`. */
export const runCounts = (r: ListedRun, now: number): boolean => r.status !== "completed" || r.updatedAt > now - BUDGET_WINDOW;

/** When a counted run's writes leave the hour. */
export const releaseOf = (r: ListedRun, now: number): number => (r.status === "completed" ? r.updatedAt : Math.max(r.updatedAt, now)) + BUDGET_WINDOW;

/**
 * `platform provisioning budget-runs`: the IDs of the runs whose artifact `units` the plan reads, one per line: those
 * that count and have started or had an earlier attempt (this run among them, for a re-run's earlier attempt).
 */
export function budgetRuns(runsFile: string, now: number): number[] {
  return parseRuns(readJson(runsFile, 4 * MiB, "--runs"), "--runs")
    .filter((r) => runCounts(r, now) && !notStarted(r))
    .map((r) => r.id);
}

/** What a run's plan admitted (units.json `github.budget.admitted`), or why it can't be read. */
function admittedOf(file: string, label: string): { admitted: number } | { problem: string } {
  let doc: unknown;
  try {
    doc = readJson(file, 16 * MiB, label);
  } catch (e) {
    if (!(e instanceof CheckFailed)) throw e;
    return { problem: "its units.json can't be read as JSON" };
  }
  const github = isObject(doc) ? own(doc, "github") : undefined;
  const budget = isObject(github) ? own(github, "budget") : undefined;
  const admitted = isObject(budget) ? own(budget, "admitted") : undefined;
  if (admitted === undefined) return { problem: "its units.json has no github.budget.admitted (another core's plan, or not a GitHub plan)" };
  if (!Number.isSafeInteger(admitted) || (admitted as number) < 0 || (admitted as number) > 1_000_000) return { problem: "its github.budget.admitted is not a number of writes" };
  return { admitted: admitted as number };
}

/**
 * --last-hour <dir>, --run-id and --run-attempt: what the runs of the last hour spend (see the module's comment). A
 * directory of a run the list doesn't name, or doesn't count, is ignored.
 */
export function readLastHour(dir: string, now: number, runId: number, runAttempt: number): LastHour {
  const label = "--last-hour";
  if (!Number.isSafeInteger(runId) || runId < 1) throw new CheckFailed(["--run-id must be this run's ID (github.run_id), a positive integer."]);
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) throw new CheckFailed(["--run-attempt must be this run's attempt (github.run_attempt), a positive integer."]);
  const runsFile = join(dir, "runs.json");
  if (!existsSync(runsFile)) throw new CheckFailed([`${label} has no runs.json (GitHub's list of the provisioning workflow's runs).`]);
  const listed = parseRuns(readJson(runsFile, 4 * MiB, `${label}/runs.json`), `${label}/runs.json`);
  if (listed.length < BUDGET_MAX_RUNS && !listed.some((r) => r.id === runId)) {
    throw new CheckFailed([`${label}/runs.json doesn't list this run (--run-id ${runId}): it must be the provisioning workflow's runs, fetched by this run.`]);
  }
  const self = listed.find((r) => r.id === runId);
  if (self && self.attempt !== runAttempt) {
    throw new CheckFailed([
      `${label}/runs.json lists this run at attempt ${self.attempt}, not ${runAttempt} (--run-attempt): another attempt of the run read it, so the last hour's writes since are not in it. Re-run all jobs of the run.`,
    ]);
  }
  const runs: CountedRun[] = [];
  for (const r of listed) {
    if (!runCounts(r, now)) continue;
    const unitsFile = join(dir, String(r.id), "units.json");
    const read = existsSync(unitsFile) ? admittedOf(unitsFile, `${label}/${r.id}/units.json`) : undefined;
    const count = (admitted: number, counted: RunCount, reason: string): void => {
      runs.push({ id: r.id, status: r.status, attempt: r.attempt, updatedAt: iso(r.updatedAt), admitted, counted, reason, releasesAt: iso(releaseOf(r, now)) });
    };
    const full = (reason: string): void => count(GITHUB_WRITE_BUDGET, "full", `${reason}: counted as the full budget`);
    if (r.id === runId) {
      if (r.attempt === 1) count(0, "self", "this run");
      else if (read && "admitted" in read) count(read.admitted, "self", `this run's earlier attempt (attempt ${r.attempt} now)`);
      else full(`this run is attempt ${r.attempt}, and what its earlier attempt admitted can't be read${read && "problem" in read ? ` (${read.problem})` : ""}`);
    } else if (r.status !== "completed" && r.attempt > 1 && !NOT_STARTED_STATUSES.includes(r.status)) {
      full(`${r.status}, attempt ${r.attempt}: its artifact units may still be its earlier attempt's while it is about to plan again`);
    } else if (read && "admitted" in read) {
      count(read.admitted, "plan", "its plan");
    } else if (read) {
      full(read.problem);
    } else if (notStarted(r)) {
      count(0, "not-started", `${r.status}: it plans after this run and subtracts this run's writes itself`);
    } else if (r.status === "completed" || NOT_STARTED_STATUSES.includes(r.status)) {
      // Every attempt of it is done: completed, or a re-run that hasn't started.
      const what = r.status === "completed" ? "completed" : `${r.status}, attempt ${r.attempt}, its earlier attempt`;
      if (existsSync(join(dir, String(r.id), NO_UNITS_MARKER))) count(0, "never-planned", `${what} without the artifact units: it stopped before its plan`);
      else full(`${what}, and neither its artifact units (${r.id}/units.json) nor the marker ${r.id}/${NO_UNITS_MARKER} is there`);
    } else {
      full(`${r.status} without the artifact units yet: it may be about to plan`);
    }
  }
  if (listed.length >= BUDGET_MAX_RUNS && listed.every((r) => runCounts(r, now))) {
    runs.push({
      id: 0,
      status: "unlisted",
      attempt: 0,
      updatedAt: iso(now),
      admitted: GITHUB_WRITE_BUDGET,
      counted: "full",
      reason: `the list's one page (${BUDGET_MAX_RUNS} runs) still counts at its end, so older runs may too: counted as the full budget`,
      releasesAt: iso(now + BUDGET_WINDOW),
    });
  }
  return { used: runs.reduce((a, r) => a + r.admitted, 0), runs };
}

/**
 * The earliest time `need` writes fit in the hour, given the writes still in it (each with the time it leaves), ISO
 * 8601. More than the budget fits only into an hour without any other write.
 */
export function fitsFrom(now: number, need: number, spent: readonly { writes: number; releasesAt: number }[]): string {
  const want = Math.min(need, GITHUB_WRITE_BUDGET);
  const live = spent.filter((s) => s.writes > 0 && s.releasesAt > now).sort((a, b) => a.releasesAt - b.releasesAt);
  let used = live.reduce((a, s) => a + s.writes, 0);
  if (need > GITHUB_WRITE_BUDGET ? used === 0 : GITHUB_WRITE_BUDGET - used >= want) return iso(now);
  for (const s of live) {
    used -= s.writes;
    if (need > GITHUB_WRITE_BUDGET ? used === 0 : GITHUB_WRITE_BUDGET - used >= want) return iso(s.releasesAt);
  }
  return iso(now + BUDGET_WINDOW);
}
