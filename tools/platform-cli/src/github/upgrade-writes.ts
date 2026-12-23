import { formatUnitTag, githubWritesOf } from "../provisioning/units.js";
import type { AppDecision, DesiredApp, EnvDecision } from "../provisioning/units.js";
import type { Instance } from "../provisioning/model.js";
import type { AppData } from "../validate-app.js";
import { callerWrites } from "./app-unit.js";
import { VIEW_WRITES, repositoryPhaseWrites } from "./unit-view.js";

/** A tag of the unit github that the plan reads as outdated: githubWritesOf counts both halves whatever `i` is. */
const OUTDATED_TAG = formatUnitTag("v0.0.0", "0".repeat(12), "2000-01-01");

/**
 * About what an app's upgrade on GitHub writes (ADR-0092 section 1): what the plan counts for an app whose unit `github`
 * is outdated (githubWritesOf), from the definitions alone. The portal's Upgrades page tells from it how many hours of
 * GitHub's write budget a selection of apps takes, so it counts what each run's plan admits for the app (ADR-0090
 * section 16) and changes whenever that does. The objects only a new app writes (its repository, team, seed and the
 * team's write) are not in it: an app being upgraded has them. The upgrade's commits of the caller are (ADR-0092
 * section 2: 3, a website's 6 with its draft).
 */
export function githubUpgradeWrites(inst: Instance, app: AppData): number {
  const phase = repositoryPhaseWrites(inst, app);
  const env: EnvDecision = {
    plan: "ok",
    resourceGroup: null,
    filesTag: null,
    files: null,
    legacyTag: null,
    entraSingleHost: false,
    units: { github: { run: true, reasons: ["template"], details: [], tag: OUTDATED_TAG, record: null, outdated: true, held: false, waits: [], rebase: null } },
  };
  const decision: AppDecision = {
    ado: { run: false, reasons: [], details: [] },
    github: { run: true, reasons: ["template"], details: [], writes: 0, admitted: true },
    environments: Object.fromEntries(Object.keys(phase.environments).map((e) => [e, env])),
  };
  const want: DesiredApp = { ado: null, github: "0".repeat(64), githubWrites: { ...phase, view: VIEW_WRITES, caller: callerWrites(app) }, files: "0".repeat(64), environments: {}, problems: [] };
  return githubWritesOf(decision, want);
}
