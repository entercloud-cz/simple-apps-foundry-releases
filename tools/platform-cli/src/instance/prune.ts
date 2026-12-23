import { writeFileSync } from "node:fs";
import { formatItems } from "../scm/items.js";
import type { Item } from "../scm/items.js";
import { identityKey, planEntraPrune, planEnvironmentPrune, pruneItemStatus, pruneReads, readPruneState } from "../github/removed.js";
import type { PruneRow } from "../github/removed.js";
import { CheckFailed, ENV_NAME_RE, UsageError } from "../pipeline/common.js";
import type { Instance } from "../provisioning/model.js";
import { loadCheckedInstanceFile } from "./checked.js";

/**
 * `platform instance prune reads|plan` (ADR-0092 section 6): the credentials a removed environment of a GitHub instance
 * left behind, for instance.sh. Pure like the other instance commands: it reads the state directory instance.sh wrote
 * (src/github/removed.ts readPruneState) and prints what to read or what to delete; instance.sh makes every Azure call.
 * A subscription in the directory's gone.txt (instance.sh --gone-subscription, one the history names for a removed
 * environment) is neither read nor planned, and the plan says so.
 *
 *   reads --env <env> | --entra | --all   one line per identity whose federated credentials instance.sh reads:
 *                                         `credentials <subscription> <group> <identity> <file stem>`
 *   plan --env <env> | --entra [--deletes <file>]
 *                                         the rows (a delete is `extra`, a wait or a credential kept `warn`, one that
 *                                         couldn't be read `blocked`), and in --deletes one line per delete:
 *                                         <subscription> TAB <group> TAB <identity> TAB <credential>
 */

export type PruneScope = { env: string } | "entra" | "all";

export function pruneScope(values: { env?: string | undefined; entra?: boolean | undefined; all?: boolean | undefined }, all: boolean): PruneScope {
  const given = [values.env !== undefined, values.entra === true, values.all === true].filter(Boolean).length;
  if (given !== 1) throw new UsageError(`takes one of --env <name>, --entra${all ? " or --all" : ""}.`);
  if (values.all && !all) throw new UsageError("plan takes --env <name> or --entra.");
  if (values.env !== undefined) {
    if (!ENV_NAME_RE.test(values.env)) throw new UsageError(`--env ${values.env.slice(0, 20)} is not an environment name.`);
    return { env: values.env };
  }
  return values.entra ? "entra" : "all";
}

function githubInstance(file: string): Instance {
  const inst = loadCheckedInstanceFile(file);
  if (inst.scm.provider !== "github") throw new CheckFailed(["instance.yaml scm.provider is not github: a removed environment's credentials are pruned on GitHub instances (ADR-0092 section 6)."]);
  return inst;
}

/** `reads`: the identities instance.sh reads, one line each. */
export function pruneReadsText(file: string, state: string, scope: PruneScope): string {
  const inst = githubInstance(file);
  return pruneReads(inst, readPruneState(state, inst), scope)
    .map((i) => `credentials ${i.subscriptionId} ${i.resourceGroup} ${i.identity} ${identityKey(i)}\n`)
    .join("");
}

/** The rows of a plan as items (formatItems). */
export function pruneItems(rows: readonly PruneRow[]): Item[] {
  return rows.map((r) => ({
    status: pruneItemStatus(r.action),
    kind: r.scope === "entra" ? "entra-credential" : "credential",
    name: `${r.target.identity}: ${r.credential}`,
    detail: r.action === "delete" ? `deleted with --apply: ${r.detail}` : r.action === "wait" ? `waits: ${r.detail}` : r.detail,
  }));
}

/** `plan`: the rows printed, the deletes in `deletes`; exit 1 when a credential couldn't be read. */
export function prunePlanFiles(file: string, state: string, scope: Exclude<PruneScope, "all">, deletes?: string): { text: string; rows: PruneRow[]; exitCode: number } {
  const inst = githubInstance(file);
  const st = readPruneState(state, inst);
  const rows = scope === "entra" ? planEntraPrune(inst, st) : planEnvironmentPrune(inst, st, scope.env);
  if (deletes !== undefined) {
    writeFileSync(
      deletes,
      rows
        .filter((r) => r.action === "delete")
        .map((r) => `${r.target.subscriptionId}\t${r.target.resourceGroup}\t${r.target.identity}\t${r.credential}\n`)
        .join(""),
    );
  }
  const what = scope === "entra" ? "the Entra provisioning identity's credentials of environments that host no apps any more" : `the federated credentials of the removed environment ${scope.env}`;
  const gone = st.gone.map((g) => `Acknowledged as gone, not read (--gone-subscription): subscription ${g}.\n`).join("");
  const head = `Prune (ADR-0092 section 6): ${what}.\n${gone}`;
  const text = rows.length ? head + formatItems(pruneItems(rows), false) : `${head}Nothing to remove.\n`;
  return { text, rows, exitCode: rows.some((r) => r.action === "unread") ? 1 : 0 };
}
