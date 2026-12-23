/**
 * One administrator in production (ADR-0085). An instance with `approvals.allowSelfApproval` (ADR-0034) and an
 * environment of kind `prod` (by kind, never by name: hard rule 5) is run by one person who writes, reviews and
 * approves every change. That is a supported way to run an instance and its recorded choice, not a mistake. So the
 * bootstraps (`platform ado|github bootstrap`) and `platform instance status` say so, and list what stands in for the
 * second person: each in place, not in place, or not checked with the reason. Nothing here needs a second person.
 *
 * Where each stand-in is read (STAND_INS):
 *   a bootstrap phase   from the rows of that phase (`phaseReport`); `platform instance status` takes what the phase
 *                       wrote into its --output (`oneAdministrator.standIns`);
 *   status              `platform instance status` reads it itself (the Entra audit alert's deployment, the portal);
 *   fixed               no tool reads it: a property of core's pipelines (in place), or something only a person can
 *                       check (not checked, with the reason).
 *
 * Pure and browser-safe like the rest of src/onboarding (the portal bundles it): no Node imports. It imports nothing at
 * all: the bootstraps import it, and provisioning imports them, so anything it imported would count as provisioning
 * code (test/provisioning-inputs-guard.test.ts).
 */

/** The source-control provider: plan.ts's ScmProvider, written out (not imported, see above; not exported, as index.ts exports that one). */
type ScmProvider = "azureDevOps" | "github";

export const ONE_ADMINISTRATOR_ADR = "ADR-0085";

export type StandInId =
  | "pull-request"
  | "validation"
  | "team-merge"
  | "run-approval"
  | "no-bypass"
  | "preview"
  | "pipeline-guards"
  | "core-tags"
  | "core-by-commit"
  | "provider-audit"
  | "activity-log"
  | "entra-audit-alert"
  | "portal-audit"
  | "successor";

/** inPlace: read, and as the platform makes it; missing: read, and not (yet) so; notChecked: not read, with the reason. */
export type StandInState = "inPlace" | "missing" | "notChecked";
export const STAND_IN_STATES: readonly StandInState[] = ["inPlace", "missing", "notChecked"];

export interface StandInRead {
  state: StandInState;
  /** Where it was read and what was found, or why it wasn't read (English). */
  detail: string;
}

export interface StandIn extends StandInRead {
  id: StandInId;
  /** What stands in for the second person (English). */
  what: string;
}

export interface OneAdministratorReport {
  adr: string;
  /** The instance's environments of kind prod. */
  production: string[];
  standIns: StandIn[];
}

/** What decides it: the setting, and the environments of kind prod. */
export interface OneAdministrator {
  selfApproval: boolean;
  production: string[];
}

export type StandInSource = { phase: string } | { status: true } | { fixed: StandInState; detail: string };

export interface StandInDef {
  id: StandInId;
  /** What stands in, per provider; a provider without a text doesn't have it. */
  what: Partial<Record<ScmProvider, string>>;
  source: Partial<Record<ScmProvider, StandInSource>>;
}

const CORE_PIPELINES = "core's pipelines do it on every run; nothing to set";

/**
 * What stands in for the second person (ADR-0085 section 2), in the order shown. None of it needs a second person.
 * A phase named here must compute the stand-in in its bootstrap (src/ado/bootstrap.ts, src/github/bootstrap.ts).
 */
export const STAND_INS: readonly StandInDef[] = [
  {
    id: "pull-request",
    what: {
      azureDevOps: "every change of platform-config is a pull request that a member of the platform team approves, and the approval is recorded on it (branch policies: minimum reviewers, required reviewers)",
      github: "every change of platform-config is a pull request that passes the check validation; nobody pushes to its default branch, force-pushes or deletes it, and nobody bypasses that (platform-config's ruleset without a bypass)",
    },
    source: { azureDevOps: { phase: "policies" }, github: { phase: "config" } },
  },
  {
    id: "validation",
    what: { azureDevOps: "every pull request passes \\platform\\validation before it merges (branch policy: build validation)" },
    source: { azureDevOps: { phase: "policies" } },
  },
  {
    id: "team-merge",
    what: { github: "a pull request merges only through a member of the platform team, and only as a pull request; GitHub records who merged it (the review ruleset's one bypass; Verify in sandbox: GH-32)" },
    source: { github: { phase: "config" } },
  },
  {
    id: "run-approval",
    what: {
      azureDevOps: "every platform deployment and every Entra change waits for an approval, given and recorded on the run, never skipped (Approval checks on platform-<env> and sc-platform-entra, or with approvals.entraChanges pullRequest the reviewed pull request)",
      github:
        "every platform deployment and every Entra change waits for an approval, given and recorded on the run, never skipped (required reviewers on platform-<env> and, with approvals.entraChanges separate, on platform-entra-<env>; with pullRequest the reviewed pull request)",
    },
    source: { azureDevOps: { phase: "connections" }, github: { phase: "environments" } },
  },
  {
    id: "no-bypass",
    what: { github: "nobody skips that approval: the environments don't let administrators bypass their review (US17.11; Verify in sandbox: GH-17)" },
    source: { github: { phase: "environments" } },
  },
  {
    id: "preview",
    what: {
      azureDevOps: "every change shows what it does before it is approved: the pull request's changes and its validation, the platform pipeline's what-if",
      github: "every change shows what it does before it is approved: the pull request's changes and its validation, the platform workflow's what-if",
    },
    source: { azureDevOps: { fixed: "inPlace", detail: CORE_PIPELINES }, github: { fixed: "inPlace", detail: CORE_PIPELINES } },
  },
  {
    id: "pipeline-guards",
    what: {
      azureDevOps: "only core's template at the pinned release, from platform-config's default branch and one run at a time, uses the platform's connections and environments (Required template, Branch control, Exclusive lock)",
      github: "platform deployments run only from platform-config's default branch (the platform workflow refuses any other ref before it signs in, and the environments' deployment branch policy), and the platform's identities sign in only through core's workflow (their federated credentials)",
    },
    source: { azureDevOps: { phase: "connections" }, github: { phase: "environments" } },
  },
  {
    id: "core-tags",
    what: {
      azureDevOps: "only a Project Administrator creates a tag in core, and nobody else force-pushes, moves or deletes one (core's tag permissions, ADO-23)",
      github: "only an organisation owner creates a tag in <prefix>-core, and nobody moves or deletes one (its two tag rulesets; Verify in sandbox: GH-33)",
    },
    source: { azureDevOps: { phase: "core" }, github: { phase: "core" } },
  },
  {
    id: "core-by-commit",
    what: { github: "a run takes the pinned release of core by its exact commit, checked against its own token" },
    source: { github: { fixed: "inPlace", detail: "core's workflows do it on every run; nothing to set" } },
  },
  {
    id: "provider-audit",
    what: {
      azureDevOps: "Azure DevOps' audit log keeps what the administrator did in the organisation, and they can't change its entries",
      github: "the organisation's audit log on GitHub keeps what the administrator did, and they can't change its entries",
    },
    source: {
      azureDevOps: { fixed: "notChecked", detail: "no tool reads whether auditing is on in the organisation (Organization settings, Policies, Log Audit Events): check it there and leave it on" },
      github: { fixed: "notChecked", detail: "no tool reads the audit log: an organisation owner reads it in the organisation's settings" },
    },
  },
  {
    id: "activity-log",
    what: {
      azureDevOps: "Azure's activity log keeps every change made in the subscriptions, and nobody can change its entries",
      github: "Azure's activity log keeps every change made in the subscriptions, and nobody can change its entries",
    },
    source: {
      azureDevOps: { fixed: "notChecked", detail: "always on: Azure keeps it 90 days; send it to a Log Analytics workspace to keep it longer" },
      github: { fixed: "notChecked", detail: "always on: Azure keeps it 90 days; send it to a Log Analytics workspace to keep it longer" },
    },
  },
  {
    id: "entra-audit-alert",
    what: {
      azureDevOps: "the Entra audit alert reports what the Entra provisioning identity changes (ADR-0023); the administrator can still change it until US17.12 puts it out of their reach",
      github: "the Entra audit alert reports what the Entra provisioning identity changes (ADR-0023); the administrator can still change it until US17.12 puts it out of their reach",
    },
    source: { azureDevOps: { status: true }, github: { status: true } },
  },
  {
    id: "portal-audit",
    what: {
      azureDevOps: "the portal's audit log keeps every change made through the portal; someone with rights on the portal's database could change it",
      github: "the portal's audit log keeps every change made through the portal; someone with rights on the portal's database could change it",
    },
    source: { azureDevOps: { status: true }, github: { status: true } },
  },
  {
    id: "successor",
    what: {
      azureDevOps: "how someone else takes over when the administrator is away: docs/runbooks/operate-instance.md, Take over",
      github: "how someone else takes over when the administrator is away: docs/runbooks/operate-instance.md, Take over",
    },
    source: {
      azureDevOps: { fixed: "notChecked", detail: "a runbook, not a setting: no tool reads it" },
      github: { fixed: "notChecked", detail: "a runbook, not a setting: no tool reads it" },
    },
  },
];

/** The setting and the environments of kind prod (never by name, hard rule 5). */
export function oneAdministratorOf(inst: { approvals?: { allowSelfApproval?: boolean }; environments: readonly { name: string; kind?: string }[] }): OneAdministrator {
  return { selfApproval: inst.approvals?.allowSelfApproval === true, production: inst.environments.filter((e) => e.kind === "prod").map((e) => e.name) };
}

/** Self-approval on an instance with production: one administrator is the recorded choice (ADR-0085). */
export function isRecordedChoice(o: OneAdministrator): boolean {
  return o.selfApproval && o.production.length > 0;
}

/**
 * The row a bootstrap prints where approvals.allowSelfApproval changes what it makes: `effect` says what (a sentence
 * without its full stop). On an instance with production it is `ok`, the recorded choice of ADR-0085, and points to
 * the list of what stands in for the second person; without production it stays ADR-0034's `warn` row, `effect` and
 * then `otherwise`.
 */
export function selfApprovalRow(o: OneAdministrator, effect: string, otherwise: string): { status: "ok" | "warn"; detail: string } {
  if (!isRecordedChoice(o)) return { status: "warn", detail: `${effect}${otherwise}` };
  return {
    status: "ok",
    detail: `${effect}. One administrator who writes, reviews and approves is the recorded choice of this instance with production (${o.production.join(", ")}), ${ONE_ADMINISTRATOR_ADR}; the bootstrap's phases and instance.sh status list what stands in for a second person`,
  };
}

/** A plan row as the bootstraps hold it (src/scm/items.ts Item; this folder imports nothing from outside it). */
export interface RowLike {
  status: string;
  kind: string;
  name: string;
  result?: string;
}

/**
 * A stand-in's state from the rows of the objects that make it: in place when every row is `ok` (or, on apply, made
 * or updated without an error), or when `fine` says so; not in place otherwise, naming the rows; not checked without a
 * row (the phase stopped before it, or the instance has none of it).
 */
export function stateOfRows(rows: readonly RowLike[], apply: boolean, fine: (r: RowLike) => boolean = () => false): StandInRead {
  if (!rows.length) return { state: "notChecked", detail: "no row of it (the phase stopped before it: see its blocked rows)" };
  const made = (r: RowLike): boolean => apply && r.result === "done" && (r.status === "create" || r.status === "update");
  const open = rows.filter((r) => !(r.status === "ok" || made(r) || fine(r)));
  if (!open.length) return { state: "inPlace", detail: `${rows.length} ${rows.length === 1 ? "row" : "rows"} ok` };
  return {
    state: "missing",
    detail: open.map((r) => `${r.status} ${r.kind} ${r.name}${r.result !== undefined && r.result !== "done" ? " (failed)" : ""}`).join("; "),
  };
}

/** The report of every stand-in of `provider`, each resolved by `resolve` from where it is read. */
export function standInsReport(provider: ScmProvider, o: OneAdministrator, resolve: (def: StandInDef, source: StandInSource) => StandInRead): OneAdministratorReport {
  const standIns: StandIn[] = [];
  for (const def of STAND_INS) {
    const what = def.what[provider];
    const source = def.source[provider];
    if (what === undefined || source === undefined) continue;
    const r = resolve(def, source);
    standIns.push({ id: def.id, what, state: r.state, detail: r.detail });
  }
  return { adr: ONE_ADMINISTRATOR_ADR, production: [...o.production], standIns };
}

/** The phases of `provider` that read a stand-in: only they report one. */
export function standInPhases(provider: ScmProvider): string[] {
  const out: string[] = [];
  for (const def of STAND_INS) {
    const s = def.source[provider];
    if (s && "phase" in s && !out.includes(s.phase)) out.push(s.phase);
  }
  return out;
}

/**
 * A bootstrap phase's report: the stand-ins it read (`read`, by ID), the others named by who reads them. Undefined on
 * an instance without the recorded choice, and for a phase that reads none.
 */
export function phaseReport(provider: ScmProvider, o: OneAdministrator, phase: string, read: Partial<Record<StandInId, StandInRead>>): OneAdministratorReport | undefined {
  if (!isRecordedChoice(o) || !standInPhases(provider).includes(phase)) return undefined;
  return standInsReport(provider, o, (def, source) => {
    if ("phase" in source) {
      if (source.phase !== phase) return { state: "notChecked", detail: `--phase ${source.phase} reads it` };
      const r = read[def.id] ?? { state: "notChecked" as const, detail: "no row of it" };
      return { state: r.state, detail: `--phase ${phase}: ${r.detail}` };
    }
    if ("status" in source) return { state: "notChecked", detail: "instance.sh status reads it" };
    return { state: source.fixed, detail: source.detail };
  });
}

/** A report that a phase wrote into its --output, read back defensively (it is a file): the stand-in `id`, or undefined. */
export function standInOf(output: unknown, id: StandInId): StandInRead | undefined {
  const o = isObj(output) ? output.oneAdministrator : undefined;
  const list = isObj(o) && Array.isArray(o.standIns) ? (o.standIns as unknown[]) : [];
  const hit = list.find((s) => isObj(s) && s.id === id);
  if (!isObj(hit) || typeof hit.detail !== "string" || !STAND_IN_STATES.includes(hit.state as StandInState)) return undefined;
  return { state: hit.state as StandInState, detail: hit.detail };
}

const LABEL: Record<StandInState, string> = { inPlace: "in place", missing: "not in place", notChecked: "not checked" };

/**
 * The block below a bootstrap's rows and at the end of `platform instance status`: the recorded choice, then every
 * stand-in with its state. Indented, so `parseItemRows` never takes a line of it for a row. Empty without a report.
 */
export function formatOneAdministrator(r: OneAdministratorReport | undefined): string {
  if (!r) return "";
  const lines = [
    `One administrator (${r.adr}): approvals.allowSelfApproval is true on an instance with production (${r.production.join(", ")}), so one person may write, review and approve every change. That is this instance's recorded choice. What stands in for a second person:`,
  ];
  for (const s of r.standIns) lines.push(`  ${LABEL[s.state].padEnd(13)} ${s.what} (${s.detail})`);
  lines.push("  A second person later: approvals.allowSelfApproval false through a pull request, then ADR-0034's steps for turning it off.");
  return lines.join("\n") + "\n";
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
