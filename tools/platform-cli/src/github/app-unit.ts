import { decommissionSettings } from "../decommission.js";
import type { DecommissionInstanceView } from "../decommission.js";
import { CheckFailed, isObject, own, parseJsonText } from "../pipeline/common.js";
import { oneAdministratorOf, selfApprovalRow } from "../onboarding/one-administrator.js";
import { instanceDefault } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { compareVersions, isCoreVersion } from "../provisioning/units.js";
import { Blocked, Reported, WaitingFor, applyStep, exitCode, planStep } from "../scm/items.js";
import type { Item, StepPlan } from "../scm/items.js";
import { WEBSITE_DRAFT_BRANCH, isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { PLATFORM_VIEW_VARIABLE, VIEW_MAX_BYTES, allowlistProblem, renderPlatformView } from "../pipeline/view.js";
import { MAX_TOKEN_REPOSITORIES, MintRefused } from "./automation.js";
import type { AutomationApp, Permissions, Reach, ReachedRepository } from "./automation.js";
import { CALLER_FILE, callerWorkflow, parseCaller, renderCaller, seedWaitsFor } from "./caller.js";
import type { GithubAnswer, GithubClient, GithubPacer, RateLimit } from "./client.js";
import { ENVIRONMENT_VARIABLES, EVERY_BRANCH, adminBypassOff, appRepositoryEnvironments, branchPolicies, branchesShown, environmentBody, environmentDiffs, selfApprovalOf, variableDiffs } from "./environments.js";
import type { AppRepositoryEnvironment, EnvironmentVariable } from "./environments.js";
import { githubAppTeam, githubCallerFile, githubDeliveryProperty, githubInstanceProperty, githubPlatformTeam, githubPlatformViewProperty, githubWebsiteProperty, githubWorkflowsRuleset } from "./names.js";
import { lackingMarks, propertyValues, repositoryCreateCall, requiredMarks, websiteMarkProblem, websitePropertyProblem } from "./repository.js";
import { seedOf } from "./seed.js";
import type { Seed } from "./seed.js";

/**
 * The unit `github` of an app or website (ADR-0090 section 5), applied as the automation App by `platform github app
 * plan|apply`, over the batch of apps its job got (ADR-0088 section 6: one call over a list).
 *
 * Phase `repository` (job `github_repository`, after the landing zones' first pass), per app:
 *
 *   repository     {prefix}-{slug}, created with its marks in one call (repositoryCreateCall: auto_init, saf-instance
 *                  and saf-delivery, section 6, and a website's saf-website, ADR-0091 section 4) while the automation
 *                  App's installation holds at least one repository; a repository it creates is in its installation
 *                  at once (GH-36), and GitHub's answer must carry every mark of the call (custom_properties, GH-38),
 *                  or nothing more is written to it. A website's create waits until the organisation defines
 *                  saf-website (B33). An existing one must carry saf-instance and saf-delivery: one without them is
 *                  refused and never marked here (GH-15). An app's that carries saf-website = the prefix is refused
 *                  too: the mark of a website takes it out of the ruleset {prefix}-checks (fails open), and only an
 *                  organisation owner takes it away (websiteMarkProblem). Archived, or another default branch than
 *                  app.yaml's: blocked. A team of the app's name that isn't the instance's blocks the create, so no
 *                  repository is left behind.
 *   mark           an existing website's saf-website = the prefix (ADR-0091 section 4), written when it lacks it, with
 *                  a token of its own (`property` below), once the organisation defines it (waiting for B33 until
 *                  then). Without it the website stays inside {prefix}-checks, and its live push is refused (fails
 *                  closed).
 *   team           {prefix}-{slug}, closed, marked [saf-instance={prefix}] in its description (a team of that name
 *                  without the mark is never taken over), without access to the repository: phase delivery gives
 *                  its write after the seed. In people: manual the platform team keeps its members on GitHub (section
 *                  14); linking it to the app's Entra group in emu and teamSync is US16.19.
 *   approvals      with approvals.allowSelfApproval and an environment the platform team reviews: says that a member
 *                  of the platform team, its only reviewers, may approve a deploy of a run they started themselves
 *                  there, one administrator as the recorded choice on an instance with production (ADR-0085 section
 *                  3), as `platform ado plan` does; reads and writes nothing.
 *   environment    each of appRepositoryEnvironments: its reviewers (the platform team in an environment of kind prod,
 *                  self-review as approvals.allowSelfApproval says), deployment branches by policy, no wait timer, no
 *                  administrator's bypass;
 *   branch-policy  exactly the environment's branch pattern: every branch in an app's build environment, the default
 *                  branch in its promotion environments and their {env}-preview (ADR-0091 section 2);
 *   variables      AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID of the app's delivery identity in that
 *                  environment (--lz-outputs), which signs in there through its federated credential (section 11).
 *
 * Phase `delivery` (job `github_delivery`, after the releases), per app whose repository the installation reaches:
 *
 *   repository     as the phase repository left it: saf-instance and saf-delivery, an app's without saf-website,
 *                  not archived, app.yaml's default branch. A repository the installation doesn't reach waits (phase
 *                  repository creates it first).
 *   platform-data  the view (src/pipeline/view.ts, ADR-0090 section 8): the repository variable SAF_PLATFORM and its
 *                  SHA-256 in the custom property saf-platform-view, each written only when it differs, both in one
 *                  step of the pacer (GithubPacer.step: both writes or neither, the run's stop never between them),
 *                  the hash first, so a refused first write leaves the old pair. A view above 48,000 bytes is refused
 *                  before any write (GH-39). Before the hash's write the property's definition is read once per run:
 *                  undefined (GitHub's 404), the app waits for an organisation owner, who re-runs instance.sh github
 *                  organization --apply (B33).
 *   seed           while the caller file (.github/workflows/saf-delivery.yml) isn't on the default branch: one commit
 *                  through the Git database (section 7), the ref, a blob per binary file, the tree (text inline, the
 *                  starter and the caller, src/github/seed.ts), the commit without an author, the ref's update. Never
 *                  once the caller is there; a run stopped after the commit seeds again. Written after the platform
 *                  data, as its push starts the first delivery, and only once {prefix}-workflows holds the repository
 *                  and the core release ships the workflow the caller calls (seedWaitsFor: an app's saf-delivery.yml
 *                  comes with US16.14; until then the seed and the team's write wait, and the provisioning plan
 *                  doesn't run the app's unit at all).
 *   caller         the caller at this core release (ADR-0092 section 2: a run of the unit is the app's upgrade, and the
 *                  caller is one of its objects), on the default branch of a seeded repository, and on a website's
 *                  draft when that branch exists (ADR-0080: its caller runs there too), each a row of its own: the
 *                  text on the branch (the seed row's read of the default branch, without a ref; the draft's by its
 *                  branch ref, then at that commit, so a tag of the name is never read) compared with this release's
 *                  (renderCaller). A newer release's is left alone (a rollback moves callers back with US17.17).
 *                  Another text, an older release's in an upgrade, is moved by one commit of the
 *                  automation App through the Git database: a tree on the head commit's tree (base_tree) that changes
 *                  only the caller, inline (no blob), the commit without an author, with [skip ci] in its subject so
 *                  that its push starts no run, and the ref's update, never forced: CALLER_COMMIT_WRITES. Planned and
 *                  written only after the platform data and the seed row (a row above blocked or failed holds it), the
 *                  draft's after the default branch's; nothing while the seed writes the caller (it is this
 *                  release's; the row ends as the seed does), and never to a workflow this release doesn't ship
 *                  (seedWaitsFor). A branch that moved after the head was read refuses the update, and one deleted
 *                  meanwhile has no ref: the row waits, nothing is forced, and the next run builds the commit again on
 *                  the new head. A run stopped before the ref's update leaves the branch
 *                  as it was, and the next run writes the caller (ADR-0092, Risks). Verify in sandbox: GH-30 ([skip
 *                  ci] honoured for the App's commit under {prefix}-workflows and {prefix}-checks, the draft).
 *   team-access    the team's write on the repository, once the caller is on the default branch: right after the seed
 *                  in the run that seeds, or checked and repaired on every run of a seeded repository, and only while
 *                  the organisation ruleset {prefix}-workflows holds the repository (its caller file can't be changed
 *                  by a push, sections 5 and 7): until then the row waits for an organisation owner's step (B46), and
 *                  a team that holds more keeps it. No one but the automation App pushes before the seed, so the seed
 *                  never finds anyone's work on GitHub's first commit (ADR-0090 sections 5 and 7 as amended 2026-12-10).
 *
 * A row that depends on another (an environment's branch policy and variables on it, the seed on the platform data,
 * a caller on the platform data and the seed, a website's draft on its default branch's, team-access on the seed)
 * isn't planned or written while that row is blocked or failed. The seed's row is planned
 * anyway, so a seeded repository says so and its team's write is still checked; it writes nothing after a platform
 * data row that is blocked or failed.
 *
 * Action `delete` (ADR-0092 section 4; phase repository, job `github_repository`): a decommissioned app's objects, in
 * this order, each after the one above (a row blocked or failed holds the rest, so a run that stopped part-way finds
 * every object under its old name), each idempotent (gone counts as done):
 *
 *   repository     found in the installation's list by its name, marked saf-instance = the prefix (one without the
 *                  mark isn't the instance's: blocked, never touched), not archived; absent from the list, it is read by
 *                  that name (findMoved): GitHub's redirect (301) means renamed, and nothing is ever looked up under a
 *                  new name (ADR-0061). A 404 is no proof it's gone: an installation token gets it for a private
 *                  repository the installation doesn't hold too. The team tells: the delete renames it before the
 *                  repository, so while {prefix}-{slug} is still the instance's under its name, the app waits for an
 *                  organisation owner (the repository selected on the installation's page, or, deleted by hand, the
 *                  team renamed by hand); once no instance's team has the name, the 404 is gone. Left: a repository that
 *                  leaves the installation after the team's rename and before its own row reads gone too
 *   actions        the repository's Actions off (actionsSwitch: read, and written only when on)
 *   environment    each of appRepositoryEnvironments, by its name only: deleted
 *   platform-data  the repository variable SAF_PLATFORM: deleted
 *   team-access    the team's access to the repository: read (ADR-0061 gives the repository to the team), before its
 *                  name goes, so a run stopped after the rename never leaves its write behind
 *   team           {prefix}-{slug}, the instance's (its mark): renamed {prefix}-{slug}-deleted-{requestedOn}, with
 *                  -i{incarnation} above incarnation 0 and -2 to -9 while GitHub answers that the name is taken
 *                  (githubDeletedName); done once no team has the old name. One without the mark is left alone
 *   rename|delete  the repository, last: renamed as the team, and kept with its marks (instance.yaml
 *                  decommission.repository keep); or, with delete, deleted under its own name, and when the
 *                  organisation's setting refuses that (403) renamed and kept with a warning row
 *
 * Nothing needs the landing zone's outputs: every name comes from naming. The app's result says `gone` when every row
 * read its object gone, or as it should be, and wrote nothing: step 2 and the resumed path run the same rows, and the
 * landing zone's record goes only after such a run (record.sh, ADR-0092 section 5). An installation without
 * repositories makes the delete wait as any app (every repository answers 404 to it; the plan holds it, installationWaits).
 * Verify in sandbox: GH-49 (the delete under the organisation's setting, GitHub's answers to a taken name and to a
 * renamed repository's old name).
 *
 * Actions `retire` and `restore` (ADR-0092 section 3; phase repository, job `github_repository`): a retired app's
 * repository's Actions off, and on again once its decommissioning was cancelled. Nothing else is read or written, so the
 * unit's objects stay as the app's last upgrade left them:
 *
 *   repository     found in the installation's list by its name, marked saf-instance = the prefix (one without the
 *                  mark isn't the instance's: blocked, never touched), not archived. Absent from the list, the team tells
 *                  (as for the delete): the instance's team {prefix}-{slug} means the unit made the repository, which
 *                  the installation no longer reaches, so the app waits for an organisation owner; no team of the app's
 *                  means the unit never made them, and there is nothing to switch
 *   actions        the repository's Actions off (retire) or on (restore): actionsSwitch, read with administration read,
 *                  written only when they differ (0 or 1 write). An organisation's policy for every repository refuses
 *                  the write: the row fails with the owner's step (GH-48)
 *
 * The app's result says `actions` off or on once the run left them so (or found nothing to switch); record_<env> writes
 * or removes the tag saf-u-actions from it. Action `apply` with `restore` (the unit applies in Cancel's run) adds the same
 * actions row after the repository's (a repository created in this run has GitHub's default, on). Retire refuses an app
 * without its decommission block, restore one with it.
 *
 * Before the first call into a repository the reach check runs once (ADR-0086 section 3): no installation, or one
 * without repositories, makes every app wait (exit 3) for an owner's first repository (B47); one on all repositories,
 * platform-config or core makes the unit call nothing (exit 1). Each object is written only when it differs from what
 * GitHub holds, by a paced client: writes one at a time, a second apart, and an answer of a rate limit stops the run's
 * calls, its apps waiting (section 16).
 *
 * Tokens (ADR-0081 sections 3 and 6, GH-7; ADR-0090 section 5), each scoped to the repositories of its calls:
 *
 *   reach    metadata read over the whole installation: the list of its repositories (automation.ts).
 *   reads    one token per batch of existing repositories (at most 500), read permissions only (READ; in phase
 *            delivery DELIVERY_READ: the variable, the caller file, the marks and the hash, the team and its
 *            repositories, the property's definition). A new repository's app reads only organisation objects (its
 *            team, the platform team): ORG_READ, which no repository can narrow. A batch with a website also reads
 *            the definition of saf-website (WEBSITE_READ).
 *   create   administration and the organisation's custom properties (CREATE), over the whole installation: the
 *            repository doesn't exist yet, so no token can name it. The one token of the unit that isn't narrower.
 *   writes   one token per app, minted only when one of its rows writes: that one repository and the permissions of
 *            the rows that write. An app that changed nothing mints none. GitHub's 422 to it (the repository left the
 *            installation, or the installation hasn't accepted a permission the rows need, such as actions_variables)
 *            makes that app wait; the others go on.
 *   property phase delivery's hash write, and phase repository's write of an existing website's mark: one token
 *            per app and write, organization_custom_properties write only, naming that one repository (ADR-0090
 *            section 5 as amended 2026-12-10). No other write carries that permission: the seed's, the caller's commit
 *            and the variable's go with the app's write token. Verify in sandbox: GH-42.
 */

export const GITHUB_APP_PHASES = ["repository", "delivery"] as const;
export type GithubAppPhase = (typeof GITHUB_APP_PHASES)[number];
/**
 * apply: the app's objects as the definition says; delete: a decommissioned app's (ADR-0092 section 4); ids: the unit's
 * read-only part for the unit federation, the repository's IDs alone, read and never written (ADR-0092 section 1: a
 * held unit github keeps its objects as its caller's release wrote them); retire and restore: a retired app's
 * repository's Actions off, a cancelled one's on again, nothing else (ADR-0092 section 3).
 */
export const GITHUB_APP_ACTIONS = ["apply", "delete", "ids", "retire", "restore"] as const;
export type GithubAppAction = (typeof GITHUB_APP_ACTIONS)[number];

/** A batch's reads: the marks and rulesets (metadata), environments and branch policies (actions), variables, teams. */
const READ: Permissions = { metadata: "read", actions: "read", environments: "read", members: "read" };
/** A new repository's app: its team and the platform team, organisation objects (members). */
const ORG_READ: Permissions = { metadata: "read", members: "read" };
/**
 * Action ids (ADR-0092 section 1): the repository's custom property values, its marks, and nothing else. GitHub's REST
 * reference names metadata read for that read. Verify in sandbox: GH-30 (the read with this token alone).
 */
const IDS_READ: Permissions = { metadata: "read" };
/** A batch with a website, in phase repository: the definition of saf-website too (ADR-0091 section 4). */
const WEBSITE_READ: Permissions = { organization_custom_properties: "read" };
/**
 * A create call's token: administration, and the organisation's custom properties for the marks it sets (only
 * organisation actors set them, ADR-0081 section 3). Without repositories, as no repository exists yet to name.
 * Verify in sandbox: GH-31 (the unit's tokens as minted here).
 */
const CREATE: Permissions = { metadata: "read", administration: "write", organization_custom_properties: "write" };
/** What each row's write needs, for the app's write token (GitHub's REST reference, read 2026-12-10). */
const TEAM_WRITE: Permissions = { members: "write" };
const ACCESS_WRITE: Permissions = { administration: "write", members: "read" };
const ADMIN_WRITE: Permissions = { administration: "write" };
const VARIABLES_WRITE: Permissions = { environments: "write" };
/**
 * Phase delivery's reads: the marks and the hash (properties/values, metadata), the variable SAF_PLATFORM
 * (actions_variables, GH-39), the caller file on the default branch (contents), the team and its repositories
 * (members) and the definition of saf-platform-view (organization_custom_properties).
 */
const DELIVERY_READ: Permissions = { metadata: "read", actions_variables: "read", contents: "read", members: "read", organization_custom_properties: "read" };
/** The view's variable (actions_variables, GH-39): with the app's write token. */
const VIEW_VARIABLE_WRITE: Permissions = { actions_variables: "write" };
/**
 * The delete's reads of an existing repository (ADR-0092 section 4): its marks (metadata), the Actions switch
 * (administration), its environments (actions, environments), SAF_PLATFORM (actions_variables), the team and its
 * repositories (members). The App holds each of them as write already (section 8: no App gains a permission).
 */
const DELETE_READ: Permissions = { metadata: "read", administration: "read", actions: "read", environments: "read", actions_variables: "read", members: "read" };
/**
 * Actions retire and restore (ADR-0092 section 3), and apply's restore: the repository's marks (metadata) and its Actions
 * switch (administration read; GitHub's REST reference, read 2026-12-10). The App holds administration write already
 * (section 8).
 */
const SWITCH_READ: Permissions = { metadata: "read", administration: "read" };
/**
 * A property value on the repository (the organisation's property values, GH-15): the view's hash, or a website's
 * mark. With a token of its own that holds nothing else (ADR-0090 section 5 as amended 2026-12-10). GH-15 found that
 * permission reaching repositories outside the installation; whether a token minted for one repository narrows it to
 * that one is untested, so the token and the call name the app's own repository only. Verify in sandbox: GH-42.
 */
const PROPERTY_WRITE: Permissions = { organization_custom_properties: "write" };
/**
 * The seed, and the caller's upgrade commit (ADR-0092 section 2): the Git database's writes, and workflows for the
 * caller file under .github/workflows. No permission the App doesn't hold (section 8).
 */
const SEED_WRITE: Permissions = { contents: "write", workflows: "write" };

/** The permissions of a token that serves all of `sets` (write over read), metadata read always. */
export function permissionsOf(sets: readonly Permissions[]): Permissions {
  const out: Record<string, "read" | "write"> = { metadata: "read" };
  for (const s of sets) for (const [k, v] of Object.entries(s)) if (out[k] !== "write") out[k] = v;
  return out;
}

export interface GithubAppInput {
  /** Default: repository. */
  phase?: GithubAppPhase;
  /**
   * Default: apply. delete only with the phase repository, for decommissioned apps (ADR-0092 section 4); ids only with
   * the phase repository and never applied (ADR-0092 section 1); retire (decommissioned apps) and restore (apps without
   * the block) only with the phase repository (ADR-0092 section 3).
   */
  action?: GithubAppAction;
  /**
   * Action apply, phase repository: the slugs of the apps whose decommissioning was cancelled, whose repository's Actions
   * are switched on too (ADR-0092 section 3; `--restore`).
   */
  restore?: readonly string[];
  inst: Instance;
  apps: readonly AppData[];
  /** Phase repository: the delivery identity's client ID per app and environment (--lz-outputs <slug>.<env>=<file>). */
  delivery: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Phase repository: why an app's --lz-outputs couldn't be read (a file that isn't JSON, no deliveryIdentityClientId).
   * That app is blocked before any call and the others go on (ADR-0052).
   */
  deliveryProblems?: Readonly<Record<string, string>>;
  /** Phase delivery: the text of apps/{slug}/secrets-allowlist.json per app that has one in platform-config. */
  allowlists?: Readonly<Record<string, string>>;
  /** Phase delivery: templates/ of the core release, for the seed (default: next to the CLI). */
  templatesDir?: string;
  /**
   * Phase delivery: the workflows the core release ships for a caller to call (default: this release's,
   * RELEASE_WORKFLOWS). A repository whose caller would call another one isn't seeded (seedWaitsFor; the provisioning
   * plan doesn't run its unit at all). The command has no flag for it: a test passes the workflows of a later release.
   */
  coreWorkflows?: readonly string[];
}

export interface GithubAppUnitResult {
  slug: string;
  /** {organisation}/{prefix}-{slug} */
  repository: string;
  /** 0 done, 3 waiting (for a person's step, or for the next run), 1 blocked or failed (exitCode of its rows). */
  exit: number;
  /**
   * The repository's IDs once it exists: the delivery identity's federated credentials name them (repository_id,
   * repository_owner_id; the unit federation, ADR-0090 section 11).
   */
  ids?: { repositoryId: number; ownerId: number };
  /**
   * Action delete only: every row read its object gone, or as the delete leaves it, and none wrote (ADR-0092 sections 4
   * and 5). The landing zone's record waits for a run that says so.
   */
  gone?: boolean;
  /**
   * Actions retire and restore, and apply's restore (ADR-0092 section 3): the repository's Actions as the run left them,
   * off or on (also when there was nothing to switch), also when a later row of an apply waits or fails; absent until
   * they are. record_<env> writes or removes saf-u-actions from it.
   */
  actions?: "on" | "off";
  items: Item[];
}

export interface GithubAppRunResult {
  phase: GithubAppPhase;
  action: GithubAppAction;
  apply: boolean;
  organization: string;
  apps: GithubAppUnitResult[];
  /** The writes the run made (all of them count against GitHub's 500 an hour, section 16). */
  writes: number;
  /** x-ratelimit-* as the installation's last answer stated them. */
  rateLimit?: RateLimit;
  /** Why GitHub's limits stopped the run's calls, if they did. */
  stopped?: string;
}

/**
 * The writes of a new app's phase repository, every object created: the repository, the team (its access comes with
 * phase delivery), and per environment the environment, its branch policy and its three variables. What plan-units
 * budgets for a new app (ADR-0090 section 16); a test holds it to the writes the phase makes.
 */
export function newRepositoryWrites(inst: Instance, app: AppData): number {
  return 2 + appRepositoryEnvironments(inst, app).length * (2 + ENVIRONMENT_VARIABLES.length);
}

/**
 * The writes of a decommissioned app's delete from an app whose objects are all there (ADR-0092 section 4): Actions off,
 * each repository environment, SAF_PLATFORM, the team's read, the team's name, and the repository's name or its delete.
 * What plan-units budgets for step 1 (githubWrites.remove); a test holds it to the writes the delete makes.
 * Not counted, as rare: a rename's retries after a taken name (each 422 a write) and the rename after a refused delete;
 * GitHub's own limit stops the run past the budget (the pacer).
 */
export function deleteWrites(inst: Instance, app: AppData): number {
  return 5 + appRepositoryEnvironments(inst, app).length;
}

/** How many names the rename of a deleted app's team or repository tries: the first, then -2 to -9 (ADR-0061 section 4). */
export const GITHUB_DELETED_NAME_TRIES = 9;
/** GitHub's longest repository name; a team's new name keeps to it too. */
const GITHUB_NAME_MAX = 100;

/**
 * The name a decommissioned app's team or repository gets (ADR-0092 section 4, ADR-0061 section 4), so its own name is
 * free for a new app: {name}-deleted-{requestedOn} (decommission.requestedOn), with -i{incarnation} above incarnation 0,
 * and -{attempt} from the second try on, after GitHub answered that the name is taken. Never cut: a name longer than
 * GitHub's 100 characters returns { problem } (a person renames it).
 */
export function githubDeletedName(name: string, requestedOn: string | undefined, incarnation = 0, attempt = 1): string | { problem: string } {
  if (!requestedOn || !/^\d{4}-\d{2}-\d{2}$/.test(requestedOn)) return { problem: "the app has no decommission.requestedOn to name it with" };
  if (!Number.isSafeInteger(incarnation) || incarnation < 0) return { problem: `the app's incarnation must be an integer >= 0 to name it with, got ${String(incarnation).slice(0, 20)}` };
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > GITHUB_DELETED_NAME_TRIES) throw new CheckFailed([`internal: rename attempt ${attempt}.`]);
  const base = `${name}-deleted-${requestedOn}${incarnation > 0 ? `-i${incarnation}` : ""}`;
  const renamed = attempt === 1 ? base : `${base}-${attempt}`;
  if (renamed.length > GITHUB_NAME_MAX) {
    return { problem: `the new name ${renamed} would have ${renamed.length} characters, GitHub takes ${GITHUB_NAME_MAX}; it is never cut: a person renames it (runbook decommission-app.md), then the next run goes on` };
  }
  return renamed;
}

/**
 * GitHub's 422 says the new name is taken: a repository's "name already exists on this account" (as its create, GH-31),
 * a team's "already exists" or "must be unique". Verify in sandbox: GH-49 (both answers to a taken name).
 */
function nameTaken(json: unknown): boolean {
  const texts: string[] = [];
  const add = (v: unknown): void => void (typeof v === "string" && texts.push(v));
  add(isObject(json) ? own(json, "message") : undefined);
  const errors = isObject(json) ? own(json, "errors") : undefined;
  for (const e of Array.isArray(errors) ? errors : []) {
    if (typeof e === "string") add(e);
    else if (isObject(e)) for (const k of ["message", "code"]) add(own(e, k));
  }
  return texts.some((t) => /already.?exists|already been taken|must be unique/i.test(t));
}

/**
 * A repository's Actions switched to `enabled` (ADR-0092 sections 3 and 4): read (GET /repos/{owner}/{repo}/actions/
 * permissions, Administration read), and written only when it differs (PUT with {enabled}, Administration write): 0 or
 * 1 write. The delete switches them off (section 4), the retire off and Cancel on again (section 3: actions retire and
 * restore, and --restore beside an apply). When the organisation's policy refuses the switch, the row fails with a plain
 * message. Verify in sandbox: GH-48 (the
 * switch under the organisation's policy, and whether a PUT with `enabled` alone keeps the allowed actions).
 */
export async function actionsSwitch(reader: GithubClient, writer: () => GithubClient, org: string, repo: string, enabled: boolean, why: string): Promise<StepPlan> {
  const path = `/repos/${seg(org)}/${seg(repo)}/actions/permissions`;
  const now = await reader.get(path);
  const on = isObject(now) ? own(now, "enabled") : undefined;
  if (typeof on !== "boolean") throw new CheckFailed([`GET ${path}: no "enabled" in the answer.`]);
  const word = (b: boolean): string => (b ? "on" : "off");
  if (on === enabled) return { status: "ok", detail: `${word(on)}: ${why}` };
  return {
    status: "update",
    detail: `${word(on)} -> ${word(enabled)}: ${why}`,
    change: async () => {
      try {
        await writer().write("PUT", path, { enabled });
      } catch (e) {
        if (!(e instanceof CheckFailed) || e instanceof WaitingFor || e instanceof Blocked) throw e;
        throw new CheckFailed([`${e.problems.join(" ")} The organisation's policy for Actions may decide for every repository: an organisation owner lets the repository decide (the organisation's settings, Actions, Policies), and the next run goes on (GH-48).`]);
      }
    },
  };
}

/** The seed's writes: a blob per binary file, the tree, the commit and the ref's update (ADR-0090 section 7). */
export const seedWrites = (seed: Seed): number => seed.files.filter((f) => f.binary).length + 3;

/**
 * The writes of the upgrade's commit of the caller on one branch (ADR-0092 section 2): the tree on the head's tree,
 * the commit and the ref's update. The caller is text, inline in the tree, so it takes no blob of its own; the reads
 * before them (the branch's ref, the head commit's tree) count against the requests of the hour, not the writes.
 */
export const CALLER_COMMIT_WRITES = 3;

/**
 * What the upgrade's commits of the caller write (ADR-0092 section 2): an app's on its default branch, a website's on
 * `draft` too. Whether a website has a `draft` only GitHub knows, so the plan counts it always (an upper bound, as the
 * write budget wants: ADR-0090 section 16). githubWritesOf counts it for an outdated unit.
 */
export const callerWrites = (app: Pick<AppData, "kind">): number => CALLER_COMMIT_WRITES * (isWebsite(app) ? 2 : 1);

/** GitHub's instruction that skips the workflows of a push (ADR-0092 section 2): in the upgrade commit's subject. */
export const SKIP_CI = "[skip ci]";

/**
 * The message of the upgrade's commit of the caller (ADR-0092 section 2), core's text alone. [skip ci] in its subject
 * makes GitHub start no run for the push: in an upgrade the same provisioning run upgrades the app's units whose
 * templates changed, `release` among them, and the app's next push is its first delivery on the release. Only the
 * automation App writes this commit, and only to the caller, which nobody else may change ({prefix}-workflows).
 */
export function callerCommitMessage(inst: Instance, app: AppData): string {
  const v = inst.coreVersion;
  return [
    `Move the ${isWebsite(app) ? "publishing" : "delivery"} of ${app.slug} to core ${v} ${SKIP_CI}`,
    "",
    `The instance's automation App moved the caller ${CALLER_FILE} to core's ${callerWorkflow(app)} at ${v}, with the app's other GitHub objects, in the app's upgrade (ADR-0092 section 2). The commit changes nothing else and starts no run: the next push is the first on ${v}.`,
  ].join("\n");
}

/** A file's text from GitHub's contents API (GET /repos/{owner}/{repo}/contents/{path}: base64, wrapped). */
function fileText(answer: unknown, label: string): string {
  const content = str(answer, "content");
  if (str(answer, "type") !== "file" || str(answer, "encoding") !== "base64" || content === undefined) {
    throw new CheckFailed([`${label}: GitHub's answer holds no file content (type file, encoding base64), so the caller can't be compared and nothing is written.`]);
  }
  return Buffer.from(content, "base64").toString("utf8");
}

/**
 * The writes of a new app's phase delivery: the view and its hash (section 8), the seed, then the team's write. What
 * plan-units budgets for it (section 16); a test holds it to the writes the phase makes. The plan doesn't run an app
 * whose seed waits for a later core release (seedWaitsFor), so this counts the seed.
 */
export function newDeliveryWrites(inst: Instance, app: AppData, opts: { templatesDir?: string } = {}): number {
  return 2 + seedWrites(seedOf(inst, app, opts)) + 1;
}

const num = (o: unknown, k: string): number | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
};
const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};
const seg = (s: string): string => encodeURIComponent(s);
/** "a=x and b=y", "a=x, b=y and c=z". */
const marksOf = (marks: Record<string, string>): string => {
  const all = Object.entries(marks).map(([k, v]) => `${k}=${v}`);
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)!}` : all.join("");
};
const permissionsText = (p: Permissions): string =>
  Object.entries(p)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");

/**
 * Whether the organisation ruleset {prefix}-workflows holds the repository: GitHub's rulesets of the repository, its
 * organisation's included (GET /repos/{owner}/{repo}/rulesets, includes_parents, target push; metadata read), list it
 * active. The unit gives no team write and the seed writes nothing before it does (ADR-0090 sections 5 and 7). Verify
 * in sandbox: GH-31 (the App's token lists the organisation's push ruleset there).
 */
export async function workflowsRulesetHolds(client: GithubClient, org: string, repo: string, prefix: string): Promise<boolean> {
  const list = await client.list(`/repos/${seg(org)}/${seg(repo)}/rulesets`, { includes_parents: "true", targets: "push" });
  return list.some((r) => str(r, "name") === githubWorkflowsRuleset(prefix) && str(r, "source_type") === "Organization" && str(r, "enforcement") === "active");
}

/** The app's team as GitHub holds it. */
type TeamFound = { state: "missing" } | { state: "ours"; id: number; slug: string } | { state: "foreign" };

interface AppRun {
  app: AppData;
  name: string;
  full: string;
  items: Item[];
  /** The repository as the installation listed it, when it did. */
  found?: ReachedRepository;
  /** The repository, once it exists and is usable (read from the installation, or created now). */
  repo?: ReachedRepository;
  created?: boolean;
  /** The repository row isn't usable, or GitHub's limits stopped the run: nothing more for this app. */
  done?: boolean;
  /** Every row of the app ran. */
  finished?: boolean;
  teamFound?: TeamFound;
  team?: { id: number; slug: string };
  /** The app's write token: its repository, and the permissions of its rows that write. */
  writer?: GithubClient;
  /** An existing repository's custom property values, as its repository row read them. */
  props?: Map<string, unknown>;
  /** Phase delivery: the seed row plans the seed, so the team's write comes after it. */
  seeding?: boolean;
  /** Phase delivery: the caller on the default branch as the seed row read it (GitHub's contents answer), once seeded. */
  callerAnswer?: unknown;
}

/**
 * A row to plan: its object, the permissions its write needs (or, for a row that writes only what differs, a function
 * that says so once it is planned), and the row (by index) it depends on. `planPast`: the row is planned even when
 * that one is blocked or failed (its plan gets it and decides), and still doesn't write then. `chain`: the row depends
 * on every row above it, none of which may be blocked or failed, also one that had nothing to write (the delete's
 * order, ADR-0092 section 4). `follows`, asked once the row is planned: its ok stands for a write of a row above (the
 * caller while the seed writes it), so on apply it ends blocked as that row does, never ok for a write that didn't
 * happen.
 */
interface Spec {
  kind: string;
  name: string;
  fn: (dep?: Item) => Promise<StepPlan>;
  needs: Permissions | (() => Permissions);
  after?: number;
  planPast?: true;
  chain?: true;
  follows?: () => boolean;
}

/** A planned row. */
interface Row {
  item: Item;
  change?: () => Promise<void>;
  needs?: Permissions;
  after?: Item;
  /** A `chain` row: the rows above it. */
  above?: Item[];
  /** Its ok stands for a write of a row above (Spec.follows). */
  follows?: true;
}

/** A row ended blocked, or its write failed: the rows that depend on it neither plan nor write. */
const unusable = (i: Item): boolean => i.status === "blocked" || (i.result !== undefined && i.result !== "done");

/** The phase repository of every app of the batch (see the module's comment). */
export class GithubAppUnit {
  private readonly org: string;
  private readonly prefix: string;
  private readonly phaseName: GithubAppPhase;
  /** Action delete (ADR-0092 section 4): a decommissioned app's objects, phase repository only. */
  private readonly deleting: boolean;
  /** Action ids (ADR-0092 section 1): the repository row alone, read; phase repository only, never applied. */
  private readonly idsOnly: boolean;
  /** Actions retire (false) and restore (true), ADR-0092 section 3: the Actions switch alone; phase repository only. */
  private readonly switchTo: boolean | undefined;
  /** Action apply's restore: the slugs whose repository's Actions are switched on too. */
  private readonly restoring: ReadonlySet<string>;
  private platform: { id: number; slug: string } | undefined;
  /** Phase delivery: the check of saf-platform-view's definition, read once per run before the first hash write. */
  private viewProperty: Promise<void> | undefined;
  /** Phase repository: the check of saf-website's definition, read once per run before a website's mark is written. */
  private websiteProperty: Promise<void> | undefined;

  constructor(
    private readonly session: AutomationApp,
    private readonly pacer: GithubPacer,
    private readonly input: GithubAppInput,
    private readonly apply: boolean,
  ) {
    const gh = input.inst.scm.github;
    if (input.inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
    this.org = gh.organization;
    this.prefix = input.inst.naming.prefix;
    this.phaseName = input.phase ?? "repository";
    this.deleting = input.action === "delete";
    if (this.deleting && this.phaseName !== "repository") throw new CheckFailed(["internal: the delete runs in the phase repository (ADR-0092 section 4)."]);
    this.idsOnly = input.action === "ids";
    if (this.idsOnly && (this.phaseName !== "repository" || apply)) throw new CheckFailed(["internal: the repository's IDs are read in the phase repository and never applied (ADR-0092 section 1)."]);
    this.switchTo = input.action === "retire" ? false : input.action === "restore" ? true : undefined;
    if (this.switchTo !== undefined && this.phaseName !== "repository") throw new CheckFailed(["internal: the Actions switch runs in the phase repository (ADR-0092 section 3)."]);
    this.restoring = new Set(input.restore ?? []);
    if (this.restoring.size && ((input.action ?? "apply") !== "apply" || this.phaseName !== "repository")) {
      throw new CheckFailed(["internal: restore goes with the action apply in the phase repository (ADR-0092 section 3)."]);
    }
  }

  private repoPath(name: string): string {
    return `/repos/${seg(this.org)}/${seg(name)}`;
  }

  async run(): Promise<GithubAppRunResult> {
    const runs: AppRun[] = this.input.apps.map((app) => {
      const name = `${this.prefix}-${app.slug}`;
      return { app, name, full: `${this.org}/${name}`, items: [] };
    });
    for (const r of runs) {
      const problem = this.input.deliveryProblems?.[r.app.slug];
      if (problem === undefined) continue;
      r.items.push({ status: "blocked", kind: "lz-outputs", name: r.full, detail: `${problem} Nothing of the app is written; the others go on.` });
      r.done = true;
    }
    // The delete is for a decommissioned app alone: one without the block in app.yaml is never deleted.
    for (const r of this.deleting ? runs : []) {
      if (r.app.decommission?.requestedOn) continue;
      r.items.push({ status: "blocked", kind: "decommission", name: r.full, detail: "app.yaml has no decommission block: only a decommissioned app's objects are deleted (ADR-0056), so nothing of it is; the others go on." });
      r.done = true;
    }
    // The Actions switch (ADR-0092 section 3): off for a decommissioned app alone, on for an app without the block alone.
    for (const r of runs) {
      if (r.done) continue;
      const decommissioned = !!r.app.decommission?.requestedOn;
      const detail =
        this.switchTo === false && !decommissioned
          ? "app.yaml has no decommission block: only a retired app's repository's Actions are switched off (ADR-0092 section 3), so nothing of it is; the others go on."
          : (this.switchTo === true || this.restoring.has(r.app.slug)) && decommissioned
            ? "app.yaml has a decommission block: a retired app's repository's Actions stay off until its decommissioning is cancelled (ADR-0092 section 3), so nothing of it is switched on; the others go on."
            : undefined;
      if (!detail) continue;
      r.items.push({ status: "blocked", kind: "decommission", name: r.full, detail });
      r.done = true;
    }
    const open = runs.filter((r) => !r.done);
    if (open.length) await this.phase(open);
    return {
      phase: this.phaseName,
      action: this.input.action ?? "apply",
      apply: this.apply,
      organization: this.org,
      apps: runs.map((r) => ({
        slug: r.app.slug,
        repository: r.full,
        exit: exitCode(r.items),
        ...(r.repo && !this.deleting ? { ids: { repositoryId: r.repo.id, ownerId: r.repo.ownerId } } : {}),
        // Every row read its object gone or as the delete leaves it, and none wrote.
        ...(this.deleting ? { gone: r.finished === true && r.items.every((i) => i.status === "ok" && i.result === undefined) } : {}),
        ...this.switchedOf(r),
        items: r.items,
      })),
      writes: this.pacer.writes,
      ...(this.pacer.rate ? { rateLimit: this.pacer.rate } : {}),
      ...(this.pacer.stopped ? { stopped: this.pacer.stopped } : {}),
    };
  }

  /** One blocked row on every app still open (the reach, a token, GitHub's limits): nothing more for them. */
  private static rowOnAll(runs: AppRun[], kind: string, detail: string, waiting: boolean): void {
    for (const r of runs) {
      if (r.done || r.finished) continue;
      r.items.push({ status: "blocked", kind, name: r.full, detail, ...(waiting ? { waiting: true as const } : {}) });
      r.done = true;
    }
  }

  private async phase(runs: AppRun[]): Promise<void> {
    let reach: Reach;
    try {
      reach = await this.session.reach();
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      GithubAppUnit.rowOnAll(runs, "reach", e.problems.join(" "), e instanceof WaitingFor);
      return;
    }
    if (reach.state === "ok") {
      for (const r of runs) {
        const found = reach.repositories.get(r.name.toLowerCase());
        if (found) r.found = found;
      }
    } else {
      // A delete waits too: through an installation without repositories every repository answers 404, so a gone
      // repository can't be told from one outside it (ADR-0092 section 4).
      GithubAppUnit.rowOnAll(runs, "reach", reach.detail, reach.state === "none");
      return;
    }
    // The existing repositories, a read token per batch of them; then the new ones, which read organisation objects only.
    const existing = runs.filter((r) => r.found);
    for (let i = 0; i < existing.length; i += MAX_TOKEN_REPOSITORIES) {
      if (this.stoppedAll(runs)) return;
      const got = await this.reader(existing.slice(i, i + MAX_TOKEN_REPOSITORIES));
      for (const r of got?.apps ?? []) {
        if (this.stoppedAll(runs)) return;
        await (this.phaseName === "delivery"
          ? this.oneDelivery(r, got!.client)
          : this.deleting
            ? this.oneDelete(r, got!.client)
            : this.idsOnly
              ? this.oneIds(r, got!.client)
              : this.switchTo !== undefined
                ? this.oneSwitch(r, got!.client)
                : this.one(r, got!.client));
      }
    }
    const fresh = runs.filter((r) => !r.found);
    if (this.idsOnly) {
      // Nothing to read the IDs of: the unit github creates the repository, or reaches it, when it runs (ADR-0092 section 1).
      for (const r of fresh) {
        if (r.done) continue;
        r.items.push({
          status: "blocked",
          kind: "repository",
          name: r.full,
          detail: `the automation App's installation doesn't reach ${r.full}, so its IDs for the delivery identity's credentials can't be read and the unit federation waits. One that exists outside the installation waits for an organisation owner, who selects it on the installation's page (${this.session.installPage}); one that doesn't exist is created by the unit github when it runs (the app's upgrade). The next run goes on.`,
          waiting: true,
        });
        r.done = true;
      }
    } else if (this.phaseName === "delivery") {
      // The repository comes first (phase repository): until the installation reaches it there is nothing to write to.
      for (const r of fresh) {
        if (r.done) continue;
        r.items.push({
          status: "blocked",
          kind: "repository",
          name: r.full,
          detail: `the automation App's installation doesn't reach ${r.full}: the phase repository (job github_repository) creates it first; one that exists outside the installation waits for an organisation owner, who selects it on the installation's page (${this.session.installPage}). The next run goes on.`,
          waiting: true,
        });
        r.done = true;
      }
    } else if (fresh.length && !this.stoppedAll(runs)) {
      let client: GithubClient | undefined;
      try {
        client = await this.session.client({ permissions: this.deleting || this.switchTo !== undefined ? ORG_READ : this.readPermissions(ORG_READ, fresh) });
      } catch (e) {
        if (!(e instanceof CheckFailed)) throw e;
        GithubAppUnit.rowOnAll(fresh, "token", e.problems.join(" "), e instanceof WaitingFor);
      }
      for (const r of client ? fresh : []) {
        if (this.stoppedAll(runs)) return;
        await (this.deleting ? this.oneDelete(r, client!) : this.switchTo !== undefined ? this.oneSwitch(r, client!) : this.one(r, client!));
      }
    }
    this.stoppedAll(runs);
  }

  /**
   * The read token of a batch of existing repositories. GitHub's 422 to it: the installation's list read again, the
   * apps whose repository left it since the reach wait (the next run goes on), and a token for the rest.
   */
  private async reader(chunk: AppRun[]): Promise<{ client: GithubClient; apps: AppRun[] } | undefined> {
    const mint = (apps: AppRun[]): Promise<GithubClient> =>
      this.session.client({
        permissions: this.deleting ? DELETE_READ : this.idsOnly ? IDS_READ : this.switchTo !== undefined ? SWITCH_READ : this.readPermissions(READ, apps, true),
        repositories: apps.map((r) => r.name),
      });
    const fail = (apps: AppRun[], e: unknown): undefined => {
      if (!(e instanceof CheckFailed)) throw e;
      // A permission the installation hasn't accepted (the App's new one, actions_variables): an owner's step, waiting.
      GithubAppUnit.rowOnAll(apps, "token", e.problems.join(" "), e instanceof WaitingFor || (e instanceof MintRefused && e.permissions));
      return undefined;
    };
    try {
      return { client: await mint(chunk), apps: chunk };
    } catch (e) {
      if (!(e instanceof MintRefused) || e.permissions) return fail(chunk, e);
      let now: Map<string, ReachedRepository>;
      try {
        now = await this.session.repositories();
      } catch (e2) {
        return fail(chunk, e2);
      }
      const rest = chunk.filter((r) => now.has(r.name.toLowerCase()));
      // Every repository still there: the 422 is a permission the App lacks.
      if (rest.length === chunk.length) return fail(chunk, e);
      for (const r of chunk.filter((x) => !now.has(x.name.toLowerCase()))) {
        r.items.push({
          status: "blocked",
          kind: "repository",
          name: r.full,
          detail: `${r.full} left the automation App's installation after this run read it: if it is still this instance's, an organisation owner selects it again on the installation's page (${this.session.installPage}), and the next run goes on.`,
          waiting: true,
        });
        r.done = true;
      }
      for (const r of rest) r.found = now.get(r.name.toLowerCase())!;
      if (!rest.length) return undefined;
      try {
        return { client: await mint(rest), apps: rest };
      } catch (e3) {
        return fail(rest, e3);
      }
    }
  }

  /**
   * A read token's permissions: phase delivery's, or `base` and, when one of the apps is a website, the definition of
   * saf-website (phase repository). An app's batch reads nothing of the organisation's properties.
   */
  private readPermissions(base: Permissions, apps: readonly AppRun[], existing = false): Permissions {
    if (this.phaseName === "delivery") return DELIVERY_READ;
    // Apply's restore reads the Actions switch of an existing repository (ADR-0092 section 3).
    const sets = [base, ...(apps.some((r) => isWebsite(r.app)) ? [WEBSITE_READ] : []), ...(existing && apps.some((r) => this.restoring.has(r.app.slug)) ? [SWITCH_READ] : [])];
    return sets.length === 1 ? base : permissionsOf(sets);
  }

  /** Once GitHub's limits stopped the run: one waiting row on every app still open, and true. */
  private stoppedAll(runs: AppRun[]): boolean {
    if (!this.pacer.stopped) return false;
    GithubAppUnit.rowOnAll(runs, "limits", this.pacer.stopped, true);
    return true;
  }

  /**
   * Action ids (ADR-0092 section 1): the repository row alone, as the unit reads an existing repository (its marks, that
   * it isn't archived, its default branch), and so its IDs; no other row, no write.
   */
  private async oneIds(r: AppRun, reader: GithubClient): Promise<void> {
    const repository = await planStep(r.items, "repository", r.full, () => this.repository(r, reader));
    if (repository.item.status === "blocked") r.done = true;
    else r.finished = true;
  }

  /** One app: its repository (created on apply), then its other rows planned with `reader`, then their writes. */
  private async one(r: AppRun, reader: GithubClient): Promise<void> {
    const repository = await planStep(r.items, "repository", r.full, () => this.repository(r, reader));
    if (repository.item.status === "blocked") {
      r.done = true;
      return;
    }
    if (this.apply && repository.change) {
      await applyStep(repository.item, repository.change);
      if (unusable(repository.item)) {
        r.done = true;
        return;
      }
    }
    const specs: Spec[] = [];
    // ADR-0092 section 3: the decommissioning was cancelled, the repository's Actions on again.
    if (this.restoring.has(r.app.slug)) specs.push({ kind: "actions", name: `${r.name}: Actions`, fn: () => this.actionsOn(r, reader), needs: ADMIN_WRITE });
    // A website's mark, on a repository that existed before this run (the create call sets it): its own token.
    if (r.found && isWebsite(r.app)) specs.push({ kind: "mark", name: `${r.name}: ${githubWebsiteProperty()}`, fn: () => this.websiteMark(r, reader), needs: {} });
    const teamSlug = githubAppTeam(this.prefix, r.app.slug);
    specs.push({ kind: "team", name: `${this.org}/${teamSlug}`, fn: () => this.team(r, teamSlug, reader), needs: TEAM_WRITE });
    const environments = appRepositoryEnvironments(this.input.inst, r.app);
    const approvals = this.approvalsRow(r, environments);
    if (approvals) specs.push({ kind: "approvals", name: "approvals.allowSelfApproval is true", fn: () => Promise.resolve(approvals), needs: {} });
    for (const e of environments) {
      const state: { exists?: boolean } = {};
      const at = specs.length;
      specs.push({ kind: "environment", name: `${r.name}: ${e.name}`, fn: () => this.environment(r, e, reader, state), needs: ADMIN_WRITE });
      specs.push({ kind: "branch-policy", name: `${r.name}: ${e.name}: ${branchesShown(e.branch)}`, fn: () => this.branchPolicy(r, e, reader, state), needs: ADMIN_WRITE, after: at });
      specs.push({ kind: "variables", name: `${r.name}: ${e.name}: ${ENVIRONMENT_VARIABLES.join(", ")}`, fn: () => this.variables(r, e, reader, state), needs: VARIABLES_WRITE, after: at });
    }
    await this.rows(r, specs);
  }

  /** Apply's restore (ADR-0092 section 3): the repository's Actions on; one created in this run has GitHub's default. */
  private actionsOn(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const repo = r.repo;
    if (!repo || r.created) return Promise.resolve({ status: "ok", detail: "on: the repository is created in this run, with GitHub's default" });
    return actionsSwitch(reader, () => this.writer(r), this.org, repo.name, true, "the app's decommissioning was cancelled (ADR-0092 section 3)");
  }

  /**
   * Actions retire and restore (ADR-0092 section 3): the repository, the instance's by its mark, then its Actions off or
   * on. Nothing else is read or written.
   */
  private async oneSwitch(r: AppRun, reader: GithubClient): Promise<void> {
    const on = this.switchTo === true;
    const repository = await planStep(r.items, "repository", r.full, () => this.switchedRepository(r, reader, on));
    if (repository.item.status === "blocked") {
      r.done = true;
      return;
    }
    const repo = r.repo;
    const why = on ? "the app's decommissioning was cancelled (ADR-0092 section 3)" : "no workflow runs in a retired app's repository (ADR-0092 section 3)";
    await this.rows(r, [
      {
        kind: "actions",
        name: `${r.name}: Actions`,
        fn: () => (repo ? actionsSwitch(reader, () => this.writer(r), this.org, repo.name, on, why) : Promise.resolve({ status: "ok", detail: "nothing to switch: the unit never made the repository" })),
        needs: ADMIN_WRITE,
      },
    ]);
  }

  /**
   * The repository of an Actions switch, by its name only (ADR-0092 section 3): in the installation's list, the
   * instance's (saf-instance = the prefix) and not archived. Absent from the list, the team tells, as for the delete
   * (deletedOr404): while the instance's team {prefix}-{slug} exists, the unit made the repository and the installation
   * doesn't reach it, so the app waits for an organisation owner; without it the unit never made them (the app was
   * decommissioned before its first run), and there is nothing to switch.
   */
  private async switchedRepository(r: AppRun, reader: GithubClient, on: boolean): Promise<StepPlan> {
    const found = r.found;
    const mark = githubInstanceProperty();
    if (found) {
      r.props = propertyValues(await reader.get(`${this.repoPath(found.name)}/properties/values`));
      if (r.props.get(mark) !== this.prefix) {
        throw new CheckFailed([`${r.full} exists without ${mark}=${this.prefix}: it isn't this instance's, and its Actions are never switched (GH-15). A person renames or deletes it, and the next run goes on.`]);
      }
      if (found.archived) throw new CheckFailed([`${r.full} is archived, so its Actions can't be switched ${on ? "on" : "off"}: an organisation owner unarchives it (its settings, Danger Zone), and the next run goes on.`]);
      r.repo = found;
      return { status: "ok", detail: `${found.id}, marked ${mark}=${this.prefix}` };
    }
    const team = await this.teamOf(r, reader);
    if (team.state === "ours") {
      throw new WaitingFor([
        `the automation App's installation doesn't reach ${r.full}, and the team ${githubAppTeam(this.prefix, r.app.slug)} is the instance's, so the unit made the repository: an organisation owner selects it on the installation's page (${this.session.installPage}), so that its Actions are switched ${on ? "on" : "off"}. The next run goes on.`,
      ]);
    }
    return { status: "ok", detail: "no repository of this name in the automation App's installation, and no team of the app's: the unit never made them" };
  }

  /**
   * Actions retire and restore, and apply's restore: the repository's Actions as the run left them, once its actions row
   * ended as planned (nothing to change, or its change written). Nothing while it is only planned. Whatever the app's
   * other rows did: apply's restore is its first row after the repository, so a later row that waits or fails never
   * holds Cancel's switch or its record (ADR-0092 section 3).
   */
  private switchedOf(r: AppRun): { actions?: "on" | "off" } {
    const on = this.switchTo ?? (this.restoring.has(r.app.slug) ? true : undefined);
    if (on === undefined) return {};
    const row = r.items.find((i) => i.kind === "actions");
    if (!row || !(row.status === "ok" || row.result === "done")) return {};
    return { actions: on ? "on" : "off" };
  }

  /** The app's rows planned in order (a row whose row above is blocked or failed held), then on apply their writes. */
  private async rows(r: AppRun, specs: Spec[]): Promise<void> {
    const rows: Row[] = [];
    for (const s of specs) {
      if (this.pacer.stopped) break;
      const above = s.chain ? rows.map((x) => x.item) : undefined;
      const dep = s.after !== undefined ? rows[s.after]!.item : above?.find(unusable);
      if (dep && unusable(dep) && !s.planPast) {
        rows.push({ item: this.held(r, s.kind, s.name, dep, this.apply ? "written" : "planned") });
        continue;
      }
      const { item, change } = await planStep(r.items, s.kind, s.name, () => s.fn(dep));
      rows.push({ item, ...(change ? { change } : {}), needs: typeof s.needs === "function" ? s.needs() : s.needs, ...(dep ? { after: dep } : {}), ...(above ? { above } : {}), ...(s.follows?.() ? { follows: true as const } : {}) });
    }
    if (this.pacer.stopped) {
      // An apply's rows planned before the stop aren't written: they say so (the plan's rows are what it found).
      if (this.apply) for (const x of rows) if (x.change) GithubAppUnit.notWritten(x.item);
      if (this.apply) GithubAppUnit.followAbove(rows);
      return;
    }
    if (this.apply) {
      await this.write(r, rows);
      GithubAppUnit.followAbove(rows);
    }
    if (!this.pacer.stopped) r.finished = true;
  }

  /** A `follows` row whose ok stood for a write above that ended blocked or failed: blocked as that row (Spec.follows). */
  private static followAbove(rows: Row[]): void {
    for (const x of rows) {
      const dep = x.follows && !x.change && x.item.status === "ok" ? x.above?.find(unusable) : undefined;
      if (dep) Object.assign(x.item, { status: "blocked", detail: `not written: the ${dep.kind} row above says why`, ...(dep.waiting ? { waiting: true } : {}) });
    }
  }

  /** A row the run's stop left unwritten (GitHub's limits, section 16): waiting for the next run. */
  private static notWritten(item: Item): void {
    Object.assign(item, { status: "blocked", detail: "not written: GitHub's limits stopped the run (its limits row)", waiting: true });
  }

  /** A row that depends on a blocked or failed one: blocked too, waiting when that one waits. */
  private held(r: AppRun, kind: string, name: string, dep: Item, what: string): Item {
    const item: Item = { status: "blocked", kind, name, detail: `not ${what}: the ${dep.kind} row above says why`, ...(dep.waiting ? { waiting: true as const } : {}) };
    r.items.push(item);
    return item;
  }

  /**
   * The writes of an app's rows, with a token of its own minted for the first of them: its repository and the
   * permissions of the rows that write (none when they need nothing of it: the hash alone, or a website's mark, has
   * its own token). A row whose row above ended blocked or failed doesn't write. When that token can't be minted, only
   * the rows that write with it say so; a row with a token of its own still writes.
   */
  private async write(r: AppRun, rows: Row[]): Promise<void> {
    let todo = rows.filter((x) => x.change);
    if (!todo.length) return;
    const withWriter = (x: Row): boolean => Object.keys(x.needs ?? {}).some((k) => k !== "metadata");
    const needs = permissionsOf(todo.map((x) => x.needs ?? {}));
    try {
      // A delete whose repository is gone writes only its team, an organisation object: no repository to name.
      if (todo.some(withWriter)) r.writer = await this.session.client({ permissions: needs, ...(this.deleting && !r.repo ? {} : { repositories: [r.name] }) });
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      const refused = e instanceof MintRefused;
      const detail =
        refused && e.permissions
          ? `not written: GitHub refused the token of ${r.full}'s writes (HTTP 422): ${e.problems.join(" ").replace(/^POST \S+ answered HTTP 422: /, "")}`
          : refused
            ? `not written: GitHub refused the token of ${r.full}'s writes (HTTP 422): the installation no longer reaches the repository, or the automation App lacks one of ${permissionsText(needs)}. The next run goes on.`
            : `not written: ${e.problems.join(" ")}`;
      for (const x of todo) if (withWriter(x)) Object.assign(x.item, { status: "blocked", detail, ...(refused || e instanceof WaitingFor ? { waiting: true } : {}) });
      todo = todo.filter((x) => !withWriter(x));
    }
    for (const x of todo) {
      if (this.pacer.stopped) {
        GithubAppUnit.notWritten(x.item);
        continue;
      }
      // A chain row: any row above it blocked or failed, written or not (a row this loop held is blocked by now).
      const dep = x.above ? x.above.find(unusable) : x.after && unusable(x.after) ? x.after : undefined;
      if (dep) {
        Object.assign(x.item, { status: "blocked", detail: `not written: the ${dep.kind} row above says why`, ...(dep.waiting ? { waiting: true } : {}) });
        continue;
      }
      await applyStep(x.item, x.change!);
    }
  }

  /** The app's write token (minted by write before its first change). */
  private writer(r: AppRun): GithubClient {
    if (!r.writer) throw new CheckFailed([`internal: no write token for ${r.full}.`]);
    return r.writer;
  }

  // ------------------------------------------------------------------------------------------
  // repository
  // ------------------------------------------------------------------------------------------

  private async repository(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const call = repositoryCreateCall(this.input.inst, r.app);
    const branch = r.app.repository.defaultBranch ?? "main";
    const found = r.found;
    if (found) {
      if (found.archived) throw new CheckFailed([`${r.full} is archived: the unit writes nothing to it.`]);
      r.props = propertyValues(await reader.get(`${this.repoPath(found.name)}/properties/values`));
      const lacking = lackingMarks(r.props, this.prefix);
      if (lacking.length) {
        throw new CheckFailed([
          `${r.full} exists without ${lacking.join(" and ")}: ${lacking.some((m) => m.startsWith(`${githubInstanceProperty()}=`)) ? "it isn't this instance's, and the instance never takes over or marks a repository it didn't create: rename or delete it (GH-15)" : `the organisation ruleset that keeps its workflow files holds only repositories marked ${githubDeliveryProperty()}: an organisation owner sets ${githubDeliveryProperty()}=${this.prefix} on it (its settings, Custom properties)`}.`,
        ]);
      }
      this.refuseWebsiteMark(r);
      if (found.defaultBranch !== branch) throw new CheckFailed([this.branchProblem(r, found.defaultBranch)]);
      r.repo = found;
      return { status: "ok", detail: `${found.id}, marked ${this.marksText()}` };
    }
    // A team of the app's name that isn't the instance's blocks the create, so no repository is left behind.
    const team = await this.teamOf(r, reader);
    if (team.state === "foreign") throw new CheckFailed([`${this.foreignTeam(githubAppTeam(this.prefix, r.app.slug))} So ${r.full} isn't created.`]);
    // A website's create call sets saf-website: only once the organisation defines it (B33), so it isn't refused.
    if (isWebsite(r.app)) await (this.websiteProperty ??= this.websitePropertyDefined(reader));
    return {
      status: "create",
      detail: `${call.body.visibility}, with GitHub's first commit and the marks ${marksOf(call.body.custom_properties)}, in the automation App's installation at once (ADR-0090 section 6)`,
      change: async () => {
        // The one token without repositories besides the reach's: none exists yet that it could name.
        const client = await this.session.client({ permissions: CREATE });
        const a = await client.writeAnswer(call.method, call.path, call.body, [422]);
        if (a.status === 422) {
          // GitHub's answer for a taken name: "Repository creation failed.", errors [{field: name, message: "name already
          // exists on this account"}]. Verify in sandbox: GH-31.
          const errors = isObject(a.json) && Array.isArray(own(a.json, "errors")) ? (own(a.json, "errors") as unknown[]) : [];
          if (errors.some((x) => /already exists/i.test(str(x, "message") ?? ""))) {
            throw new WaitingFor([
              `${r.full} exists, but the automation App's installation doesn't reach it. One with the instance's marks under this name may be a deleted app's (its delete didn't finish): before an organisation owner selects it on the installation's page (${this.session.installPage}), they check its history and its team (runbook decommission-app.md). If it isn't this app's, rename or delete it (GH-15). The next run goes on.`,
            ]);
          }
          throw new CheckFailed([`${call.method} ${call.path} returned HTTP 422.${str(a.json, "message") ? ` GitHub: "${String(str(a.json, "message")).slice(0, 200)}"` : ""}`]);
        }
        const id = num(a.json, "id");
        const ownerId = num(isObject(a.json) ? own(a.json, "owner") : undefined, "id");
        if (id === undefined || ownerId === undefined) throw new CheckFailed([`creating ${r.full} returned no repository ID or owner.`]);
        const made = str(a.json, "default_branch") ?? "";
        r.repo = { id, name: str(a.json, "name") ?? r.name, ownerId, defaultBranch: made, archived: false };
        r.created = true;
        // GitHub's answer carries the properties it set (GH-38): without its marks the repository is neither this
        // instance's to the next run nor held by {prefix}-workflows, and a website without saf-website would stay in
        // {prefix}-checks, so nothing more is written to it.
        const props = isObject(a.json) ? own(a.json, "custom_properties") : undefined;
        const unset = Object.entries(call.body.custom_properties)
          .filter(([k, v]) => !(isObject(props) && own(props, k) === v))
          .map(([k, v]) => `${k}=${v}`);
        if (unset.length) {
          throw new Blocked([
            `GitHub created ${r.full}, but its answer doesn't carry ${unset.join(" and ")} (custom_properties, GH-38): nothing more is written to it. An organisation owner sets the marks on it (its settings, Custom properties), or deletes it, and the next run goes on.`,
          ]);
        }
        if (made !== branch) throw new Blocked([this.branchProblem(r, made)]);
      },
    };
  }

  private branchProblem(r: AppRun, now: string): string {
    const want = r.app.repository.defaultBranch ?? "main";
    return `${r.full}'s default branch is ${now || "unknown"}, but app.yaml says ${want} (repository.defaultBranch), and its environments that promote, and a website's live one, take deployments from ${want} only: rename the branch on GitHub (its settings, Default branch) or change app.yaml.`;
  }

  /** The required marks, saf-instance and saf-delivery: "saf-instance=x and saf-delivery=x". */
  private marksText(): string {
    return marksOf(requiredMarks(this.prefix));
  }

  /** An app's repository that carries a website's mark (r.props): refused in both phases (websiteMarkProblem). */
  private refuseWebsiteMark(r: AppRun): void {
    const wrong = websiteMarkProblem(r.app, r.props ?? new Map(), this.prefix, r.full);
    if (wrong) throw new CheckFailed([`${wrong}: nothing is written to it. An organisation owner removes the value (its settings, Custom properties), and the next run goes on.`]);
  }

  /**
   * An existing website's mark (ADR-0091 section 4): saf-website = the prefix, as its repository row read it, or
   * written with a token of its own (propertyWriter), as the view's hash is, once the organisation defines it.
   * Verify in sandbox: GH-47 (the value written with that token on a website), GH-42 (the token kind).
   */
  private async websiteMark(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const name = githubWebsiteProperty();
    const now = r.props?.get(name);
    const why = `a website's mark: the organisation ruleset that checks an app's pull requests leaves the repository out, so the website's live publish stays a push (ADR-0091 section 4)`;
    if (now === this.prefix) return { status: "ok", detail: `${name}=${this.prefix}, ${why}` };
    await (this.websiteProperty ??= this.websitePropertyDefined(reader));
    const set = now !== undefined && now !== null;
    return {
      status: set ? "update" : "create",
      detail: `${set ? `${String(now)} -> ` : ""}${name}=${this.prefix}, ${why}; without it that ruleset holds the website and refuses its live push (fails closed)`,
      change: async () => {
        const w = await this.propertyWriter(r);
        await w.write("PATCH", `/orgs/${seg(this.org)}/properties/values`, { repository_names: [r.name], properties: [{ property_name: name, value: this.prefix }] });
      },
    };
  }

  /**
   * The definition of saf-website (GET /orgs/{org}/properties/schema/saf-website, organization_custom_properties read),
   * before a website's create call or its mark's write. Undefined (GitHub's 404) waits for an organisation owner's step
   * (B33). Blocked, as the bootstrap's row is (websitePropertyProblem): not a string, editable by a repository's admin,
   * required, or with the prefix as its default value. Read first because GitHub's answer to a value of an undefined
   * property is untested. Verify in sandbox: GH-47 (the definition read with the batch token).
   */
  private async websitePropertyDefined(reader: GithubClient): Promise<void> {
    const problem = websitePropertyProblem(await reader.find(`/orgs/${seg(this.org)}/properties/schema/${seg(githubWebsiteProperty())}`), this.prefix);
    if (!problem) return;
    const text = `${problem.problem}, and the next run goes on.`;
    throw problem.waiting ? new WaitingFor([text]) : new Blocked([text]);
  }

  // ------------------------------------------------------------------------------------------
  // the team, its access and the environments
  // ------------------------------------------------------------------------------------------

  private teamMark(): string {
    return `[saf-instance=${this.prefix}]`;
  }

  private foreignTeam(slug: string): string {
    return `the team ${slug} exists without the instance's mark ${this.teamMark()} in its description: it isn't this instance's, and the instance never takes over a team. Rename it, or, if it is the instance's, add the mark to its description (GH-15).`;
  }

  /** The app's team, read once (GET /orgs/{org}/teams/{slug}; members read). */
  private async teamOf(r: AppRun, reader: GithubClient): Promise<TeamFound> {
    if (r.teamFound) return r.teamFound;
    const slug = githubAppTeam(this.prefix, r.app.slug);
    const t = await reader.find(`/orgs/${seg(this.org)}/teams/${seg(slug)}`);
    if (!isObject(t)) return (r.teamFound = { state: "missing" });
    const id = num(t, "id");
    if (id === undefined) throw new CheckFailed([`team ${slug}: unexpected answer.`]);
    return (r.teamFound = (str(t, "description") ?? "").includes(this.teamMark()) ? { state: "ours", id, slug: str(t, "slug") ?? slug } : { state: "foreign" });
  }

  /** The platform team, read once: the reviewers of an environment of kind prod. */
  private async platformTeam(client: GithubClient): Promise<{ id: number; slug: string }> {
    if (this.platform) return this.platform;
    const slug = githubPlatformTeam(this.prefix);
    const t = await client.find(`/orgs/${seg(this.org)}/teams/${seg(slug)}`);
    if (!isObject(t)) throw new CheckFailed([`the platform team ${slug} doesn't exist: onboarding makes it (instance.sh github teams, platform github bootstrap --phase teams).`]);
    const id = num(t, "id");
    if (id === undefined || !(str(t, "description") ?? "").includes(this.teamMark())) {
      throw new CheckFailed([`the team ${slug} isn't the instance's platform team (no ${this.teamMark()} in its description): it never reviews an app's environment.`]);
    }
    return (this.platform = { id, slug: str(t, "slug") ?? slug });
  }

  private async team(r: AppRun, slug: string, reader: GithubClient): Promise<StepPlan> {
    const people = this.input.inst.scm.github?.people ?? instanceDefault<string>("$defs/scm/properties/github/properties/people");
    const members =
      people === "manual"
        ? "its members kept on GitHub by the platform team (people: manual, ADR-0090 section 14)"
        : `its link to the app's Entra group comes with US16.19 (people: ${people})`;
    const t = await this.teamOf(r, reader);
    if (t.state === "foreign") throw new CheckFailed([this.foreignTeam(slug)]);
    if (t.state === "ours") {
      r.team = { id: t.id, slug: t.slug };
      return { status: "ok", detail: `${t.id}; ${members}` };
    }
    return {
      status: "create",
      detail: `closed, marked ${this.teamMark()}; ${members}`,
      change: async () => {
        const product = this.input.inst.productName ?? "SAF";
        const made = await this.writer(r).write("POST", `/orgs/${seg(this.org)}/teams`, {
          name: slug,
          description: `${product} team of the app ${r.app.slug} of the instance ${this.prefix}: write on ${r.name} ${this.teamMark()}`,
          privacy: "closed",
        });
        const id = num(made, "id");
        if (id === undefined) throw new CheckFailed([`creating the team ${slug} returned no id.`]);
        r.team = { id, slug: str(made, "slug") ?? slug };
      },
    };
  }

  /** Nothing to read: the repository is new (created now, or a plan's), or the environment doesn't exist. */
  private fresh(r: AppRun, state: { exists?: boolean }): boolean {
    return !r.repo || r.created === true || state.exists === false;
  }

  /**
   * approvals.allowSelfApproval on an app whose repository has an environment the platform team reviews (one of kind
   * prod, so the instance has production): the platform team's members, the environment's only required reviewers,
   * may approve a deploy of a run they started themselves there (prevent_self_review false); nobody else approves. That
   * is one administrator, the instance's recorded choice (ADR-0085 section 3): an ok row that says so, as
   * `platform ado plan` shows it for an app's production approvers. None without the setting or such an environment.
   * It reads and writes nothing: the environment rows below write the setting. Verify in sandbox: GH-42 (GH-5 passed
   * with self-review prevented only).
   */
  private approvalsRow(r: AppRun, environments: readonly AppRepositoryEnvironment[]): StepPlan | undefined {
    const inst = this.input.inst;
    const reviewed = environments.filter((e) => e.reviewers).map((e) => e.name);
    if (!reviewed.length || !selfApprovalOf(inst)) return undefined;
    const row = selfApprovalRow(
      { ...oneAdministratorOf(inst), selfApproval: true },
      `a member of ${githubPlatformTeam(this.prefix)}, the only reviewers of ${r.name}'s deploys in ${reviewed.join(", ")}, may approve a deploy of a run they started themselves`,
      ": only for an instance one person runs alone",
    );
    return { status: row.status, detail: row.detail };
  }

  private async environment(r: AppRun, e: AppRepositoryEnvironment, reader: GithubClient, state: { exists?: boolean }): Promise<StepPlan> {
    const path = `${this.repoPath(r.name)}/environments/${seg(e.name)}`;
    const team = e.reviewers ? await this.platformTeam(reader) : undefined;
    const why = e.reviewers ? `${githubPlatformTeam(this.prefix)} reviews${e.preventSelfReview ? ", never one's own run" : ""}; ${e.why}` : e.why;
    const change = async (): Promise<void> => {
      await this.writer(r).write("PUT", path, environmentBody(e, team?.id));
    };
    if (this.fresh(r, state)) {
      state.exists = false;
      return { status: "create", detail: why, change };
    }
    const answer = await reader.find(path);
    state.exists = isObject(answer);
    if (!state.exists) return { status: "create", detail: why, change };
    const diffs = environmentDiffs(e, answer, team ? { id: team.id } : { slug: githubPlatformTeam(this.prefix) });
    if (!adminBypassOff(answer)) diffs.push("administrators' bypass");
    if (diffs.length) return { status: "update", detail: `${diffs.join(", ")} differ: ${why}`, change };
    return { status: "ok", detail: why };
  }

  private async branchPolicy(r: AppRun, e: AppRepositoryEnvironment, reader: GithubClient, state: { exists?: boolean }): Promise<StepPlan> {
    const path = `${this.repoPath(r.name)}/environments/${seg(e.name)}/deployment-branch-policies`;
    const why = e.branch === EVERY_BRANCH ? `deployments from ${branchesShown(e.branch)}, never from a tag` : `deployments from ${e.branch} only`;
    const add = async (): Promise<void> => {
      await this.writer(r).write("POST", path, { name: e.branch, type: "branch" });
    };
    if (this.fresh(r, state)) return { status: "create", detail: why, change: add };
    const { wanted, extra } = branchPolicies(await reader.find(path, { per_page: "100" }), e.branch);
    if (wanted && !extra.length) return { status: "ok", detail: why };
    return {
      status: wanted ? "update" : "create",
      detail: extra.length ? `remove ${extra.map((p) => `${str(p, "type") ?? "untyped"} ${String(str(p, "name"))}`).join(", ")}: ${why}` : why,
      change: async () => {
        if (!wanted) await add();
        for (const p of extra) {
          const id = num(p, "id");
          if (id !== undefined) await this.writer(r).write("DELETE", `${path}/${id}`);
        }
      },
    };
  }

  private async variables(r: AppRun, e: AppRepositoryEnvironment, reader: GithubClient, state: { exists?: boolean }): Promise<StepPlan> {
    const inst = this.input.inst;
    const clientId = this.input.delivery[r.app.slug]?.[e.environment];
    if (!clientId) throw new CheckFailed([`no landing zone outputs of ${r.app.slug} in ${e.environment} (--lz-outputs ${r.app.slug}.${e.environment}=<file>): the delivery identity's client ID comes from its landing zone.`]);
    if (!inst.tenantId) throw new CheckFailed(["instance.yaml has no tenantId."]);
    const subscriptionId = inst.environments.find((x) => x.name === e.environment)?.subscriptionId;
    if (!subscriptionId) throw new CheckFailed([`instance.yaml has no environment ${e.environment}.`]);
    const want: Record<EnvironmentVariable, string> = { AZURE_CLIENT_ID: clientId, AZURE_TENANT_ID: inst.tenantId, AZURE_SUBSCRIPTION_ID: subscriptionId };
    const path = `${this.repoPath(r.name)}/environments/${seg(e.name)}/variables`;
    const why = `the delivery identity of ${r.app.slug} in ${e.environment}, subscription ${subscriptionId}`;
    const answers: Partial<Record<EnvironmentVariable, unknown>> = {};
    if (!this.fresh(r, state)) {
      const listed = await reader.find(path, { per_page: "30" });
      const list = isObject(listed) && Array.isArray(own(listed, "variables")) ? (own(listed, "variables") as unknown[]) : [];
      for (const k of ENVIRONMENT_VARIABLES) answers[k] = list.find((v) => str(v, "name") === k);
    }
    const todo = variableDiffs(want, answers);
    if (!todo.length) return { status: "ok", detail: why };
    return {
      status: todo.some((k) => isObject(answers[k])) ? "update" : "create",
      detail: `${todo.join(", ")}: ${why}`,
      change: async () => {
        for (const k of todo) {
          if (isObject(answers[k])) await this.writer(r).write("PATCH", `${path}/${k}`, { name: k, value: want[k] });
          else await this.writer(r).write("POST", path, { name: k, value: want[k] });
        }
      },
    };
  }

  // ------------------------------------------------------------------------------------------
  // phase delivery: the platform data and the seed
  // ------------------------------------------------------------------------------------------

  /**
   * One app's phase delivery: its repository as the phase repository left it, the platform data, the seed, the caller
   * at this release (a website's on draft too), then the team's write.
   */
  private async oneDelivery(r: AppRun, reader: GithubClient): Promise<void> {
    const repository = await planStep(r.items, "repository", r.full, () => this.deliveryRepository(r, reader));
    if (repository.item.status === "blocked") {
      r.done = true;
      return;
    }
    const branch = r.repo!.defaultBranch;
    const view: { needs: Permissions } = { needs: {} };
    const teamSlug = githubAppTeam(this.prefix, r.app.slug);
    // A caller row depends on every row above it (chain): the platform data, the seed, and for the draft the default
    // branch's caller. team-access depends on the seed alone (row 1).
    // While the seed writes the caller, the caller rows' ok stands for the seed's write: they end as it does (follows).
    const caller = (on: string, draft: boolean): Spec => ({ kind: "caller", name: `${r.name}: ${CALLER_FILE} on ${on}`, fn: () => this.caller(r, reader, on, draft), needs: SEED_WRITE, chain: true, follows: () => !!r.seeding });
    await this.rows(r, [
      { kind: "platform-data", name: `${r.name}: ${PLATFORM_VIEW_VARIABLE} and ${githubPlatformViewProperty()}`, fn: () => this.platformData(r, reader, view), needs: () => view.needs },
      { kind: "seed", name: `${r.name}: ${githubCallerFile()} on ${branch}`, fn: (dep) => this.seed(r, reader, dep), needs: SEED_WRITE, after: 0, planPast: true },
      caller(branch, false),
      ...(isWebsite(r.app) ? [caller(WEBSITE_DRAFT_BRANCH, true)] : []),
      { kind: "team-access", name: `${teamSlug} on ${r.name}: write`, fn: () => this.teamAccess(r, teamSlug, reader), needs: ACCESS_WRITE, after: 1 },
    ]);
  }

  /**
   * The repository as the phase repository left it: saf-instance and saf-delivery, an app's without a website's mark,
   * not archived, app.yaml's default branch. A website's own mark is the phase repository's row, not checked here.
   */
  private async deliveryRepository(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const found = r.found!;
    if (found.archived) throw new CheckFailed([`${r.full} is archived: the unit writes nothing to it.`]);
    r.props = propertyValues(await reader.get(`${this.repoPath(found.name)}/properties/values`));
    const lacking = lackingMarks(r.props, this.prefix);
    if (lacking.length) throw new CheckFailed([`${r.full} exists without ${lacking.join(" and ")}: it isn't this instance's app repository as the phase repository makes it, and nothing is written to it (GH-15).`]);
    this.refuseWebsiteMark(r);
    const branch = r.app.repository.defaultBranch ?? "main";
    if (found.defaultBranch !== branch) throw new CheckFailed([this.branchProblem(r, found.defaultBranch)]);
    r.repo = found;
    return { status: "ok", detail: `${found.id}, marked ${this.marksText()}` };
  }

  /**
   * The view (ADR-0090 section 8) in SAF_PLATFORM and its SHA-256 in saf-platform-view, each written only when it
   * differs, in one step of the pacer: the hash first, so a refused first write leaves the old pair, and a refused
   * second one a pair that differs, which delivery refuses (fails closed) until the next run writes it.
   */
  private async platformData(r: AppRun, reader: GithubClient, out: { needs: Permissions }): Promise<StepPlan> {
    const file = `apps/${r.app.slug}/secrets-allowlist.json`;
    const text = this.input.allowlists?.[r.app.slug];
    let secretsAllowlist: unknown;
    if (text !== undefined) {
      secretsAllowlist = parseJsonText(text, `${file} in platform-config`);
      const problem = allowlistProblem(secretsAllowlist, `${file} in platform-config`);
      if (problem) throw new CheckFailed([problem]);
    }
    const view = renderPlatformView({ instance: this.input.inst, app: r.app, ...(secretsAllowlist !== undefined ? { secretsAllowlist } : {}) });
    const what = `${view.bytes} bytes, SHA-256 ${view.sha256}`;
    if (view.bytes > VIEW_MAX_BYTES) {
      throw new CheckFailed([
        `the view of ${r.app.slug} has ${view.bytes} bytes, more than GitHub takes in a variable (${VIEW_MAX_BYTES}, GH-39): nothing of the app is written. What delivery reads of instance.yaml and app.yaml, with ${file}, must become smaller (ADR-0090 section 8).`,
      ]);
    }
    const path = `${this.repoPath(r.name)}/actions/variables`;
    const variable = await reader.find(`${path}/${PLATFORM_VIEW_VARIABLE}`);
    const hash = r.props?.get(githubPlatformViewProperty());
    const writeHash = hash !== view.sha256;
    const writeVariable = str(variable, "value") !== view.text;
    if (!writeHash && !writeVariable) return { status: "ok", detail: what };
    if (writeHash) await (this.viewProperty ??= this.viewPropertyDefined(reader));
    // The variable with the app's write token; the hash with a token of its own (propertyWriter).
    out.needs = writeVariable ? VIEW_VARIABLE_WRITE : {};
    const which = [...(writeHash ? [githubPlatformViewProperty()] : []), ...(writeVariable ? [PLATFORM_VIEW_VARIABLE] : [])].join(" and ");
    return {
      status: variable === undefined && hash === undefined ? "create" : "update",
      detail: `${which}: ${what}${writeHash && writeVariable ? ", in one step, the hash first" : ""} (ADR-0090 section 8)`,
      change: async () => {
        const hashWriter = writeHash ? await this.propertyWriter(r) : undefined;
        const w = writeVariable ? this.writer(r) : undefined;
        await this.pacer.step(Number(writeHash) + Number(writeVariable), async () => {
          if (hashWriter) {
            await hashWriter.write("PATCH", `/orgs/${seg(this.org)}/properties/values`, { repository_names: [r.name], properties: [{ property_name: githubPlatformViewProperty(), value: view.sha256 }] });
          }
          if (!w) return;
          try {
            if (isObject(variable)) await w.write("PATCH", `${path}/${PLATFORM_VIEW_VARIABLE}`, { name: PLATFORM_VIEW_VARIABLE, value: view.text });
            else await w.write("POST", path, { name: PLATFORM_VIEW_VARIABLE, value: view.text });
          } catch (e) {
            if (!(e instanceof CheckFailed) || !writeHash) throw e;
            // The same kind of failure (waiting for GitHub's limits, or failed), saying what it leaves behind.
            const Same = e.constructor as new (problems: string[]) => CheckFailed;
            throw new Same([
              `${githubPlatformViewProperty()} holds the new view's hash, but ${PLATFORM_VIEW_VARIABLE} wasn't written, so delivery refuses the view until the next run writes it (fails closed): ${e.problems.join(" ")}`,
            ]);
          }
        });
      },
    };
  }

  /**
   * The definition of saf-platform-view (GET /orgs/{org}/properties/schema/{name}, organization_custom_properties
   * read), before the first hash write of the run: GitHub answers 404 for a property the organisation hasn't defined,
   * which waits for an organisation owner's step (B33); one defined otherwise is refused, as the bootstrap refuses it.
   * Verify in sandbox: GH-42 (the definition read with the App's token, and GitHub's answer to a value of an undefined
   * property).
   */
  private async viewPropertyDefined(reader: GithubClient): Promise<void> {
    const name = githubPlatformViewProperty();
    const d = await reader.find(`/orgs/${seg(this.org)}/properties/schema/${seg(name)}`);
    const owner = "an organisation owner re-runs instance.sh github organization --apply (B33), and the next run goes on";
    if (!isObject(d)) {
      throw new WaitingFor([`the organisation's custom property ${name} isn't defined (GitHub answered 404), so the view's hash has nowhere to go and nothing of the view is written: ${owner}.`]);
    }
    const type = str(d, "value_type");
    const editable = str(d, "values_editable_by");
    if (type !== "string" || editable !== "org_actors") {
      throw new Blocked([
        `the organisation's custom property ${name} is defined as ${String(type)}, its values editable by ${String(editable ?? "unknown")}: the view's hash needs a string only organisation actors may set (ADR-0090 section 8), and nothing of the view is written. An owner looks at who defined it, then re-runs instance.sh github organization --apply (B33).`,
      ]);
    }
  }

  /**
   * The token of a property value's write, the view's hash or a website's mark (ADR-0090 section 5 as amended
   * 2026-12-10, ADR-0091 section 4): organization_custom_properties write and nothing else, for the app's own
   * repository. GitHub's 422 to it makes the app wait, as to its write token.
   */
  private async propertyWriter(r: AppRun): Promise<GithubClient> {
    try {
      return await this.session.client({ permissions: PROPERTY_WRITE, repositories: [r.name] });
    } catch (e) {
      if (!(e instanceof MintRefused)) throw e;
      throw new WaitingFor([
        e.permissions
          ? `not written: GitHub refused the token of ${r.full}'s property write (HTTP 422): ${e.problems.join(" ").replace(/^POST \S+ answered HTTP 422: /, "")}`
          : `not written: GitHub refused the token of ${r.full}'s property write (HTTP 422): the installation no longer reaches the repository, or the automation App lacks ${permissionsText(PROPERTY_WRITE)}. The next run goes on.`,
      ]);
    }
  }

  /**
   * The seed (ADR-0090 section 7), while the caller file isn't on the default branch: only on GitHub's first commit,
   * so it never replaces anyone's work, and only once {prefix}-workflows holds the repository. `dep`, the platform
   * data's row: a seeded repository is ok whatever it says (so the team's write is still checked); one to seed waits
   * for it.
   */
  private async seed(r: AppRun, reader: GithubClient, dep?: Item): Promise<StepPlan> {
    const branch = r.repo!.defaultBranch;
    const base = this.repoPath(r.name);
    // Without ref: the repository's default branch, which the repository row holds to be app.yaml's. A ref by name can
    // also name a tag of that name (ADR-0092 section 2, the review of PR-3).
    const found = await reader.find(this.callerContents(r));
    if (found !== undefined) {
      // The caller row below compares it with this release's (ADR-0092 section 2): one read for both.
      r.callerAnswer = found;
      return { status: "ok", detail: `seeded: the caller is on ${branch}, and the unit never seeds again (ADR-0090 section 7)` };
    }
    if (dep && unusable(dep)) {
      const problems = [`not planned: the ${dep.kind} row above says why; the seed starts the first delivery, which reads the platform data (ADR-0090 section 7)`];
      throw dep.waiting ? new WaitingFor(problems) : new Blocked(problems);
    }
    const commits = await reader.find(`${base}/commits`, { sha: branch, per_page: "2" }, [409]);
    if (!Array.isArray(commits) || !commits.length) throw new CheckFailed([`${r.full} has no commit on ${branch}: the seed goes on GitHub's first commit (auto_init, ADR-0090 section 7).`]);
    if (commits.length > 1) {
      throw new Blocked([
        `${branch} of ${r.full} has commits besides GitHub's first, and no caller file: the seed never replaces anyone's work. The platform team moves them to another branch and resets ${branch} to GitHub's first commit, or deletes the repository, which the next run creates again (ADR-0090 section 7).`,
      ]);
    }
    const head = str(commits[0], "sha");
    if (!head) throw new CheckFailed([`GET ${base}/commits: a commit without its SHA.`]);
    // Its push starts the first delivery: never a caller of a workflow this core release doesn't have (RELEASE_WORKFLOWS).
    // After the commits, so a branch someone else wrote on is the platform team's step (blocked) whatever the release.
    const release = seedWaitsFor(r.app, this.input.coreWorkflows);
    if (release) throw new WaitingFor([release]);
    if (!(await workflowsRulesetHolds(reader, this.org, r.name, this.prefix))) {
      throw new WaitingFor([
        `the seed waits for the organisation ruleset ${githubWorkflowsRuleset(this.prefix)}, which doesn't hold ${r.full} yet, so nothing would keep its caller file: an organisation owner runs instance.sh github organization, then with --apply (B46), and the next run goes on.`,
      ]);
    }
    const s = seedOf(this.input.inst, r.app, this.input.templatesDir ? { templatesDir: this.input.templatesDir } : {});
    r.seeding = true;
    return { status: "create", detail: s.summary, change: () => this.writeSeed(r, branch, head, s) };
  }

  /**
   * The team's write on the repository (ADR-0090 sections 5 and 7 as amended 2026-12-10), planned only once the
   * caller is on the default branch or the seed row writes it now (the row depends on the seed's): so nobody but the
   * automation App pushes before the seed. Checked on every run, and repaired, only while {prefix}-workflows holds the
   * repository; a team that holds more (admin, maintain) keeps it until then.
   */
  private async teamAccess(r: AppRun, slug: string, reader: GithubClient): Promise<StepPlan> {
    const ruleset = githubWorkflowsRuleset(this.prefix);
    const why = `the app's people push to ${r.name}, never to its workflow files (${ruleset}, ADR-0090 section 5)`;
    const t = await this.teamOf(r, reader);
    if (t.state === "foreign") throw new CheckFailed([this.foreignTeam(slug)]);
    if (t.state === "missing") throw new WaitingFor([`the team ${slug} doesn't exist: the phase repository (job github_repository) creates it, and the next run goes on.`]);
    const repos = await reader.list(`/orgs/${seg(this.org)}/teams/${seg(t.slug)}/repos`);
    const hit = repos.find((x) => num(x, "id") === r.repo!.id);
    const now = isObject(hit) ? str(hit, "role_name") : undefined;
    if (now === "write") return { status: "ok", detail: why };
    const change = async (): Promise<void> => {
      await this.writer(r).write("PUT", `/orgs/${seg(this.org)}/teams/${seg(t.slug)}/repos/${seg(this.org)}/${seg(r.name)}`, { permission: "push" });
    };
    const status = now ? "update" : "create";
    const from = now ? `${now} -> ` : "";
    // The seed row read the ruleset this run: it holds the repository.
    if (r.seeding) return { status, detail: `${from}write, after the seed: ${why}`, change };
    // A team that holds more (admin, maintain) keeps it until the ruleset holds the repository: no change before.
    if (!(await workflowsRulesetHolds(reader, this.org, r.name, this.prefix))) {
      throw new WaitingFor([
        `${now ? `the team ${slug} holds ${now} on ${r.full}, and its write` : "the team's write"} waits for the organisation ruleset ${ruleset}, which doesn't hold ${r.full} yet: an organisation owner runs instance.sh github organization, then with --apply (B46), and the next run goes on.`,
      ]);
    }
    return { status, detail: `${from}write: ${why}`, change };
  }

  /** The contents API's path of the caller file in the app's repository. */
  private callerContents(r: AppRun): string {
    return `${this.repoPath(r.name)}/contents/${CALLER_FILE.split("/").map(seg).join("/")}`;
  }

  /** The head of the branch `branch` exactly (git/ref/heads/…, never a tag of that name), or undefined when there is none. */
  private async branchHead(r: AppRun, client: GithubClient, branch: string): Promise<string | undefined> {
    const at = await client.find(`${this.repoPath(r.name)}/git/ref/heads/${branch.split("/").map(seg).join("/")}`);
    if (at === undefined) return undefined;
    const head = str(isObject(at) ? own(at, "object") : undefined, "sha");
    if (!head) throw new CheckFailed([`GET ${this.repoPath(r.name)}/git/ref/heads/${branch}: no commit SHA in the answer.`]);
    return head;
  }

  /**
   * The caller on `branch` at this core release (ADR-0092 section 2): the default branch of a seeded repository (the
   * seed row read it, without a ref: the repository's default branch), or a website's draft, read here by the branch
   * exactly (its ref, then the caller at that commit: a tag named draft is never taken for it; no branch, or no caller
   * on it: nothing to move). Its text equal to this release's (renderCaller): ok, nothing written, so a run that finds
   * it there writes nothing. A caller of a newer core release than this one (an instance that went back to an older
   * core) is left alone: moving it back would leave the app's newer saf-template, which its deploys then refuse, and a
   * GitHub instance's rollback moves the callers back with US17.17 (docs/runbooks/upgrade-instance-core.md). Any other
   * text (an older release's, in an upgrade, or one that names no release): one commit of the automation App moves it
   * (writeCaller), a draft's on the head it was read at. While the seed writes the caller nothing is read or moved: the
   * seed's caller is this release's, and no draft exists before it (nobody else pushes before the seed); the row then
   * ends as the seed does (Spec.follows). Never a caller of a workflow this release doesn't ship (seedWaitsFor): it
   * would fail on every push.
   */
  private async caller(r: AppRun, reader: GithubClient, branch: string, draft: boolean): Promise<StepPlan> {
    const v = this.input.inst.coreVersion;
    if (r.seeding) return { status: "ok", detail: draft ? `no ${branch} before the seed` : `at core ${v}: the seed above writes it` };
    let head: string | undefined;
    let answer: unknown;
    if (draft) {
      head = await this.branchHead(r, reader, branch);
      if (head === undefined) return { status: "ok", detail: `no branch ${branch}: nothing to move` };
      answer = await reader.find(this.callerContents(r), { ref: head });
      if (answer === undefined) return { status: "ok", detail: `no caller on branch ${branch}: nothing to move` };
    } else {
      answer = r.callerAnswer;
      if (answer === undefined) throw new CheckFailed([`internal: no caller on ${branch} of ${r.full} after the seed row.`]);
    }
    const now = fileText(answer, `GET ${this.callerContents(r)} on ${branch}`);
    if (now === renderCaller(this.input.inst, r.app)) return { status: "ok", detail: `at core ${v}` };
    const from = parseCaller(now)?.coreVersion;
    if (isCoreVersion(from) && isCoreVersion(v) && compareVersions(from, v) > 0) {
      return { status: "ok", detail: `names ${from}, newer than core ${v}: left alone; a rollback moves callers back with US17.17` };
    }
    if (seedWaitsFor(r.app, this.input.coreWorkflows)) {
      throw new WaitingFor([
        `the caller would call core's ${callerWorkflow(r.app)}, which this release of core doesn't ship: it isn't moved, as a caller of a missing workflow would fail on every push. The provisioning plan doesn't run such an app's unit; a release with the workflow moves it.`,
      ]);
    }
    return {
      status: "update",
      detail: `${from ?? "another text"} -> ${v}: one commit of the automation App on ${branch}'s head that changes only the caller, with ${SKIP_CI} so its push starts no run; the next push is the first on ${v} (ADR-0092 section 2)`,
      change: () => this.writeCaller(r, branch, head),
    };
  }

  /**
   * The upgrade's commit of the caller on `branch` (ADR-0092 section 2): on `read`, the head the row read the caller at
   * (a draft's), else the branch's head read now by its ref (the default branch, whose caller only the automation App
   * changes: {prefix}-workflows); that commit's tree read, then CALLER_COMMIT_WRITES writes: a tree on the head's tree
   * (base_tree) that changes only the caller, inline; the commit, parent the head and without an author, so GitHub
   * signs it as the App's bot (GH-38), with callerCommitMessage; the ref's update, never forced. GitHub refuses an
   * update that isn't a fast forward: a branch that moved after its head was read waits (the commit stays unreferenced,
   * nobody's work is replaced), and the next run builds it again on the new head. A branch deleted meanwhile waits too.
   * The automation App is the one bypass actor of {prefix}-workflows and {prefix}-checks (ADR-0090 section 5, ADR-0091
   * section 1), as for the seed.
   */
  private async writeCaller(r: AppRun, branch: string, read?: string): Promise<void> {
    const w = this.writer(r);
    const base = this.repoPath(r.name);
    const ref = `heads/${branch.split("/").map(seg).join("/")}`;
    const gone = (when: string): WaitingFor => new WaitingFor([`${branch} of ${r.full} is gone since ${when}: its caller isn't moved, and the next run reads the branch again.`]);
    const head = read ?? (await this.branchHead(r, w, branch));
    if (!head) throw gone("the plan read it");
    const commit = await w.get(`${base}/git/commits/${seg(head)}`);
    const baseTree = str(isObject(commit) ? own(commit, "tree") : undefined, "sha");
    if (!baseTree) throw new CheckFailed([`GET ${base}/git/commits/${head}: no tree in the answer.`]);
    const tree = str(await w.write("POST", `${base}/git/trees`, { base_tree: baseTree, tree: [{ path: CALLER_FILE, mode: "100644", type: "blob", content: renderCaller(this.input.inst, r.app) }] }), "sha");
    if (!tree) throw new CheckFailed([`POST ${base}/git/trees: no SHA in the answer.`]);
    // No author or committer: GitHub makes the App's bot both and signs the commit, as the seed's (GH-38).
    const made = str(await w.write("POST", `${base}/git/commits`, { message: callerCommitMessage(this.input.inst, r.app), tree, parents: [head] }), "sha");
    if (!made) throw new CheckFailed([`POST ${base}/git/commits: no SHA in the answer.`]);
    // Stopped before this call, the branch is unchanged and the next run writes the caller again.
    const a = await w.writeAnswer("PATCH", `${base}/git/refs/${ref}`, { sha: made, force: false }, [422]);
    if (a.status !== 422) return;
    const said = str(a.json, "message") ?? "";
    if (/fast.?forward/i.test(said)) {
      throw new WaitingFor([`${branch} of ${r.full} moved after this run read its head, so GitHub refused the update (not a fast forward): the caller isn't moved yet and nothing was forced. The next run writes it on the new head (ADR-0092 section 2).`]);
    }
    if (/reference does not exist/i.test(said)) throw gone("this run read its head (GitHub: \"Reference does not exist\")");
    throw new CheckFailed([`PATCH ${base}/git/refs/${ref} returned HTTP 422${said ? `: "${said.slice(0, 200)}"` : ""}.`]);
  }

  /** The seed's calls: the ref, a blob per binary file, the tree, the commit without an author, the ref's update. */
  private async writeSeed(r: AppRun, branch: string, head: string, s: Seed): Promise<void> {
    const w = this.writer(r);
    const base = this.repoPath(r.name);
    const ref = `heads/${branch.split("/").map(seg).join("/")}`;
    const at = await w.get(`${base}/git/ref/${ref}`);
    const parent = str(isObject(at) ? own(at, "object") : undefined, "sha");
    if (parent !== head) throw new CheckFailed([`${branch} of ${r.full} moved since the plan read it (${parent ?? "no commit"}, not ${head}): not seeded; the next run plans again.`]);
    const tree: Record<string, string>[] = [];
    for (const f of s.files) {
      if (!f.binary) {
        tree.push({ path: f.path, mode: "100644", type: "blob", content: f.content.toString("utf8") });
        continue;
      }
      // No starter holds a binary file today, and GH-38 seeded text only. Verify in sandbox: GH-42 (the blob path).
      const blob = str(await w.write("POST", `${base}/git/blobs`, { content: f.content.toString("base64"), encoding: "base64" }), "sha");
      if (!blob) throw new CheckFailed([`POST ${base}/git/blobs (${f.path}): no SHA in the answer.`]);
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob });
    }
    // No base tree: the starter and the caller replace GitHub's README.
    const treeSha = str(await w.write("POST", `${base}/git/trees`, { tree }), "sha");
    if (!treeSha) throw new CheckFailed([`POST ${base}/git/trees: no SHA in the answer.`]);
    // No author or committer: GitHub makes the App's bot both and signs the commit, which shows verified (GH-38).
    const commit = str(await w.write("POST", `${base}/git/commits`, { message: s.message, tree: treeSha, parents: [head] }), "sha");
    if (!commit) throw new CheckFailed([`POST ${base}/git/commits: no SHA in the answer.`]);
    // Stopped before this call, the next run seeds again: the commit is left unreferenced, the branch unchanged.
    await w.write("PATCH", `${base}/git/refs/${ref}`, { sha: commit, force: false });
  }

  // ------------------------------------------------------------------------------------------
  // action delete: a decommissioned app's objects (ADR-0092 section 4)
  // ------------------------------------------------------------------------------------------

  /**
   * One decommissioned app's delete: its repository read, then each row after the one above (a row blocked or failed
   * holds every later one): Actions off, the repository environments, the platform data, the team's read, the team's
   * name, and the repository last. Without its repository (renamed or gone) only the team's name is left to read.
   */
  private async oneDelete(r: AppRun, reader: GithubClient): Promise<void> {
    const repository = await planStep(r.items, "repository", r.full, () => this.deletedRepository(r, reader));
    if (repository.item.status === "blocked") {
      r.done = true;
      return;
    }
    const specs: Spec[] = [];
    const next = (s: Omit<Spec, "after" | "chain">): void => void specs.push({ ...s, chain: true });
    const teamSlug = githubAppTeam(this.prefix, r.app.slug);
    const repo = r.repo;
    if (repo) {
      next({
        kind: "actions",
        name: `${r.name}: Actions`,
        fn: () => actionsSwitch(reader, () => this.writer(r), this.org, repo.name, false, "no workflow runs in a deleted app's repository (ADR-0092 section 4)"),
        needs: ADMIN_WRITE,
      });
      for (const e of appRepositoryEnvironments(this.input.inst, r.app)) {
        next({ kind: "environment", name: `${r.name}: ${e.name}`, fn: () => this.deleteObject(r, reader, `environments/${seg(e.name)}`, "nothing deploys to it any more"), needs: ADMIN_WRITE });
      }
      next({ kind: "platform-data", name: `${r.name}: ${PLATFORM_VIEW_VARIABLE}`, fn: () => this.deleteObject(r, reader, `actions/variables/${PLATFORM_VIEW_VARIABLE}`, "the platform data of a deleted app"), needs: VIEW_VARIABLE_WRITE });
      next({ kind: "team-access", name: `${teamSlug} on ${r.name}: read`, fn: () => this.teamRead(r, teamSlug, reader, repo), needs: ACCESS_WRITE });
    }
    next({ kind: "team", name: `${this.org}/${teamSlug}`, fn: () => this.teamRename(r, teamSlug, reader), needs: TEAM_WRITE });
    if (repo) {
      const del = decommissionSettings(this.input.inst as DecommissionInstanceView).repository === "delete";
      next({ kind: del ? "delete" : "rename", name: r.full, fn: () => Promise.resolve(this.repositoryLast(r, repo, del)), needs: ADMIN_WRITE });
    }
    await this.rows(r, specs);
  }

  /**
   * The app's repository, by its name only: in the installation's list (r.found), the instance's (saf-instance = the
   * prefix) and not archived; otherwise read by that name, where GitHub's redirect (301) says an earlier run or a person
   * renamed it; the redirect is never followed, and nothing is looked up under a new name (ADR-0061 section 4). A 404
   * only says that no repository the installation reaches has the name: a private one the installation doesn't hold (an
   * owner deselected it, the App was installed again with fewer) answers the same, so the team decides (deletedOr404).
   * Found by the read but not in the list (it joined the installation during the run, or is readable without being
   * selected): waiting for an organisation owner to select it, the next run goes on.
   */
  private async deletedRepository(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const found = r.found;
    if (found) {
      r.props = propertyValues(await reader.get(`${this.repoPath(found.name)}/properties/values`));
      const mark = githubInstanceProperty();
      if (r.props.get(mark) !== this.prefix) {
        throw new CheckFailed([`${r.full} exists without ${mark}=${this.prefix}: it isn't this instance's, and the delete never touches it (GH-15). A person renames or deletes it, and the next run goes on.`]);
      }
      if (found.archived) throw new CheckFailed([`${r.full} is archived, so nothing of it can be deleted: an organisation owner unarchives it (its settings, Danger Zone), and the next run goes on.`]);
      r.repo = found;
      return { status: "ok", detail: `${found.id}, marked ${mark}=${this.prefix}: its objects go below, the repository last` };
    }
    const a = await reader.findMoved(this.repoPath(r.name));
    if (a.status === 301) return { status: "ok", detail: "gone: GitHub answers its name with a redirect (301), so it was renamed; nothing is looked up under a new name, and no write follows (ADR-0061)" };
    if (a.status === 404) return this.deletedOr404(r, reader);
    // Readable without being in the list: it joined during the run, or it is readable without being selected (an
    // internal repository; Verify in sandbox: GH-49).
    throw new WaitingFor([
      `${r.full} exists, but wasn't in the automation App's installation when this run listed it: an organisation owner selects it on the installation's page (${this.session.installPage}) if it isn't there, and the next run goes on.`,
    ]);
  }

  /**
   * GitHub's 404 to the repository's name, read with the team (ADR-0092 section 4): the delete renames the team before
   * the repository, so while {prefix}-{slug} is still the instance's under its name, this delete hasn't renamed or
   * deleted the repository, and the 404 is a repository outside the installation as likely as a gone one. The app
   * waits for an organisation owner, never reads gone: its landing zone's record stays (record.sh), so its slug isn't
   * free and a new app of it adopts nothing. Once no instance's team has the name (renamed by an earlier run, or by
   * hand as the text says), the 404 is gone. A team of the name that isn't the instance's says nothing either way, and a
   * new app of the slug refuses it (the create's team check). Left: a repository that leaves the installation after
   * the team's rename and before its own row reads gone too (runbook decommission-app.md).
   */
  private async deletedOr404(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const slug = githubAppTeam(this.prefix, r.app.slug);
    const team = await this.teamOf(r, reader);
    if (team.state === "ours") {
      const n = githubDeletedName(slug, r.app.decommission?.requestedOn, r.app.incarnation ?? 0);
      throw new WaitingFor([
        `GitHub answers ${r.full} with 404, and the team ${slug} is still the instance's under its name, so this delete hasn't renamed or deleted the repository: a 404 is no proof that it's gone (a repository outside the automation App's installation answers the same), so nothing is written. If ${r.full} still exists, an organisation owner selects it on the installation's page (${this.session.installPage}). If a person deleted it, an organisation owner renames the team ${slug} by hand to ${typeof n === "string" ? n : `a name of the runbook decommission-app.md (${n.problem})`} (the organisation's Teams, the team's settings). The next run goes on.`,
      ]);
    }
    return {
      status: "ok",
      detail:
        team.state === "missing"
          ? "gone: no repository of this name in the automation App's installation, and no team of the app's name, which the delete renames before the repository (renamed or deleted by an earlier run, or by hand; nothing is looked up under a new name)"
          : `gone: no repository of this name in the automation App's installation; the team ${slug} isn't the instance's, so a new app of the slug refuses it`,
    };
  }

  /** An object of the repository, by its path below it: deleted when there (DELETE, a 404 counts as done), else gone. */
  private async deleteObject(r: AppRun, reader: GithubClient, below: string, why: string): Promise<StepPlan> {
    const path = `${this.repoPath(r.name)}/${below}`;
    if ((await reader.find(path)) === undefined) return { status: "ok", detail: "gone" };
    return {
      status: "extra",
      detail: `delete: ${why}`,
      change: async () => {
        await this.writer(r).writeAnswer("DELETE", path, undefined, [404]);
      },
    };
  }

  /**
   * The team's access to the repository: read, before its name goes (ADR-0061 section 4 gives the repository to the
   * team; a run stopped after the rename never leaves its write behind). A team gone under its name, or not the
   * instance's, is left alone.
   */
  private async teamRead(r: AppRun, slug: string, reader: GithubClient, repo: ReachedRepository): Promise<StepPlan> {
    const t = await this.teamOf(r, reader);
    if (t.state === "missing") return { status: "ok", detail: `gone: no team ${slug} (renamed by an earlier run, or by hand; nothing is looked up under a new name)` };
    if (t.state === "foreign") return { status: "ok", detail: `not the instance's team (no ${this.teamMark()} in its description): left alone` };
    const why = "the team keeps the repository it worked on, read only, before its name goes (ADR-0061 section 4)";
    const repos = await reader.list(`/orgs/${seg(this.org)}/teams/${seg(t.slug)}/repos`);
    const hit = repos.find((x) => num(x, "id") === repo.id);
    const now = isObject(hit) ? str(hit, "role_name") : undefined;
    if (now === "read") return { status: "ok", detail: `read: ${why}` };
    return {
      status: now ? "update" : "create",
      detail: `${now ? `${now} -> ` : ""}read: ${why}`,
      change: async () => {
        await this.writer(r).write("PUT", `/orgs/${seg(this.org)}/teams/${seg(t.slug)}/repos/${seg(this.org)}/${seg(r.name)}`, { permission: "pull" });
      },
    };
  }

  /** The team's new name (githubDeletedName), so its name is free for a new app; done once no team has the old one. */
  private async teamRename(r: AppRun, slug: string, reader: GithubClient): Promise<StepPlan> {
    const t = await this.teamOf(r, reader);
    if (t.state === "missing") return { status: "ok", detail: "gone: no team has this name any more (renamed by an earlier run, or by hand; nothing is looked up under a new name)" };
    if (t.state === "foreign") return { status: "ok", detail: `not the instance's team (no ${this.teamMark()} in its description): left alone, and a new app of the slug refuses it too` };
    const first = this.deletedName(r, slug);
    return {
      status: "extra",
      detail: `rename to ${first}: its name is free for a new app; the team keeps its members and the repository (read)`,
      change: async () => {
        const name = await this.renameTo(r, `the team ${slug}`, slug, (n) => this.writer(r).writeAnswer("PATCH", `/orgs/${seg(this.org)}/teams/${seg(t.slug)}`, { name: n }, [422]));
        if (name !== first) r.items.push({ status: "ok", kind: "team", name: `${this.org}/${slug}`, detail: `renamed to ${name}: GitHub has a team named ${first} already` });
      },
    };
  }

  /**
   * The repository, last (ADR-0092 section 4): renamed {name}-deleted-{requestedOn} (githubDeletedName) and kept with
   * its marks, or with instance.yaml decommission.repository delete deleted under its own name (every app repository on
   * GitHub is a starter; a failed delete is tried again under that name by the next run). The organisation's setting
   * refusing the delete (403): renamed and kept, with a warning row, as whether repositories are deleted is the
   * organisation's call. A 404 to the delete: gone already.
   */
  private repositoryLast(r: AppRun, repo: ReachedRepository, del: boolean): StepPlan {
    const first = this.deletedName(r, r.name);
    const path = this.repoPath(repo.name);
    const rename = (): Promise<string> => this.renameTo(r, r.full, r.name, (n) => this.writer(r).writeAnswer("PATCH", path, { name: n }, [422]));
    const renamedOther = (name: string): void => {
      if (name !== first) r.items.push({ status: "ok", kind: "rename", name: r.full, detail: `renamed to ${name}: GitHub has a repository named ${first} already` });
    };
    if (del) {
      return {
        status: "extra",
        detail: `delete, under its own name (instance.yaml decommission.repository: delete); if the organisation's setting refuses it, renamed ${first} and kept`,
        change: async () => {
          const a = await this.writer(r).writeAnswer("DELETE", path, undefined, [403, 404]);
          if (a.status !== 403) return;
          const name = await rename();
          renamedOther(name);
          const said = str(a.json, "message");
          throw new Reported([
            `kept as ${name}: the organisation's setting refused its delete (HTTP 403${said ? `, GitHub: "${said.slice(0, 200)}"` : ""}), so it was renamed instead and its name is free for a new app. Whether repositories are deleted is the organisation's call.`,
          ]);
        },
      };
    }
    return {
      status: "extra",
      detail: `rename to ${first}: kept (instance.yaml decommission.repository: keep) with its marks, under ${githubWorkflowsRuleset(this.prefix)}; its name is free for a new app`,
      change: async () => renamedOther(await rename()),
    };
  }

  /** The first new name of a deleted app's team or repository; a name GitHub can't take blocks the row (a person's step). */
  private deletedName(r: AppRun, name: string): string {
    const n = githubDeletedName(name, r.app.decommission?.requestedOn, r.app.incarnation ?? 0);
    if (typeof n !== "string") throw new Blocked([n.problem]);
    return n;
  }

  /**
   * Renames `what` with `call` to the first name GitHub takes: githubDeletedName's, then -2 to -9 after it while GitHub
   * answers 422 that the name is taken (nameTaken). Any other 422 fails the row; every name taken, or one too long,
   * blocks it for a person (runbook decommission-app.md).
   */
  private async renameTo(r: AppRun, what: string, name: string, call: (next: string) => Promise<GithubAnswer>): Promise<string> {
    const taken: string[] = [];
    for (let attempt = 1; attempt <= GITHUB_DELETED_NAME_TRIES; attempt++) {
      const next = githubDeletedName(name, r.app.decommission?.requestedOn, r.app.incarnation ?? 0, attempt);
      if (typeof next !== "string") throw new Blocked([`GitHub has ${taken.join(", ")} already, and ${next.problem}`]);
      const a = await call(next);
      if (a.status !== 422) return next;
      if (!nameTaken(a.json)) {
        const said = str(a.json, "message");
        throw new CheckFailed([`renaming ${what} to ${next}: GitHub answered HTTP 422${said ? `: "${said.slice(0, 200)}"` : ""}.`]);
      }
      taken.push(next);
    }
    throw new Blocked([`GitHub has a name from ${taken[0]} to ${taken.at(-1)} for each try already, so ${what} keeps its name: a person renames it (runbook decommission-app.md), and the next run goes on.`]);
  }
}
