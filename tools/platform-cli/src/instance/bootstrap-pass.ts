import type { Federation } from "../ado/bootstrap.js";
import { azureNamesOf } from "../hosts-apps.js";
import { CheckFailed, KiB, UsageError, isObject, own, readJson } from "../pipeline/common.js";
import { instanceEnv } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { bootstrapDeployment } from "../naming.js";
import { loadCheckedInstanceFile } from "./checked.js";
import { GITHUB_ONE_PASS, environmentFederation, federationArg, federationConnections } from "./inputs.js";
import type { InstanceState } from "./inputs.js";

/**
 * `platform instance bootstrap-pass` (US17.38): which pass `instance.sh bootstrap <env>` deploys, why, and for pass 2
 * the federation it deploys. Pass 1 has no federated credential; pass 2 gives the platform identities the service
 * connections' issuer and subject (onboarding step B19). The deployment is incremental, so a pass 1 after a pass 2
 * keeps the credentials but leaves a record without them, which `instance.sh status` reads as B19 not done. So a run
 * without --pass keeps the pass of the environment's last bootstrap deployment, and goes from 1 to 2 once every
 * service connection its federation needs exists.
 *
 * Azure DevOps is read (the answer connections: instance.sh runs a plan of platform ado bootstrap --phase connections
 * and asks again with --federation or --federation-unread) only after a deployment that succeeded, or with --pass 2:
 * that read needs every environment's bootstrap outputs, which a deployment that failed doesn't have.
 *
 *   the last deployment still running        refused: wait until it ends
 *   GitHub                                   1: its federated credentials come with its workflows; --pass 2 refused
 *   --pass 1                                 1; refused after a pass 2 that succeeded (allowed after one that failed)
 *   no record                                1 (the first bootstrap needs no Azure DevOps token)
 *   the last one failed                      its pass again, without reading Azure DevOps: pass 2 with the federation
 *                                            its record holds (--pass 2 too); after a failed pass 1, --pass 2 refused
 *   the last one pass 2                      connections, then 2 with their federation; when it can't be read or a
 *                                            connection is missing, 2 with the record's (what the credentials were
 *                                            last deployed with), and the line says so
 *   the last one pass 1                      connections, then 2 when each connection of the environment's federation
 *                                            exists, else 1 (also when the read failed: --pass 2 forces it)
 *   --pass 2 (no record, or one that succeeded)  connections, then 2 with their federation, else the record's pass-2
 *                                            federation as above; refused when there is neither
 *
 * The record is the bootstrap deployment's {state, outputs, federation} as instance.sh reads it (the read of
 * `instance.sh status`): state its provisioningState, federation its parameter federation (pass 2 when that has the
 * provisioning connection's). Pure: no Azure call.
 */

export type BootstrapPass = 1 | 2 | "connections";

export interface BootstrapPassInput {
  /** --pass as the person gave it. */
  pass?: string;
  /** The environment's bootstrap record; undefined when there is none yet. */
  record?: unknown;
  /** After the answer connections: the service connections' federation, or "unread" when it could not be read. */
  federation?: NonNullable<InstanceState["federation"]> | "unread";
}

export interface BootstrapPassDecision {
  pass: BootstrapPass;
  /** Why, for the person (none with connections: instance.sh says it reads them). */
  reason?: string;
  /** With pass 2: the federation to deploy, {<env>: {purpose: {issuer, subject}}} (the --federation of `instance inputs bootstrap`). */
  federation?: Record<string, Record<string, Federation>>;
}

interface BootstrapRecord {
  /** succeeded; failed (Failed, Canceled); running (any other state): as `instance.sh status` reads a deployment. */
  state: "succeeded" | "failed" | "running";
  provisioningState: string;
  pass: 1 | 2;
  federation: Record<string, unknown>;
}

/** The pass a bootstrap record was deployed with: 2 when its parameter federation has the provisioning connection's. */
export function recordedPass(record: unknown): 1 | 2 {
  const fed = isObject(record) ? own(record, "federation") : undefined;
  return isObject(fed) && isObject(own(fed, "provisioning")) ? 2 : 1;
}

function readRecord(record: unknown, dep: string): BootstrapRecord {
  const ps = isObject(record) ? own(record, "state") : undefined;
  if (typeof ps !== "string" || !ps) throw new CheckFailed([`the bootstrap record ${dep} has no state (properties.provisioningState).`]);
  const fed = isObject(record) ? own(record, "federation") : undefined;
  return {
    state: ps === "Succeeded" ? "succeeded" : ps === "Failed" || ps === "Canceled" ? "failed" : "running",
    provisioningState: ps,
    pass: recordedPass(record),
    federation: isObject(fed) ? fed : {},
  };
}

export function bootstrapPass(inst: Instance, envName: string, input: BootstrapPassInput): BootstrapPassDecision {
  if (input.pass !== undefined && input.pass !== "1" && input.pass !== "2") throw new UsageError("--pass must be 1 or 2.");
  const env = instanceEnv(inst, envName);
  const dep = bootstrapDeployment(inst.naming.prefix, azureNamesOf(env));
  const github = inst.scm.provider === "github";
  const rec = input.record === undefined ? undefined : readRecord(input.record, dep);
  const reads = !github && rec?.state !== "running" && (input.pass === "2" ? rec?.state !== "failed" : input.pass === undefined && rec?.state === "succeeded");
  if (input.federation !== undefined && !reads) {
    throw new UsageError("--federation and --federation-unread follow the answer connections only (an Azure DevOps instance, after a bootstrap that succeeded or with --pass 2).");
  }
  if (github && input.pass === "2") throw new CheckFailed([GITHUB_ONE_PASS]);
  if (rec?.state === "running") {
    throw new CheckFailed([`the last bootstrap deployment of ${env.name} (${dep}) is ${rec.provisioningState}: wait until it ends, then run this again.`]);
  }
  if (github) return { pass: 1, reason: "a GitHub instance's bootstrap has one pass: its federated credentials come with its workflows (ADR-0081)" };
  const last = `the last bootstrap deployment of ${env.name} (${dep})`;
  if (input.pass === "1") {
    if (rec?.state === "succeeded" && rec.pass === 2) {
      throw new CheckFailed([
        `${last} ran pass 2: --pass 1 would deploy it again without the service connections' federation, and its record would lack the federated credentials (instance.sh status: B19 next again). Leave out --pass: the bootstrap keeps pass 2.`,
      ]);
    }
    if (rec?.pass === 2) {
      return { pass: 1, reason: `--pass 1 after a pass 2 that ended ${rec.provisioningState}: the federated credentials stay in Azure, but the record has none until a run without --pass takes pass 2 again` };
    }
    return { pass: 1, reason: "--pass 1" };
  }
  // A pass 2's own federation, checked as the connections' are: what its federated credentials were deployed with.
  const kept = rec?.pass === 2 ? environmentFederation(inst, env.name, { [env.name]: rec.federation as Record<string, Federation | null> }) : undefined;
  const fromRecord = kept && !kept.missing.length ? { [env.name]: kept.federation } : undefined;
  const recordLacks = kept?.missing.length ? `, and its record lacks the federation of ${kept.missing.join(", ")}` : "";
  if (rec?.state === "failed") {
    // Its outputs are gone until a deployment succeeds, and the read of the connections needs them: no Azure DevOps read.
    if (rec.pass === 1) {
      if (input.pass === "2") {
        throw new CheckFailed([
          `${last} ran pass 1 and ended ${rec.provisioningState}, so ${env.name} has no bootstrap outputs, which the read of the service connections needs: run instance.sh bootstrap ${env.name} without --pass first (pass 1 again), then --pass 2.`,
        ]);
      }
      return { pass: 1, reason: `${last} ran pass 1 and ended ${rec.provisioningState}, so pass 1 again (Azure DevOps is read only after a bootstrap that succeeded)` };
    }
    if (!fromRecord) throw new CheckFailed([`${last} ran pass 2 and ended ${rec.provisioningState}${recordLacks}: run instance.sh bootstrap ${env.name} --pass 1 (its outputs back), then without --pass.`]);
    return {
      pass: 2,
      reason: `${last} ran pass 2 and ended ${rec.provisioningState}, so this one retries it with the federation its record holds, without reading Azure DevOps (that read needs ${env.name}'s bootstrap outputs, which only a bootstrap that succeeded has)`,
      federation: fromRecord,
    };
  }
  if (rec === undefined && input.pass === undefined) return { pass: 1, reason: `no bootstrap deployment of ${env.name} yet (${dep})` };
  // After a bootstrap that succeeded, or with --pass 2: the service connections, read from Azure DevOps.
  if (input.federation === undefined) return { pass: "connections" };
  const read = input.federation === "unread" ? undefined : environmentFederation(inst, env.name, input.federation);
  if (read && !read.missing.length) {
    const names = federationConnections(inst, env.name).map(([, connection]) => connection);
    const reason =
      input.pass === "2"
        ? "--pass 2, with the service connections' federation"
        : rec?.pass === 2
          ? `${last} ran pass 2, so this one keeps the service connections' federation`
          : `${last} ran pass 1, and every service connection its federation needs exists now (${names.join(", ")}), so pass 2: their federated credentials`;
    return { pass: 2, reason, federation: { [env.name]: read.federation } };
  }
  const why = read
    ? `Azure DevOps has no issuer and subject of ${read.missing.join(", ")}`
    : "the service connections could not be read from Azure DevOps (the lines above say why)";
  if (fromRecord) {
    return {
      pass: 2,
      reason: `${input.pass === "2" ? "--pass 2" : `${last} ran pass 2`}, and ${why}, so this one deploys the federation its record holds again (what the federated credentials were last deployed with)`,
      federation: fromRecord,
    };
  }
  if (input.pass === "2") {
    throw new CheckFailed(read ? read.problems : [`--pass 2 needs the service connections' federation: ${why}, and ${env.name} has no pass 2 of its own to fall back on${recordLacks}.`]);
  }
  if (rec?.pass === 2) throw new CheckFailed([`${last} ran pass 2, but ${why}${recordLacks}: run this again once Azure DevOps can be read.`]);
  if (read) {
    return {
      pass: 1,
      reason: `${last} ran pass 1, and not every service connection its federation needs exists yet (no ${read.missing.join(", ")}), so pass 1 again; after instance.sh ado connections --apply, run this again for pass 2`,
    };
  }
  return { pass: 1, reason: `${last} ran pass 1, and ${why}, so pass 1 again; once they exist, --pass 2 forces pass 2` };
}

/** --record <file>: the bootstrap deployment's record as instance.sh reads it (a JSON object). */
function recordArg(path: string): Record<string, unknown> {
  const v = readJson(path, 1024 * KiB, "--record");
  if (!isObject(v)) throw new CheckFailed(["--record must be a bootstrap deployment's record (az deployment sub show --query '{state: …, outputs: …, federation: …}'), a JSON object."]);
  return v;
}

export function bootstrapPassFiles(args: { instance: string; env: string; pass?: string; record?: string; federation?: string; federationUnread?: boolean }): BootstrapPassDecision {
  if (args.federation !== undefined && args.federationUnread) throw new UsageError("--federation and --federation-unread exclude each other.");
  const inst = loadCheckedInstanceFile(args.instance);
  return bootstrapPass(inst, args.env, {
    ...(args.pass !== undefined ? { pass: args.pass } : {}),
    ...(args.record !== undefined ? { record: recordArg(args.record) } : {}),
    ...(args.federation !== undefined ? { federation: federationArg(args.federation) } : args.federationUnread ? { federation: "unread" as const } : {}),
  });
}
