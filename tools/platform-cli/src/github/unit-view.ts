import { CheckFailed, parseJsonText } from "../pipeline/common.js";
import { VIEW_MAX_BYTES, allowlistProblem, renderPlatformView } from "../pipeline/view.js";
import type { Instance } from "../provisioning/model.js";
import { isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { CALLER_FILE } from "./caller.js";
import { ENVIRONMENT_VARIABLES, appRepositoryEnvironments } from "./environments.js";
import type { AppRepositoryEnvironment, EnvironmentVariable } from "./environments.js";
import { githubAppTeam } from "./names.js";
import { callerWrites, deleteWrites, seedWrites } from "./app-unit.js";
import { repositoryCreateCall } from "./repository.js";
import { seedOf } from "./seed.js";

/**
 * The offline view of an app's unit `github` (ADR-0048 section 2, ADR-0090 section 5): what `platform github app apply`
 * writes or compares on the app's objects, from instance.yaml, app.yaml and the app's secrets-allowlist.json alone,
 * without reading GitHub or Azure. `platform provisioning units` hashes it into the unit's `i`; nothing writes it.
 *
 *   repository    its name, its marks (the custom properties: saf-instance and saf-delivery, and a website's
 *                 saf-website, ADR-0091 section 4) and app.yaml's default branch: what the phase compares, or for a
 *                 website's mark writes, on a repository that exists. The create call's description (the app's title)
 *                 and visibility are written once, by the create, and never changed after, so they are no input
 *   team          its name and the instance's mark in its description, which is all the unit reads of a team that
 *                 exists; the description's text (instance.yaml productName in it) and privacy are the create's
 *   environments  each of appRepositoryEnvironments as the unit writes and compares it: its name, reviewers,
 *                 self-review, no bypass and its one branch pattern, and its variables: the tenant and the subscription, and
 *                 AZURE_CLIENT_ID as a fixed placeholder (the delivery identity's client ID comes from the landing
 *                 zone's outputs, which only Azure knows). Not its `why`, which is the plan's log text
 *   view          SAF_PLATFORM's SHA-256 and size (src/pipeline/view.ts): instance.yaml's and app.yaml's keys that
 *                 delivery reads
 *   seed          the caller file's path, whose presence on the default branch is what the phase checks. Not the
 *                 seed's content: it is written once, while the caller isn't on the default branch, which is never
 *                 the case for an app with a tag (its unit finished, so its seed did), and a new app's unit runs
 *                 anyway. So the app's title (the starter names it) or a new starter changes no `i`. Nor the release
 *                 the caller names: that is the unit's record's version, and the unit moves the caller to this core
 *                 whenever it runs (ADR-0092 sections 1 and 2)
 *   teamAccess    the team's write once the caller is on the default branch
 *
 * The first three are the phase repository's objects, the last three the phase delivery's (githubUnitI hashes each
 * phase on its own).
 *
 * `writes`: the calls each object costs when it is written from nothing, for the write budget of ADR-0090 section 16:
 * the repository and the team (2), per instance environment its repository environments' environment, branch policy
 * and three variables (5 each), the view and its hash (2), the seed (a blob per binary file, the tree, the commit, the
 * ref's update) and the team's write (1). Their sum is newRepositoryWrites plus newDeliveryWrites (a test holds them
 * equal). A website's `mark` (1) is the write of saf-website on a repository made before it (ADR-0091 section 4): a
 * new website's create call sets it, so it isn't in that sum. The plan counts it for a website whose phase repository
 * runs: with a record when that phase's part of `i` moved, and always without one, since the repository may exist
 * already (the owner's first repository, or a unit that never finished). `remove` is what a decommissioned app's delete
 * writes (ADR-0092 section 4), which the plan counts only for the delete; it isn't in that sum either. Nor is `caller`,
 * the upgrade's commits of the caller (ADR-0092 section 2, callerWrites: 3, a website's 6 with its draft), which the
 * plan counts for an outdated unit (githubWritesOf): a new app's seed writes its caller.
 */

/** The writes of the unit's objects, each written from nothing. */
export interface GithubWrites {
  /** The repository and the team (phase repository). */
  repository: number;
  /** Per instance environment of the app: its repository environments, each with its branch policy and variables. */
  environments: Record<string, number>;
  /** SAF_PLATFORM and saf-platform-view (phase delivery). */
  view: number;
  /** The seed's commit (phase delivery). */
  seed: number;
  /** The team's write (phase delivery). */
  teamAccess: number;
  /** A website only: saf-website on its repository when it lacks it (phase repository; never a new website's write). */
  mark?: number;
  /**
   * A decommissioned app's delete (ADR-0092 section 4, deleteWrites): Actions off, its repository environments, the
   * platform data, the team's read and its name, the repository's name or its delete. Never a new app's write.
   */
  remove?: number;
  /**
   * The upgrade's commits of the caller (phase delivery, ADR-0092 section 2, callerWrites): on the default branch, and a
   * website's on draft, counted whether it exists or not. Never a new app's write: its seed writes the caller.
   */
  caller?: number;
}

export interface GithubOfflineView {
  view: Record<string, unknown>;
  writes: GithubWrites;
}

/** The view's writes: SAF_PLATFORM and saf-platform-view (ADR-0090 section 8). */
export const VIEW_WRITES = 2;

/** The fixed date the seed is rendered with offline (for its writes; no date changes how many). */
export const OFFLINE_SEED_DATE = "2000-01-01";
/** AZURE_CLIENT_ID in the view: the landing zone's output, which only Azure knows. */
const OFFLINE_CLIENT_ID = "00000000-0000-0000-0000-000000000000";

/** What the view holds of a repository environment: what the unit writes or compares, not its log text (`why`). */
export function unitEnvironment(e: AppRepositoryEnvironment, variables: Record<EnvironmentVariable, string>): Record<string, unknown> {
  return { name: e.name, reviewers: e.reviewers, preventSelfReview: e.preventSelfReview, branch: e.branch, canAdminsBypass: e.canAdminsBypass, variables };
}

/**
 * The phase repository's writes alone (the phase delivery's 0), from nothing: what a new app's unit writes when its
 * view can't be rendered, as the phase repository runs before the phase delivery fails.
 */
export function repositoryPhaseWrites(inst: Instance, app: AppData): GithubWrites {
  const writes: GithubWrites = { repository: 2, environments: {}, view: 0, seed: 0, teamAccess: 0, ...(isWebsite(app) ? { mark: 1 } : {}), remove: deleteWrites(inst, app) };
  for (const e of appRepositoryEnvironments(inst, app)) writes.environments[e.environment] = (writes.environments[e.environment] ?? 0) + 2 + ENVIRONMENT_VARIABLES.length;
  return writes;
}

/**
 * The view and the writes of an app's unit `github`. `allowlistText`: apps/{slug}/secrets-allowlist.json in
 * platform-config, when it has one. Throws CheckFailed when the objects can't be rendered (the unit then has no `i`,
 * always runs and never finishes, as it would refuse to write them too): a view above GitHub's 48,000 bytes, an
 * allowlist that isn't one, an app without a starter, an instance without tenantId.
 */
export function githubOfflineView(inst: Instance, app: AppData, opts: { allowlistText?: string; templatesDir?: string } = {}): GithubOfflineView {
  const prefix = inst.naming.prefix;
  const create = repositoryCreateCall(inst, app);
  if (!inst.tenantId) throw new CheckFailed(["instance.yaml has no tenantId: the environments' variables name the tenant."]);
  const tenantId = inst.tenantId;
  const environments = appRepositoryEnvironments(inst, app).map((e) => {
    const subscriptionId = inst.environments.find((x) => x.name === e.environment)?.subscriptionId;
    if (!subscriptionId) throw new CheckFailed([`instance.yaml has no environment ${e.environment}.`]);
    return unitEnvironment(e, { AZURE_CLIENT_ID: OFFLINE_CLIENT_ID, AZURE_TENANT_ID: tenantId, AZURE_SUBSCRIPTION_ID: subscriptionId });
  });
  const file = `apps/${app.slug}/secrets-allowlist.json`;
  let secretsAllowlist: unknown;
  if (opts.allowlistText !== undefined) {
    secretsAllowlist = parseJsonText(opts.allowlistText, `${file} in platform-config`);
    const problem = allowlistProblem(secretsAllowlist, `${file} in platform-config`);
    if (problem) throw new CheckFailed([problem]);
  }
  const platformView = renderPlatformView({ instance: inst, app, ...(secretsAllowlist !== undefined ? { secretsAllowlist } : {}) });
  if (platformView.bytes > VIEW_MAX_BYTES) throw new CheckFailed([`the view of ${app.slug} has ${platformView.bytes} bytes, more than GitHub takes in a variable (${VIEW_MAX_BYTES}, GH-39).`]);
  // Rendered for its writes (a new app's seed) and to refuse an app without a starter; its content is no input.
  const seed = seedOf(inst, app, { ...(opts.templatesDir ? { templatesDir: opts.templatesDir } : {}), date: OFFLINE_SEED_DATE });
  const team = githubAppTeam(prefix, app.slug);
  const view = {
    repository: { name: create.body.name, marks: create.body.custom_properties, defaultBranch: app.repository.defaultBranch ?? "main" },
    team: { name: team, mark: `[saf-instance=${prefix}]` },
    environments,
    view: { sha256: platformView.sha256, bytes: platformView.bytes },
    seed: { caller: CALLER_FILE },
    teamAccess: { team, permission: "push" },
  };
  return { view, writes: { ...repositoryPhaseWrites(inst, app), view: VIEW_WRITES, seed: seedWrites(seed), teamAccess: 1, caller: callerWrites(app) } };
}

/**
 * Every write of the unit's objects, each written from nothing (a new app, whose create call sets a website's mark, and
 * whose seed writes the caller: never `remove` or `caller`).
 */
export const allWrites = (w: GithubWrites): number => w.repository + Object.values(w.environments).reduce((a, b) => a + b, 0) + w.view + w.seed + w.teamAccess;
