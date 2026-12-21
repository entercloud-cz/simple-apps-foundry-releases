import { CheckFailed, isObject, own, parseJsonText } from "../pipeline/common.js";
import { oneAdministratorOf, selfApprovalRow } from "../onboarding/one-administrator.js";
import { instanceDefault } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { Blocked, WaitingFor, applyStep, exitCode, planStep } from "../scm/items.js";
import type { Item, StepPlan } from "../scm/items.js";
import type { AppData } from "../validate-app.js";
import { PLATFORM_VIEW_VARIABLE, VIEW_MAX_BYTES, allowlistProblem, renderPlatformView } from "../pipeline/view.js";
import { MAX_TOKEN_REPOSITORIES, MintRefused } from "./automation.js";
import type { AutomationApp, Permissions, Reach, ReachedRepository } from "./automation.js";
import { seedWaitsFor } from "./caller.js";
import type { GithubClient, GithubPacer, RateLimit } from "./client.js";
import { ENVIRONMENT_VARIABLES, adminBypassOff, appRepositoryEnvironments, branchPolicies, environmentBody, environmentDiffs, selfApprovalOf, variableDiffs } from "./environments.js";
import type { AppRepositoryEnvironment, EnvironmentVariable } from "./environments.js";
import { githubAppTeam, githubCallerFile, githubDeliveryProperty, githubInstanceProperty, githubPlatformTeam, githubPlatformViewProperty, githubWorkflowsRuleset } from "./names.js";
import { repositoryCreateCall, repositoryMarks } from "./repository.js";
import { seedOf } from "./seed.js";
import type { Seed } from "./seed.js";

/**
 * The unit `github` of an app or website (ADR-0090 section 5), applied as the automation App by `platform github app
 * plan|apply`, over the batch of apps its job got (ADR-0088 section 6: one call over a list).
 *
 * Phase `repository` (job `github_repository`, after the landing zones' first pass), per app:
 *
 *   repository     {prefix}-{slug}, created with its marks in one call (repositoryCreateCall: auto_init, saf-instance
 *                  and saf-delivery, section 6) while the automation App's installation holds at least one repository;
 *                  a repository it creates is in its installation at once (GH-36), and GitHub's answer must carry both
 *                  marks (custom_properties, GH-38), or nothing more is written to it. An existing one must carry both
 *                  marks: one without them is refused and never marked here (GH-15). Archived, or another default
 *                  branch than app.yaml's: blocked. A team of the app's name that isn't the instance's blocks the
 *                  create, so no repository is left behind.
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
 *   branch-policy  exactly the environment's branch;
 *   variables      AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID of the app's delivery identity in that
 *                  environment (--lz-outputs), which signs in there through its federated credential (section 11).
 *
 * Phase `delivery` (job `github_delivery`, after the releases), per app whose repository the installation reaches:
 *
 *   repository     as the phase repository left it: both marks, not archived, app.yaml's default branch. A repository
 *                  the installation doesn't reach waits (phase repository creates it first).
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
 *   team-access    the team's write on the repository, once the caller is on the default branch: right after the seed
 *                  in the run that seeds, or checked and repaired on every run of a seeded repository, and only while
 *                  the organisation ruleset {prefix}-workflows holds the repository (its caller file can't be changed
 *                  by a push, sections 5 and 7): until then the row waits for an organisation owner's step (B46), and
 *                  a team that holds more keeps it. No one but the automation App pushes before the seed, so the seed
 *                  never finds anyone's work on GitHub's first commit (ADR-0090 sections 5 and 7 as amended 2026-12-10).
 *
 * A row that depends on another (an environment's branch policy and variables on it, the seed on the platform data,
 * team-access on the seed) isn't planned or written while that row is blocked or failed. The seed's row is planned
 * anyway, so a seeded repository says so and its team's write is still checked; it writes nothing after a platform
 * data row that is blocked or failed.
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
 *            team, the platform team): ORG_READ, which no repository can narrow.
 *   create   administration and the organisation's custom properties (CREATE), over the whole installation: the
 *            repository doesn't exist yet, so no token can name it. The one token of the unit that isn't narrower.
 *   writes   one token per app, minted only when one of its rows writes: that one repository and the permissions of
 *            the rows that write. An app that changed nothing mints none. GitHub's 422 to it (the repository left the
 *            installation, or the installation hasn't accepted a permission the rows need, such as actions_variables)
 *            makes that app wait; the others go on.
 *   property phase delivery's hash write: one token per app whose hash differs, organization_custom_properties write
 *            only, naming that one repository (ADR-0090 section 5 as amended 2026-12-10). No other write carries that
 *            permission: the seed's and the variable's go with the app's write token. Verify in sandbox: GH-42.
 */

export const GITHUB_APP_PHASES = ["repository", "delivery"] as const;
export type GithubAppPhase = (typeof GITHUB_APP_PHASES)[number];

/** A batch's reads: the marks and rulesets (metadata), environments and branch policies (actions), variables, teams. */
const READ: Permissions = { metadata: "read", actions: "read", environments: "read", members: "read" };
/** A new repository's app: its team and the platform team, organisation objects (members). */
const ORG_READ: Permissions = { metadata: "read", members: "read" };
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
 * The view's hash on the repository (the organisation's property values, GH-15), with a token of its own that holds
 * nothing else (ADR-0090 section 5 as amended 2026-12-10). GH-15 found that permission reaching repositories outside
 * the installation; whether a token minted for one repository narrows it to that one is untested, so the token and
 * the call name the app's own repository only. Verify in sandbox: GH-42.
 */
const VIEW_HASH_WRITE: Permissions = { organization_custom_properties: "write" };
/** The seed: the Git database's writes, and workflows for the caller file under .github/workflows. */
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
  items: Item[];
}

export interface GithubAppRunResult {
  phase: GithubAppPhase;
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

/** The seed's writes: a blob per binary file, the tree, the commit and the ref's update (ADR-0090 section 7). */
export const seedWrites = (seed: Seed): number => seed.files.filter((f) => f.binary).length + 3;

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
  /** Phase delivery: the repository's custom property values, as its repository row read them. */
  props?: Map<string, unknown>;
  /** Phase delivery: the seed row plans the seed, so the team's write comes after it. */
  seeding?: boolean;
}

/**
 * A row to plan: its object, the permissions its write needs (or, for a row that writes only what differs, a function
 * that says so once it is planned), and the row (by index) it depends on. `planPast`: the row is planned even when
 * that one is blocked or failed (its plan gets it and decides), and still doesn't write then.
 */
interface Spec {
  kind: string;
  name: string;
  fn: (dep?: Item) => Promise<StepPlan>;
  needs: Permissions | (() => Permissions);
  after?: number;
  planPast?: true;
}

/** A planned row. */
interface Row {
  item: Item;
  change?: () => Promise<void>;
  needs?: Permissions;
  after?: Item;
}

/** A row ended blocked, or its write failed: the rows that depend on it neither plan nor write. */
const unusable = (i: Item): boolean => i.status === "blocked" || (i.result !== undefined && i.result !== "done");

/** The phase repository of every app of the batch (see the module's comment). */
export class GithubAppUnit {
  private readonly org: string;
  private readonly prefix: string;
  private readonly phaseName: GithubAppPhase;
  private platform: { id: number; slug: string } | undefined;
  /** Phase delivery: the check of saf-platform-view's definition, read once per run before the first hash write. */
  private viewProperty: Promise<void> | undefined;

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
    const open = runs.filter((r) => !r.done);
    if (open.length) await this.phase(open);
    return {
      phase: this.phaseName,
      apply: this.apply,
      organization: this.org,
      apps: runs.map((r) => ({
        slug: r.app.slug,
        repository: r.full,
        exit: exitCode(r.items),
        ...(r.repo ? { ids: { repositoryId: r.repo.id, ownerId: r.repo.ownerId } } : {}),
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
    if (reach.state !== "ok") {
      GithubAppUnit.rowOnAll(runs, "reach", reach.detail, reach.state === "none");
      return;
    }
    for (const r of runs) {
      const found = reach.repositories.get(r.name.toLowerCase());
      if (found) r.found = found;
    }
    // The existing repositories, a read token per batch of them; then the new ones, which read organisation objects only.
    const existing = runs.filter((r) => r.found);
    for (let i = 0; i < existing.length; i += MAX_TOKEN_REPOSITORIES) {
      if (this.stoppedAll(runs)) return;
      const got = await this.reader(existing.slice(i, i + MAX_TOKEN_REPOSITORIES));
      for (const r of got?.apps ?? []) {
        if (this.stoppedAll(runs)) return;
        await (this.phaseName === "delivery" ? this.oneDelivery(r, got!.client) : this.one(r, got!.client));
      }
    }
    const fresh = runs.filter((r) => !r.found);
    if (this.phaseName === "delivery") {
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
        client = await this.session.client({ permissions: ORG_READ });
      } catch (e) {
        if (!(e instanceof CheckFailed)) throw e;
        GithubAppUnit.rowOnAll(fresh, "token", e.problems.join(" "), e instanceof WaitingFor);
      }
      for (const r of client ? fresh : []) {
        if (this.stoppedAll(runs)) return;
        await this.one(r, client!);
      }
    }
    this.stoppedAll(runs);
  }

  /**
   * The read token of a batch of existing repositories. GitHub's 422 to it: the installation's list read again, the
   * apps whose repository left it since the reach wait (the next run goes on), and a token for the rest.
   */
  private async reader(chunk: AppRun[]): Promise<{ client: GithubClient; apps: AppRun[] } | undefined> {
    const permissions = this.phaseName === "delivery" ? DELIVERY_READ : READ;
    const mint = (apps: AppRun[]): Promise<GithubClient> => this.session.client({ permissions, repositories: apps.map((r) => r.name) });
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

  /** Once GitHub's limits stopped the run: one waiting row on every app still open, and true. */
  private stoppedAll(runs: AppRun[]): boolean {
    if (!this.pacer.stopped) return false;
    GithubAppUnit.rowOnAll(runs, "limits", this.pacer.stopped, true);
    return true;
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
    const teamSlug = githubAppTeam(this.prefix, r.app.slug);
    specs.push({ kind: "team", name: `${this.org}/${teamSlug}`, fn: () => this.team(r, teamSlug, reader), needs: TEAM_WRITE });
    const environments = appRepositoryEnvironments(this.input.inst, r.app);
    const approvals = this.approvalsRow(r, environments);
    if (approvals) specs.push({ kind: "approvals", name: "approvals.allowSelfApproval is true", fn: () => Promise.resolve(approvals), needs: {} });
    for (const e of environments) {
      const state: { exists?: boolean } = {};
      const at = specs.length;
      specs.push({ kind: "environment", name: `${r.name}: ${e.name}`, fn: () => this.environment(r, e, reader, state), needs: ADMIN_WRITE });
      specs.push({ kind: "branch-policy", name: `${r.name}: ${e.name}: ${e.branch}`, fn: () => this.branchPolicy(r, e, reader, state), needs: ADMIN_WRITE, after: at });
      specs.push({ kind: "variables", name: `${r.name}: ${e.name}: ${ENVIRONMENT_VARIABLES.join(", ")}`, fn: () => this.variables(r, e, reader, state), needs: VARIABLES_WRITE, after: at });
    }
    await this.rows(r, specs);
  }

  /** The app's rows planned in order (a row whose row above is blocked or failed held), then on apply their writes. */
  private async rows(r: AppRun, specs: Spec[]): Promise<void> {
    const rows: Row[] = [];
    for (const s of specs) {
      if (this.pacer.stopped) break;
      const dep = s.after !== undefined ? rows[s.after]!.item : undefined;
      if (dep && unusable(dep) && !s.planPast) {
        rows.push({ item: this.held(r, s.kind, s.name, dep, this.apply ? "written" : "planned") });
        continue;
      }
      const { item, change } = await planStep(r.items, s.kind, s.name, () => s.fn(dep));
      rows.push({ item, ...(change ? { change } : {}), needs: typeof s.needs === "function" ? s.needs() : s.needs, ...(dep ? { after: dep } : {}) });
    }
    if (this.pacer.stopped) {
      // An apply's rows planned before the stop aren't written: they say so (the plan's rows are what it found).
      if (this.apply) for (const x of rows) if (x.change) GithubAppUnit.notWritten(x.item);
      return;
    }
    if (this.apply) await this.write(r, rows);
    if (!this.pacer.stopped) r.finished = true;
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
   * permissions of the rows that write (none when they need nothing of it: the hash alone has its own token). A row
   * whose row above ended blocked or failed doesn't write.
   */
  private async write(r: AppRun, rows: Row[]): Promise<void> {
    const todo = rows.filter((x) => x.change);
    if (!todo.length) return;
    const needs = permissionsOf(todo.map((x) => x.needs ?? {}));
    try {
      if (Object.keys(needs).some((k) => k !== "metadata")) r.writer = await this.session.client({ permissions: needs, repositories: [r.name] });
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      const refused = e instanceof MintRefused;
      const detail =
        refused && e.permissions
          ? `not written: GitHub refused the token of ${r.full}'s writes (HTTP 422): ${e.problems.join(" ").replace(/^POST \S+ answered HTTP 422: /, "")}`
          : refused
            ? `not written: GitHub refused the token of ${r.full}'s writes (HTTP 422): the installation no longer reaches the repository, or the automation App lacks one of ${permissionsText(needs)}. The next run goes on.`
            : `not written: ${e.problems.join(" ")}`;
      for (const x of todo) Object.assign(x.item, { status: "blocked", detail, ...(refused || e instanceof WaitingFor ? { waiting: true } : {}) });
      return;
    }
    for (const x of todo) {
      if (this.pacer.stopped) {
        GithubAppUnit.notWritten(x.item);
        continue;
      }
      if (x.after && unusable(x.after)) {
        Object.assign(x.item, { status: "blocked", detail: `not written: the ${x.after.kind} row above says why`, ...(x.after.waiting ? { waiting: true } : {}) });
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
      const lacking = await this.lackingMarks(reader, found.name);
      if (lacking.length) {
        throw new CheckFailed([
          `${r.full} exists without ${lacking.join(" and ")}: ${lacking.some((m) => m.startsWith(`${githubInstanceProperty()}=`)) ? "it isn't this instance's, and the instance never takes over or marks a repository it didn't create: rename or delete it (GH-15)" : `the organisation ruleset that keeps its workflow files holds only repositories marked ${githubDeliveryProperty()}: an organisation owner sets ${githubDeliveryProperty()}=${this.prefix} on it (its settings, Custom properties)`}.`,
        ]);
      }
      if (found.defaultBranch !== branch) throw new CheckFailed([this.branchProblem(r, found.defaultBranch)]);
      r.repo = found;
      return { status: "ok", detail: `${found.id}, marked ${this.marksText()}` };
    }
    // A team of the app's name that isn't the instance's blocks the create, so no repository is left behind.
    const team = await this.teamOf(r, reader);
    if (team.state === "foreign") throw new CheckFailed([`${this.foreignTeam(githubAppTeam(this.prefix, r.app.slug))} So ${r.full} isn't created.`]);
    return {
      status: "create",
      detail: `${call.body.visibility}, with GitHub's first commit and the marks ${this.marksText()}, in the automation App's installation at once (ADR-0090 section 6)`,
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
              `${r.full} exists, but the automation App's installation doesn't reach it: if it is this instance's, an organisation owner selects it on the installation's page (${this.session.installPage}); if it isn't, rename or delete it (GH-15). The next run goes on.`,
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
        // GitHub's answer carries the properties it set (GH-38): without both marks the repository is neither this
        // instance's to the next run nor held by {prefix}-workflows, so nothing more is written to it.
        const props = isObject(a.json) ? own(a.json, "custom_properties") : undefined;
        const unset = Object.entries(repositoryMarks(this.prefix))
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
    return `${r.full}'s default branch is ${now || "unknown"}, but app.yaml says ${want} (repository.defaultBranch), and its environments take deployments from ${want} only: rename the branch on GitHub (its settings, Default branch) or change app.yaml.`;
  }

  private marksText(): string {
    return Object.entries(repositoryMarks(this.prefix))
      .map(([k, v]) => `${k}=${v}`)
      .join(" and ");
  }

  /** The marks the repository lacks (GET .../properties/values; metadata read). */
  private async lackingMarks(reader: GithubClient, name: string): Promise<string[]> {
    const values = await reader.get(`${this.repoPath(name)}/properties/values`);
    return Object.entries(repositoryMarks(this.prefix))
      .filter(([k, v]) => !(Array.isArray(values) && values.some((x) => str(x, "property_name") === k && own(x, "value") === v)))
      .map(([k, v]) => `${k}=${v}`);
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
    const why = `deployments from ${e.branch} only`;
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
   * One app's phase delivery: its repository as the phase repository left it, the platform data, the seed, then the
   * team's write.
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
    await this.rows(r, [
      { kind: "platform-data", name: `${r.name}: ${PLATFORM_VIEW_VARIABLE} and ${githubPlatformViewProperty()}`, fn: () => this.platformData(r, reader, view), needs: () => view.needs },
      { kind: "seed", name: `${r.name}: ${githubCallerFile()} on ${branch}`, fn: (dep) => this.seed(r, reader, dep), needs: SEED_WRITE, after: 0, planPast: true },
      { kind: "team-access", name: `${teamSlug} on ${r.name}: write`, fn: () => this.teamAccess(r, teamSlug, reader), needs: ACCESS_WRITE, after: 1 },
    ]);
  }

  /** The repository as the phase repository left it: both marks, not archived, app.yaml's default branch. */
  private async deliveryRepository(r: AppRun, reader: GithubClient): Promise<StepPlan> {
    const found = r.found!;
    if (found.archived) throw new CheckFailed([`${r.full} is archived: the unit writes nothing to it.`]);
    const values = await reader.get(`${this.repoPath(found.name)}/properties/values`);
    r.props = new Map((Array.isArray(values) ? values : []).filter(isObject).map((x) => [String(own(x, "property_name")), own(x, "value")]));
    const lacking = Object.entries(repositoryMarks(this.prefix))
      .filter(([k, v]) => r.props!.get(k) !== v)
      .map(([k, v]) => `${k}=${v}`);
    if (lacking.length) throw new CheckFailed([`${r.full} exists without ${lacking.join(" and ")}: it isn't this instance's app repository as the phase repository makes it, and nothing is written to it (GH-15).`]);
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
   * The token of the hash's write (ADR-0090 section 5 as amended 2026-12-10): organization_custom_properties write and
   * nothing else, for the app's own repository. GitHub's 422 to it makes the app wait, as to its write token.
   */
  private async propertyWriter(r: AppRun): Promise<GithubClient> {
    try {
      return await this.session.client({ permissions: VIEW_HASH_WRITE, repositories: [r.name] });
    } catch (e) {
      if (!(e instanceof MintRefused)) throw e;
      throw new WaitingFor([
        e.permissions
          ? `not written: GitHub refused the token of ${r.full}'s property write (HTTP 422): ${e.problems.join(" ").replace(/^POST \S+ answered HTTP 422: /, "")}`
          : `not written: GitHub refused the token of ${r.full}'s property write (HTTP 422): the installation no longer reaches the repository, or the automation App lacks ${permissionsText(VIEW_HASH_WRITE)}. The next run goes on.`,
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
    const callerPath = githubCallerFile().split("/").map(seg).join("/");
    if ((await reader.find(`${base}/contents/${callerPath}`, { ref: branch })) !== undefined) {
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
}
