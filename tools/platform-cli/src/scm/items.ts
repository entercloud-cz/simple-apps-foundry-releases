import { CheckFailed } from "../pipeline/common.js";

/**
 * The rows of a plan of objects, for both source-control providers (ADR-0081): `platform ado plan|apply`,
 * `platform ado bootstrap` and `platform github bootstrap` read each object, compare it on the subset the platform
 * owns, and on apply create or update it. A row's status says what the plan found; after apply, `result` says what
 * happened. `platform instance status` parses the printed rows (parseItemRows).
 */

export type Status = "create" | "update" | "ok" | "extra" | "warn" | "blocked";

export interface Item {
  status: Status;
  kind: string;
  name: string;
  detail?: string;
  /** Set after apply: "done" or the error. */
  result?: string;
  /**
   * A blocked row that only waits for a person's runbook step (ADR-0039 H3), not an error: when
   * every blocked or failed row is one, the command exits 3 and provisioning marks the app waiting.
   */
  waiting?: true;
  /**
   * A change to the organisation itself rather than to one of the instance's own objects (ADR-0081 section 3: a
   * GitHub organisation shared with other work). Listed again on its own below the rows.
   */
  organizationLevel?: true;
}

/**
 * Thrown by a change that the provider refused and that a person has to do instead (a runbook step,
 * ADR-0039 H3): the row becomes blocked with `waiting`, its detail the step. Never escalates rights.
 */
export class WaitingFor extends CheckFailed {}

/**
 * Thrown by a change that the provider refused and that blocks nothing, so it is only reported (ADR-0061:
 * the rename of a decommissioned app's repository): the row becomes warn with the message, the command doesn't
 * fail on it.
 */
export class Reported extends CheckFailed {}

/**
 * Thrown by a change that finds, only while it runs, what a plan reports as a blocked row: a person has
 * to act before the next run goes on (ADR-0061: the next free name of a decommissioned app's repository
 * would be longer than Azure DevOps allows). The row becomes blocked with the message, without `waiting`
 * (exit 1, as a plan's blocked row).
 */
export class Blocked extends CheckFailed {}

/** Exit code when the only open rows wait for a person (ADR-0039 H3). */
export const EXIT_WAITING = 3;

/** 0 all done, 3 only rows that wait for a person, 1 anything else blocked or failed. */
export function exitCode(items: Item[]): number {
  const open = items.filter((i) => i.status === "blocked" || (i.result !== undefined && i.result !== "done"));
  if (!open.length) return 0;
  return open.every((i) => i.waiting) ? EXIT_WAITING : 1;
}

/** What a step's plan returns: the row's status and detail, and on apply the change that makes it so. */
export interface StepPlan {
  status: Status;
  detail?: string;
  change?: () => Promise<void>;
}

/**
 * Plans one object into `items`: its row, and the change that makes it so. A CheckFailed while planning becomes a
 * blocked row (with `waiting` for a WaitingFor: the plan already sees the person's step it waits for). Any other error
 * is internal and propagates.
 */
export async function planStep(items: Item[], kind: string, name: string, fn: () => Promise<StepPlan>, extra: Partial<Pick<Item, "organizationLevel">> = {}): Promise<{ item: Item; change?: () => Promise<void> }> {
  let plan: StepPlan;
  try {
    plan = await fn();
  } catch (e) {
    if (!(e instanceof CheckFailed)) throw e;
    const item: Item = { kind, name, status: "blocked", detail: e.problems.join(" "), ...(e instanceof WaitingFor ? { waiting: true as const } : {}), ...extra };
    items.push(item);
    return { item };
  }
  const item: Item = { kind, name, status: plan.status, ...(plan.detail ? { detail: plan.detail } : {}), ...extra };
  items.push(item);
  return { item, ...(plan.change ? { change: plan.change } : {}) };
}

/**
 * Applies a planned row's change: its result "done", or the CheckFailed it threw (WaitingFor, Reported and Blocked as
 * their comments say, any other as the row's result). Any other error is internal and propagates.
 */
export async function applyStep(item: Item, change: () => Promise<void>): Promise<void> {
  try {
    await change();
    item.result = "done";
  } catch (e) {
    if (!(e instanceof CheckFailed)) throw e;
    if (e instanceof Reported) {
      item.status = "warn";
      item.detail = e.problems.join(" ");
    } else if (e instanceof WaitingFor) {
      item.status = "blocked";
      item.detail = e.problems.join(" ");
      item.waiting = true;
    } else if (e instanceof Blocked) {
      item.status = "blocked";
      item.detail = e.problems.join(" ");
    } else item.result = e.problems.join(" ");
  }
}

/** Runs one object into `items`: planStep, and with `apply` applyStep. */
export async function runStep(items: Item[], apply: boolean, kind: string, name: string, fn: () => Promise<StepPlan>, extra: Partial<Pick<Item, "organizationLevel">> = {}): Promise<Item> {
  const { item, change } = await planStep(items, kind, name, fn, extra);
  if (apply && change) await applyStep(item, change);
  return item;
}

/** The rows of a formatItems text (other lines skipped), for `platform instance status` (src/instance/onboarding.ts). */
export function parseItemRows(text: string): { status: Status; kind: string; text: string }[] {
  const out: { status: Status; kind: string; text: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(create|update|ok|extra|warn|blocked) +(\S+) +(\S.*?)\s*$/.exec(line);
    if (m) out.push({ status: m[1] as Status, kind: m[2]!, text: m[3]! });
  }
  return out;
}

export function formatItems(items: Item[], apply: boolean): string {
  const lines = items.map((i) => {
    const res = apply && i.result ? (i.result === "done" ? "  [done]" : `  [FAILED: ${i.result}]`) : "";
    return `${i.status.padEnd(8)}${i.kind.padEnd(20)}${i.name}${i.detail ? `  (${i.detail})` : ""}${res}`;
  });
  const count = (s: Status): number => items.filter((i) => i.status === s).length;
  lines.push(`${apply ? "Applied" : "Plan"}: ${count("create")} create, ${count("update")} update, ${count("extra")} extra, ${count("ok")} ok, ${count("warn")} warn, ${count("blocked")} blocked.`);
  // Organisation-level changes once more, on their own (ADR-0081 section 3): a reviewer sees at a glance what touches
  // the organisation beyond the instance's own objects.
  const org = items.filter((i) => i.organizationLevel && (i.status === "create" || i.status === "update"));
  if (org.length) {
    lines.push(`Organisation-level changes (${org.length}): they change the organisation itself, not only the instance's objects.`);
    for (const i of org) lines.push(`  ${i.status} ${i.kind} ${i.name}${i.detail ? `  (${i.detail})` : ""}`);
  }
  return lines.join("\n") + "\n";
}
