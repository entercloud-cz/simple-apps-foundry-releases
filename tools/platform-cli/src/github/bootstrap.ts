import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { instanceDefault, platformConfigDefaultBranch } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import type { BootstrapOutputs } from "../ado/bootstrap.js";
import { renderGenerated, renderGithubCodeOwners } from "../provisioning/generate.js";
import { oneAdministratorOf, phaseReport, selfApprovalRow, stateOfRows } from "../onboarding/one-administrator.js";
import type { OneAdministratorReport, StandInId, StandInRead } from "../onboarding/one-administrator.js";
import { Blocked, WaitingFor, runStep } from "../scm/items.js";
import type { Item, StepPlan } from "../scm/items.js";
import { appReach, appRepositorySlug } from "./app-reach.js";
import type { DeliveryMarks } from "./app-reach.js";
import type { GithubClient } from "./client.js";
import { ENVIRONMENT_VARIABLES, adminBypassOff, branchPolicies, bypassState, environmentBody, environmentDiffs, platformConfigEnvironments, selfApprovalOf, variableDiffs } from "./environments.js";
import type { EnvironmentSigner, EnvironmentVariable } from "./environments.js";
import {
  githubChecksRuleset,
  githubCoreRepository,
  githubCoreTagCreationRuleset,
  githubCoreTagsRuleset,
  githubDeliveryProperty,
  githubInstanceProperty,
  githubPlatformConfigRepository,
  githubPlatformConfigReviewRuleset,
  githubPlatformConfigRuleset,
  githubApp,
  githubPlatformTeam,
  githubPlatformViewProperty,
  githubWebsiteProperty,
  githubWorkflowsRuleset,
} from "./names.js";
import type { GithubAppRole } from "./names.js";
import { environmentVerdict } from "./removed.js";
import type { PruneState } from "./removed.js";

/** The instance's two GitHub Apps (ADR-0081 section 6). */
const APP_ROLES: readonly GithubAppRole[] = ["automation", "portal"];

/**
 * `platform github bootstrap plan|apply --phase organization|teams|core|config|environments`: the GitHub objects of
 * an instance (ADR-0081 sections 3, 7 and 10), the twin of `platform ado bootstrap`, run once by an owner of the
 * organisation with their own token (`gh auth token`, scopes repo, workflow and admin:org). Plan only reads; apply creates and
 * updates object by object and deletes nothing but an environment's extra deployment branch and, with --prune, the
 * GitHub environments of an environment instance.yaml no longer names (ADR-0092 section 6). The organisation may
 * hold other work (ADR-0081 section 3), so:
 *
 * - every repository the instance creates gets the custom property saf-instance = naming.prefix at once, and an
 *   existing repository of one of the instance's names without that value stops the phase (blocked): the instance
 *   never takes over what isn't marked as its own (GH-15). Its team carries the mark in its description;
 * - organisation-level changes (the properties' definitions, the ruleset {prefix}-workflows) are rows of their own
 *   (`organizationLevel`), listed again below the plan; the organisation's other settings are only read.
 *
 *   organization  reads the organisation: the person is an owner, Actions run in its repositories, the artifact
 *                 retention (at least the 30 days a run may wait for its reviewers, section 4), the OIDC subject
 *                 template (GitHub's default is what the instance's federated credentials match, GH-1) and the base
 *                 permission of its members (never changed, GH-33): admin is a blocked row (every member could then
 *                 change the rulesets and the environments), write and an unknown value are warn rows. Defines the
 *                 custom properties saf-instance, saf-delivery, saf-website and saf-platform-view (strings, values
 *                 editable by organisation actors only, open question 8; saf-delivery marks the app and website
 *                 repositories, ADR-0090 section 5; saf-website the website repositories, which {prefix}-checks
 *                 excludes, ADR-0091 section 4; saf-platform-view holds the SHA-256 of a repository's platform data,
 *                 section 8) when they are missing. Reads where the instance's two Apps are installed (ADR-0086, a row
 *                 `app-reach` each): the automation App on platform-config, on core or on all repositories is blocked;
 *                 never changed here. Makes the organisation ruleset {prefix}-workflows (ADR-0090 section 5: no push
 *                 to a repository marked saf-delivery changes .github/workflows/**, the automation App its one bypass
 *                 actor) once instance.yaml has scm.github.apps; until then that row is a warn.
 *   teams         the platform team {prefix}-platform (closed; GitHub makes its creator a maintainer): the approvers
 *                 of the platform's environments and the code owners of platform-config (section 7). In `manual` its
 *                 members are kept on GitHub (a warn row below two: a change needs a reviewer other than its author);
 *                 in `teamSync` and `emu` a person links it to approvals.platformTeam on GitHub (GH-10).
 *   core          {prefix}-core (private, marked): Actions access `organization`, so the instance's repositories may
 *                 call its reusable workflows (GH-3); the platform team may read it; two rulesets on every tag
 *                 (`~ALL`): {prefix}-core-tags (no deletion, no update, no force push, no bypass: GH-3, GH-33) and
 *                 {prefix}-core-tag-creation (no creation, the organisation's owners bypass it: GH-33; amended
 *                 2026-12-05). Pushes nothing: `instance.sh core` pushes the release's tag (ADR-0067), and only after
 *                 this phase succeeded, so both rulesets exist before the first tag.
 *   config        {prefix}-platform-config (private, marked): while it has no commit, instance.yaml (the --instance
 *                 file, byte for byte) and .github/CODEOWNERS (the platform team owns everything), else only compared;
 *                 the platform team may write (code owners need it); GitHub's default OIDC subject when the
 *                 organisation has a template; two rulesets on the default branch: {prefix}-platform-config-review (the
 *                 code owners' review, no approval of one's own last push, stale approvals dismissed; with
 *                 approvals.allowSelfApproval the platform team may bypass it, for pull requests, and only it) and
 *                 {prefix}-platform-config (a pull request, the required check `validation` from GitHub Actions
 *                 (section 8), no deletion, no force push, no bypass; amended 2026-12-05). Until the review ruleset
 *                 is in place, {prefix}-platform-config asks for the review itself (fail closed). The repository
 *                 allows auto-merge (its own setting), which the portal App uses on a request's pull request (section 5).
 *   environments  (a blocked row, and nothing written, while the members' base permission is admin) in platform-config,
 *                 as src/github/environments.ts defines them: per environment platform-{env}-plan (no reviewer: the
 *                 plan job only previews), platform-{env}, provisioning-{env} (no reviewer, ADR-0090 section 4) and, in
 *                 an environment that hosts apps, always platform-entra-{env} (ADR-0090 section 4: reviewed with
 *                 approvals.entraChanges separate; with pullRequest without reviewers, written so, or its reviewers
 *                 taken away, only while platform-config's review ruleset requires the platform team's review, else a
 *                 blocked row and nothing written for it, ADR-0051; never deleted), then github (no reviewer,
 *                 ADR-0090 section 4); a reviewed one has the platform team as required reviewer, self-review
 *                 prevented unless approvals.allowSelfApproval; administrators may not bypass any of them
 *                 (can_admins_bypass false, its own row `admin-bypass`, read back after the write, blocked if GitHub
 *                 didn't take it: US17.11, ADR-0085; Verify in sandbox: GH-17); deployments from the default branch
 *                 only; the variables AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID of the identity its
 *                 jobs sign in as through their federated credential (section 6): that environment's provisioning
 *                 identity, for github the automation App's signer id-{prefix}-github-automation and for
 *                 platform-entra-{env} the Entra provisioning identity, both of the portal host (--identities, the
 *                 bootstraps' outputs). Then, with --prune (what instance.sh read: platform-config's history and the
 *                 identities' credentials), each environment of platform-config of an environment instance.yaml no
 *                 longer names (rows `removed-environment`, ADR-0092 section 6): extra, deleted by apply, once no
 *                 credential names it; blocked and waiting while one does; without --prune a warn row.
 *
 * Every call is one of the instance's organisation, its own repositories or GitHub's public apps. TODO(verify) GH-17:
 * the calls as an owner with an OAuth token of the GitHub CLI.
 */

export type GithubBootstrapPhase = "organization" | "teams" | "core" | "config" | "environments";
export const GITHUB_BOOTSTRAP_PHASES: readonly GithubBootstrapPhase[] = ["organization", "teams", "core", "config", "environments"];

/** The required check of platform-config's ruleset: the job of its validation workflow (ADR-0081 section 8). */
export const VALIDATION_CHECK = "validation";
/** The longest an Actions artifact must live: a job waiting for its reviewers (ADR-0081 section 4). */
export const ARTIFACT_DAYS = 30;
/** The token scopes the phases need (a classic or OAuth token; a fine-grained token lists none). */
/** repo: the repositories; workflow: the seed's .github/workflows/validation.yml; admin:org: the properties, the team and the organisation ruleset. */
const SCOPES = ["repo", "workflow", "admin:org"];

export interface GithubRepoRef {
  id: number;
  name: string;
  defaultBranch: string;
  visibility: string;
}

export interface GithubBootstrapResult {
  /** The organisation's page. */
  organization: string;
  /** The organisation's ID: the repository_owner_id of its OIDC tokens (ADR-0081 section 6). */
  organizationId?: number;
  /**
   * organization: the automation App's installation in the organisation (onboarding's B46 and B47; ADR-0090 sections 5
   * and 6): null while it is installed nowhere; absent when the organisation's installations couldn't be read. Its
   * repository_selection, the page where an owner changes its repositories, and `appRepositories`, the instance's app
   * and website repositories ({prefix}-{slug}) among its selected ones, from the first app repository on (instance.sh
   * github repository); absent when they couldn't be listed (GitHub refuses that list to a person's token, GH-36) or the
   * installation has all repositories.
   */
  automationAppInstallation?: { selection: string; settingsUrl: string; appRepositories?: string[] } | null;
  /** teams: the platform team, null while it doesn't exist. */
  team?: { id: number; slug: string } | null;
  /**
   * core: the repository (null while it doesn't exist), the address `instance.sh core` pushes to, and its tags among
   * [coreVersion] (instance.yaml's release; `platform instance status` needs no more).
   */
  core?: { repository: GithubRepoRef | null; cloneUrl: string; tags: string[] };
  /** config: platform-config, null while it doesn't exist. */
  config?: { repository: GithubRepoRef | null };
  /**
   * core, config, environments on an instance with approvals.allowSelfApproval and production (ADR-0085): what stands
   * in for a second person, read by this phase or named by who reads it; `platform instance status` reads it back.
   */
  oneAdministrator?: OneAdministratorReport;
}

const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};
const num = (o: unknown, k: string): number | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
};
const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const seg = (s: string): string => encodeURIComponent(s);

/**
 * Whether `actual` holds everything of `desired`: objects key by key (extra keys of GitHub's answer are fine), arrays
 * element by element with equal length, other values equal. Rules are compared sorted by type.
 */
export function holds(desired: unknown, actual: unknown): boolean {
  if (Array.isArray(desired)) {
    if (!Array.isArray(actual) || actual.length !== desired.length) return false;
    return desired.every((d, i) => holds(d, actual[i]));
  }
  if (isObject(desired)) return isObject(actual) && Object.entries(desired).every(([k, v]) => holds(v, own(actual, k)));
  return desired === actual;
}

const byType = (rules: unknown): unknown[] => (Array.isArray(rules) ? [...rules].sort((a, b) => String(str(a, "type")).localeCompare(String(str(b, "type")))) : []);

/** A repository ruleset's condition: the refs it holds. */
export interface RefConditions {
  ref_name: { include: string[]; exclude: string[] };
}
/** A custom property and the values of it a ruleset's condition names. */
export interface PropertyValues {
  name: string;
  property_values: string[];
}
/**
 * An organisation ruleset's condition on repositories: those whose custom property has one of the values (include),
 * except those whose property has one of its values (exclude).
 */
export interface PropertyConditions {
  repository_property: { include: PropertyValues[]; exclude: PropertyValues[] };
}

/** An organisation branch ruleset's condition: the refs it holds in the repositories whose custom property has one of the values. */
export type PropertyRefConditions = RefConditions & PropertyConditions;

/**
 * A ruleset as the platform writes it: a repository's on its refs, the organisation's push ruleset on marked
 * repositories, or the organisation's branch ruleset on their default branch.
 */
export interface RulesetBody<C extends RefConditions | PropertyConditions = RefConditions | PropertyConditions> {
  name: string;
  target: "branch" | "tag" | "push";
  enforcement: "active";
  conditions: C;
  bypass_actors: unknown[];
  rules: { type: string; parameters?: Record<string, unknown> }[];
}

/**
 * The kind of --phase environments' rows of a removed environment's GitHub environments (ADR-0092 section 6):
 * `platform instance status` reads them for their own step (B49), not for B37.
 */
export const REMOVED_ENVIRONMENT_KIND = "removed-environment";

/** The kind of --phase organization's row of {prefix}-checks: `platform instance status` reads it for its own step (B48). */
export const CHECKS_RULESET_KIND = "org-checks-ruleset";

/** The files {prefix}-workflows keeps: every workflow of a repository, its caller of core's delivery workflow among them. */
export const WORKFLOW_FILES = ".github/workflows/**";

/**
 * {prefix}-workflows (ADR-0090 section 5): an organisation push ruleset on the repositories marked saf-delivery =
 * prefix, the instance's app and website repositories (platform-config and core carry only saf-instance, so only their
 * own rulesets): no push changes a file under .github/workflows/, so the caller of core's delivery workflow stays as the
 * platform wrote it. A push ruleset holds every ref, so it has no ref condition; the automation App, which seeds the
 * caller (ADR-0090 section 7), is its one bypass actor, by its App ID (`Integration`), always: `pull_request` is for
 * branch rulesets only. GH-4 and GH-15 made this shape by hand (on saf-instance); Verify in sandbox: GH-38 (on
 * saf-delivery, written by this phase).
 *
 * The App must be installed in the organisation first: on 2026-12-10 GitHub refused the create with an App installed
 * nowhere as its bypass actor, 422 "Validation Failed", errors: ["Actor {prefix}-{org}-automation integration must be
 * part of the ruleset source or owner organization"] (the App's name in place of {prefix}-{org}-automation). So the
 * phase creates it only after the first repository's installation (B47), and onboarding orders B46 after B47.
 */
export function workflowsRuleset(prefix: string, automationAppId: number): RulesetBody<PropertyConditions> {
  return {
    name: githubWorkflowsRuleset(prefix),
    target: "push",
    enforcement: "active",
    conditions: { repository_property: { include: [{ name: githubDeliveryProperty(), property_values: [prefix] }], exclude: [] } },
    bypass_actors: [{ actor_type: "Integration", actor_id: automationAppId, bypass_mode: "always" }],
    rules: [{ type: "file_path_restriction", parameters: { restricted_file_paths: [WORKFLOW_FILES] } }],
  };
}

/**
 * The check workflow {prefix}-checks requires, a file of core: the release mirror carries every
 * `.github/workflows/saf-*.yml` into the instance's {prefix}-core (tools/scripts/release-bundle.mjs), so each release
 * tag there has it from the release that brought it.
 */
export const CHECKS_WORKFLOW = ".github/workflows/saf-checks.yml";

/**
 * {prefix}-checks (ADR-0083 section 4, ADR-0090 section 5, ADR-0091 sections 1 and 4): an organisation branch ruleset
 * on the default branch of the instance's app repositories, that requires core's check workflow before a pull request
 * merges: the platform check, the build and the scan, without credentials (.github/workflows/saf-checks.yml).
 * Delivery's own jobs run the same checks after the merge and stay the gate.
 *
 * - Its repositories: those marked saf-delivery = prefix (the app and website repositories, as {prefix}-workflows),
 *   except those marked saf-website = prefix, the websites (ADR-0091 section 4): a website's live publish is a push to
 *   its default branch, which this rule would refuse, and its checks run in its publish (saf-website.yml's job check).
 *   A website whose mark is gone falls inside the ruleset and its push is refused: fails closed, and the unit github
 *   writes the mark again. A ruleset without the exclusion (made before it) differs, so this phase updates it.
 *
 * - The workflow is {prefix}-core's at the instance's pinned release, `refs/tags/<coreVersion>`, as the callers use core
 *   (ADR-0081 section 4): a core upgrade moves it, written by this phase with the owner's `--apply` (ADR-0081 section 3)
 *   once the new coreVersion is on platform-config's default branch. The tags of {prefix}-core never move
 *   ({prefix}-core-tags), so the ruleset names no commit.
 * - GitHub documents that this rule blocks direct pushes to the branches it targets (a push has no pull request whose
 *   workflow could pass): the automation App, which seeds a repository (ADR-0090 section 7) and commits an app's upgrade
 *   (ADR-0083 section 8) straight to its default branch, is its one bypass actor, always, as for {prefix}-workflows; GitHub
 *   takes it only once the App is installed in the organisation (GH-38). Everyone else changes the default branch by
 *   pull request. `do_not_enforce_on_create`: the repository's create call makes its default branch with GitHub's first
 *   commit, where no workflow can have run.
 *
 * Verify in sandbox: GH-26 (the ref's form, the run's GITHUB_WORKFLOW_REF and GITHUB_WORKFLOW_SHA, a direct push
 * refused and the App's let through), GH-47 (the exclusion stored as sent, a website's push let through).
 */
export function checksRuleset(prefix: string, automationAppId: number, coreRepositoryId: number, coreVersion: string): RulesetBody<PropertyRefConditions> {
  return {
    name: githubChecksRuleset(prefix),
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] },
      repository_property: {
        include: [{ name: githubDeliveryProperty(), property_values: [prefix] }],
        exclude: [{ name: githubWebsiteProperty(), property_values: [prefix] }],
      },
    },
    bypass_actors: [{ actor_type: "Integration", actor_id: automationAppId, bypass_mode: "always" }],
    rules: [
      {
        type: "workflows",
        parameters: { do_not_enforce_on_create: true, workflows: [{ path: CHECKS_WORKFLOW, repository_id: coreRepositoryId, ref: `refs/tags/${coreVersion}` }] },
      },
    ],
  };
}

/**
 * Every tag of the repository: `~ALL`, not `refs/tags/v*`. GitHub matches a ruleset's patterns with fnmatch, where `*`
 * doesn't cross a `/` (its example: `qa/*` "will not match `qa/foo/bar`"), so `refs/tags/v*` leaves `refs/tags/v0/x` out,
 * while the platform identities' credentials (`job_workflow_ref matches '...@refs/tags/v*'`) very likely accept it (Verify
 * in sandbox: GH-20, GH-33: whether Entra's `matches` lets `*` cross `/`). The instance's core holds release tags only,
 * created by `instance.sh core` as `refs/tags/<version>` and never moved or deleted by anything, so no tag needs to stay
 * outside either ruleset. `~ALL` is documented for "all branches"; for a tag ruleset it is GitHub's "All tags" (Verify in
 * sandbox: GH-33).
 */
const ALL_TAGS = (): RefConditions => ({ ref_name: { include: ["~ALL"], exclude: [] } });

/**
 * {prefix}-core-tags: no tag of core is ever deleted, moved or force-pushed, by anyone, an owner included: no bypass
 * (GH-3; that an owner who bypasses {prefix}-core-tag-creation is still bound by this one: Verify in sandbox: GH-33).
 */
export function coreTagsRuleset(prefix: string): RulesetBody<RefConditions> {
  return {
    name: githubCoreTagsRuleset(prefix),
    target: "tag",
    enforcement: "active",
    conditions: ALL_TAGS(),
    bypass_actors: [],
    rules: [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "update" }],
  };
}

/**
 * The bypass of {prefix}-core-tag-creation: the organisation's owners, always. `instance.sh core` pushes the release tag
 * with an owner's own token (ADR-0081). GitHub's REST documentation: `actor_id` "is ignored" for `OrganizationAdmin`
 * (1 is what older documentation asked for), `bypass_mode` is `always`, `pull_request` or `exempt`, and `pull_request`
 * "is only applicable to branch rulesets". `always` leaves a bypass audit entry (`exempt` would not). Verify in
 * sandbox: GH-33.
 */
export const ORGANIZATION_ADMIN_BYPASS = { actor_type: "OrganizationAdmin", actor_id: 1, bypass_mode: "always" } as const;

/**
 * {prefix}-core-tag-creation: nobody but an organisation owner creates a tag in core, whatever its name (ALL_TAGS: a
 * name with a slash, `v0/x`, is no `refs/tags/v*`). The `creation` rule: "only allow
 * users with bypass permission to create matching refs". A second ruleset beside {prefix}-core-tags, so that the
 * creation bypass never weakens the tags' immutability: {prefix}-core-tags has no bypass, and an owner who bypasses this
 * ruleset is still bound by that one (Verify in sandbox: GH-33: GitHub's documentation says the rules of all rulesets
 * that match a ref are aggregated, but not how a bypass of one interacts with the others; the same question as GH-32).
 *
 * Why it exists: `{prefix}-core` is write for whoever the organisation's base permission, a custom organisation role, a
 * GitHub App on all repositories or a direct grant gives write, and write creates a new tag. The platform identities'
 * federated credentials take core's workflow at any `v*` tag, so a missing layer of defence, not a takeover: the credential
 * also pins platform-config's environment, environments deploy from the default branch only, the caller pins the
 * version through a reviewed pull request, and `instance.sh core` stops on a tag at another commit.
 */
export function coreTagCreationRuleset(prefix: string): RulesetBody<RefConditions> {
  return {
    name: githubCoreTagCreationRuleset(prefix),
    target: "tag",
    enforcement: "active",
    conditions: ALL_TAGS(),
    bypass_actors: [{ ...ORGANIZATION_ADMIN_BYPASS }],
    rules: [{ type: "creation" }],
  };
}

/**
 * The one bypass of the instance's rulesets on platform-config (ADR-0081, amended 2026-12-05): the platform team, for pull requests only,
 * so a direct push stays refused. A Team actor takes the team's ID; `bypass_mode: pull_request` is GitHub's "for pull
 * requests only". GitHub's documentation lists teams as bypass actors, "excluding secret teams" (the platform team is
 * visible); it doesn't say whether the team needs access to the repository. Verify in sandbox: GH-32.
 */
export const teamBypass = (teamId: number) => ({ actor_type: "Team", actor_id: teamId, bypass_mode: "pull_request" }) as const;

const REVIEW = {
  required_approving_review_count: 1,
  dismiss_stale_reviews_on_push: true,
  require_code_owner_review: true,
  require_last_push_approval: true,
  required_review_thread_resolution: false,
};

/**
 * {prefix}-platform-config: every change of the default branch is a pull request that passes `validation`, and
 * nothing deletes or force-pushes the branch. It has no bypass.
 *
 * `reviewElsewhere` says the review is held by the ruleset {prefix}-platform-config-review, so this one asks for none
 * (count 0) and an actor that bypasses that one never skips this one (Verify in sandbox: GH-32: that GitHub keeps
 * the rules of the other rulesets in force for a bypassing actor). While the review ruleset isn't in place and
 * matching, this ruleset holds the review itself (the combined shape of before 2026-12-05), so the default branch
 * never loses it: it fails closed.
 */
export function platformConfigRuleset(prefix: string, actionsAppId: number, reviewElsewhere: boolean): RulesetBody<RefConditions> {
  return {
    name: githubPlatformConfigRuleset(prefix),
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    bypass_actors: [],
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: reviewElsewhere
          ? {
              required_approving_review_count: 0,
              dismiss_stale_reviews_on_push: false,
              require_code_owner_review: false,
              require_last_push_approval: false,
              required_review_thread_resolution: false,
            }
          : { ...REVIEW },
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: VALIDATION_CHECK, integration_id: actionsAppId }],
        },
      },
    ],
  };
}

/**
 * {prefix}-platform-config-review: the platform team's review of every pull request. It holds the review and nothing
 * else, so that its bypass list can too. With `bypassTeamId` (the platform team's ID, with approvals.allowSelfApproval,
 * ADR-0034) the members of that team may merge any pull request without it, only through a pull request; without,
 * nobody bypasses.
 */
export function platformConfigReviewRuleset(prefix: string, bypassTeamId?: number): RulesetBody<RefConditions> {
  return {
    name: githubPlatformConfigReviewRuleset(prefix),
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    bypass_actors: bypassTeamId === undefined ? [] : [{ ...teamBypass(bypassTeamId) }],
    rules: [{ type: "pull_request", parameters: { ...REVIEW } }],
  };
}

/**
 * A bypass list as sorted keys: the type, the actor's ID and the mode (an absent mode is GitHub's default, `always`).
 * An `OrganizationAdmin` has no ID that matters: GitHub's documentation says `actor_id` "is ignored" for it, so what the
 * answer holds there (1, null, none) is never drift.
 */
const bypassKeys = (list: unknown): string[] =>
  (Array.isArray(list) ? list : [])
    .map((a) => {
      const type = str(a, "actor_type") ?? "";
      return `${type} ${type === "OrganizationAdmin" ? "-" : String(isObject(a) ? own(a, "actor_id") : "")} ${str(a, "bypass_mode") ?? "always"}`;
    })
    .sort();

export interface RulesetDrift {
  /** What differs from the desired ruleset, by name (target, enforcement, conditions, bypass_actors, rules). */
  differs: string[];
  /**
   * GitHub didn't return the bypass list. Its REST documentation says the property is returned only to a reader with
   * write access to the ruleset, so an absent list is unknown, never "nobody may bypass".
   */
  bypassUnknown: boolean;
}

/** Compares a stored ruleset with the desired one on what the platform owns (extra keys of GitHub's answer are fine). */
export function rulesetDrift(desired: RulesetBody, actual: Record<string, unknown>): RulesetDrift {
  const differs: string[] = (["target", "enforcement", "conditions"] as const).filter((k) => !holds(desired[k], own(actual, k)));
  const list = own(actual, "bypass_actors");
  const bypassUnknown = !Array.isArray(list);
  if (!bypassUnknown && JSON.stringify(bypassKeys(desired.bypass_actors)) !== JSON.stringify(bypassKeys(list))) differs.push("bypass_actors");
  if (!holds(byType(desired.rules), byType(own(actual, "rules")))) differs.push("rules");
  return { differs, bypassUnknown };
}

/**
 * Fail closed: what GitHub answers to a ruleset's write is what it stored. A rule or condition it dropped, or changed,
 * is a failed row, so the phase exits non-zero (instance.sh core pushes no tag) and the ruleset isn't taken as in place.
 * An answer without the bypass list says nothing about it: only the other parts are compared.
 */
function confirmStored(desired: RulesetBody, answer: unknown): void {
  const name = desired.name;
  if (!isObject(answer)) throw new CheckFailed([`GitHub's answer to writing ${name} holds no ruleset: treat it as not in place, look at it on GitHub and run the phase again.`]);
  const { differs } = rulesetDrift(desired, answer);
  if (differs.length) throw new CheckFailed([`GitHub stored ${name} differently from what was sent (${differs.join(", ")} differ in its answer): treat it as not in place, look at it on GitHub and run the phase again.`]);
}

/** A custom property's value that holds `prefix`: the string itself, or a list (a multi-select value) that has it. */
export function holdsValue(value: unknown, prefix: string): boolean {
  return value === prefix || (Array.isArray(value) && value.includes(prefix));
}

/**
 * Whether a property's definition gives the prefix to repositories nobody set a value on. It returns "default" when
 * its default value holds the prefix, "required" when it is required (every repository of the organisation then gets
 * its default), and undefined otherwise. For a property a ruleset targets (saf-delivery), that puts every repository
 * under the ruleset. For one a ruleset excludes (saf-website), it takes every app repository out (ADR-0091 section 4).
 * The bootstrap's property rows and the unit's read of saf-website's definition (websitePropertyProblem) share it.
 */
export function definitionMarksByDefault(definition: unknown, prefix: string): "default" | "required" | undefined {
  if (!isObject(definition)) return undefined;
  if (holdsValue(own(definition, "default_value"), prefix)) return "default";
  return own(definition, "required") === true ? "required" : undefined;
}

/** That `login` is an active owner of `org` (GET /orgs/{org}/memberships/{login}), else a CheckFailed that ends with `why`. */
export async function requireOwner(client: GithubClient, org: string, login: string, why: string): Promise<void> {
  const m = await client.find(`/orgs/${seg(org)}/memberships/${seg(login)}`);
  if (!isObject(m)) throw new CheckFailed([`organisation ${org} not found, or ${login} isn't a member of it.`]);
  if (str(m, "state") !== "active" || str(m, "role") !== "admin") {
    throw new CheckFailed([`${login} is ${str(m, "state") === "active" ? `a ${str(m, "role") ?? "member"}` : "not yet an active member"} of ${org}, not an owner: ${why}`]);
  }
}

export class GithubBootstrap {
  readonly items: Item[] = [];
  readonly result: GithubBootstrapResult;
  private readonly org: string;
  private readonly prefix: string;
  /** The organisation's OIDC subject template, read once (null: GitHub's default). */
  private orgSubject: string[] | null | undefined;
  /** GET /orgs/{org} as an owner's token reads it, once (its ID, the members' base permission). */
  private orgBody: unknown;
  /** The organization phase's read: whether the automation App has an installation in the organisation (undefined: not read). */
  private automationInstallation: boolean | undefined;

  constructor(
    private readonly client: GithubClient,
    private readonly inst: Instance,
    private readonly apply: boolean,
    private readonly instancePath?: string,
    /** The bootstrap outputs per environment (--identities): the provisioning identities the platform environments name. */
    private readonly identities: Readonly<Record<string, BootstrapOutputs>> = {},
    /** What instance.sh read for a removed environment's GitHub environments (--prune, ADR-0092 section 6). */
    private readonly prune?: PruneState,
  ) {
    const gh = inst.scm.github;
    if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
    this.org = gh.organization;
    this.prefix = inst.naming.prefix;
    this.result = { organization: `${client.host.web}/${seg(this.org)}` };
  }

  private step(kind: string, name: string, fn: () => Promise<StepPlan>, organizationLevel = false): Promise<Item> {
    return runStep(this.items, this.apply, kind, name, fn, organizationLevel ? { organizationLevel: true } : {});
  }

  private get orgPath(): string {
    return `/orgs/${seg(this.org)}`;
  }

  private repoPath(name: string): string {
    return `/repos/${seg(this.org)}/${seg(name)}`;
  }

  private get teamSlug(): string {
    return githubPlatformTeam(this.prefix);
  }

  /** The person, their token's scopes, and that they own the organisation: every phase needs an owner. */
  async resolve(): Promise<void> {
    await this.step("owner", `${this.org}`, async () => {
      const me = await this.client.answer("/user");
      const login = str(me.json, "login");
      if (!login) throw new CheckFailed(["GET /user returned no login: the token isn't a person's."]);
      const scopes = me.headers.get("x-oauth-scopes");
      if (scopes !== null) {
        const have = scopes.split(",").map((s) => s.trim());
        const lacking = SCOPES.filter((s) => !have.includes(s));
        if (lacking.length) throw new CheckFailed([`the token of ${login} lacks the scopes ${lacking.join(", ")}: gh auth refresh -h ${this.client.host.host} -s ${lacking.join(",")}, then export GITHUB_TOKEN=$(gh auth token) again.`]);
      }
      await requireOwner(this.client, this.org, login, "an owner of the organisation runs these phases (the properties, the teams and the marks need one).");
      this.orgBody = await this.client.find(this.orgPath);
      this.result.organizationId = num(this.orgBody, "id");
      return { status: "ok", detail: `${login} is an owner` };
    });
  }

  // ------------------------------------------------------------------------------------------
  // organization
  // ------------------------------------------------------------------------------------------

  async organization(): Promise<void> {
    await this.step("actions", `${this.org}: Actions`, async () => {
      const p = await this.client.get(`${this.orgPath}/actions/permissions`);
      const enabled = str(p, "enabled_repositories");
      const allowed = str(p, "allowed_actions") ?? "unknown";
      if (enabled === "none") throw new CheckFailed([`Actions are off for every repository of ${this.org}: an owner turns them on (Settings, Actions, General); every workflow of the instance needs them.`]);
      if (enabled === "selected") return { status: "warn", detail: `Actions run only in selected repositories (allowed actions: ${allowed}): an owner adds each repository of the instance there, platform-config, core and every app's (an organisation-level change)` };
      return { status: "ok", detail: `on for all repositories, allowed actions: ${allowed}` };
    });
    await this.step("retention", `${this.org}: artifacts and logs`, async () => {
      const r = await this.client.find(`${this.orgPath}/actions/permissions/artifact-and-log-retention`);
      const days = num(r, "days");
      if (days === undefined) return { status: "warn", detail: "could not read the retention: check by hand that artifacts live at least 30 days" };
      const max = num(r, "maximum_allowed_days");
      if (days < ARTIFACT_DAYS) {
        return { status: "warn", detail: `${days} days, less than the ${ARTIFACT_DAYS} days a run may wait for its reviewers (ADR-0081 section 4): an owner may raise it${max ? `, up to ${max}` : ""}` };
      }
      return { status: "ok", detail: `${days} days${max ? ` (maximum ${max})` : ""}; rollbacks read release records, not artifacts` };
    });
    await this.step("oidc", `${this.org}: OIDC subject`, async () => {
      const keys = await this.orgSubjectTemplate();
      if (!keys) return { status: "ok", detail: "GitHub's default, which the instance's federated credentials match (GH-1)" };
      return {
        status: "warn",
        detail: `the organisation's template includes ${keys.join(", ")}: the instance's repositories use GitHub's default instead (the phase config sets it for platform-config); the organisation's template stays as it is (ADR-0081 section 3)`,
      };
    });
    await this.step("base-permission", `${this.org}: base permission`, async () => this.basePermission());
    const intoInstance = "a repository's admin could move a repository into the instance (ADR-0081 open question 8)";
    await this.propertyRow(
      githubInstanceProperty(),
      "the mark of the instance's repositories",
      "The SAF instance (its naming prefix) that owns this repository. Set only by the instance's onboarding and automation (ADR-0081).",
      intoInstance,
    );
    await this.propertyRow(
      githubDeliveryProperty(),
      "the mark of the instance's app and website repositories, which its organisation rulesets target (ADR-0090 section 5)",
      "The SAF instance (its naming prefix) whose app or website this repository is: the instance's organisation rulesets apply to it. Set only by the instance's onboarding and automation (ADR-0090).",
      intoInstance,
      "target",
    );
    await this.propertyRow(
      githubWebsiteProperty(),
      "the mark of the instance's website repositories, which the organisation ruleset that checks an app's pull requests leaves out, so a website's live publish stays a push (ADR-0091 section 4)",
      "The SAF instance (its naming prefix) whose public website this repository is: the instance's ruleset of pull request checks leaves it out, so its publish stays a push. Set only by the instance's onboarding and automation (ADR-0091).",
      "a repository's admin could take an app's repository out of the ruleset that checks its pull requests (ADR-0091 section 4)",
      "exclude",
    );
    await this.propertyRow(
      githubPlatformViewProperty(),
      "the SHA-256 of an app or website repository's platform data (its variable SAF_PLATFORM), which delivery checks before it reads them (ADR-0090 section 8)",
      "The SHA-256 of this repository's platform data, the SAF instance's view in the variable SAF_PLATFORM: delivery refuses a view whose hash differs. Set only by the instance's automation (ADR-0090).",
      "a repository's admin, who may change its variables, could give delivery other platform data and their hash (ADR-0090 section 8)",
    );
    await this.appReachRows();
    await this.workflowsRulesetRow();
    await this.checksRulesetRow();
  }

  /**
   * A custom property of the organisation that marks the instance's repositories (saf-instance, ADR-0081; saf-delivery,
   * ADR-0090 section 5; saf-website, ADR-0091 section 4) or holds what only the instance sets on them
   * (saf-platform-view, section 8: a SHA-256, within GitHub's 75 characters of a string value), an organisation-level
   * change: defined when missing as a string, not required, its values editable by organisation actors only (open
   * question 8), so that no repository's admin can move a repository into the instance, under its rulesets or out of
   * one, or set the hash of a repository's platform data (`guards` says which). One defined otherwise stops the phase;
   * an owner looks at who defined it.
   * `ruleset`: an organisation ruleset targets the property (saf-delivery) or excludes it (saf-website), so a value
   * every repository gets (required, or a default value that is the prefix) would put platform-config and core under
   * the rulesets, or take every app repository out of {prefix}-checks: blocked, not a warn.
   */
  private async propertyRow(property: string, role: string, description: string, guards: string, ruleset?: "target" | "exclude"): Promise<void> {
    await this.step(
      "property",
      `${this.org}: ${property}`,
      async () => {
        const p = await this.client.find(`${this.orgPath}/properties/schema/${seg(property)}`);
        if (isObject(p)) {
          const type = str(p, "value_type");
          const editable = str(p, "values_editable_by");
          if (type !== "string") throw new CheckFailed([`${property} exists as ${String(type)}, not as a string: the instance can't set its value on its repositories; an owner looks at who defined it.`]);
          if (editable !== "org_actors") {
            throw new CheckFailed([`${property}'s values are editable by ${String(editable ?? "unknown")}: only organisation actors may set them, or ${guards}. An owner changes that (Settings, Custom properties).`]);
          }
          const marks = definitionMarksByDefault(p, this.prefix);
          const byDefault = marks === "default";
          if (ruleset && marks) {
            const under = `${githubPlatformConfigRepository(this.prefix)} and ${githubCoreRepository(this.prefix)} among them, under the organisation ruleset ${githubWorkflowsRuleset(this.prefix)} (ADR-0090 section 5)`;
            const out = "the organisation ruleset that checks an app's pull requests (ADR-0091 section 4), so they would merge unchecked";
            const why =
              ruleset === "target"
                ? byDefault
                  ? `defined with the default value ${this.prefix}: it puts every repository nobody gave another value, ${under}`
                  : `required: every repository of the organisation gets a value, its default when nobody sets one, so a default of ${this.prefix} would put every repository, ${under}`
                : byDefault
                  ? `defined with the default value ${this.prefix}: it marks every repository nobody gave another value as a website, the instance's app repositories among them, and takes them out of ${out}`
                  : `required: every repository of the organisation gets a value, its default when nobody sets one, so a default of ${this.prefix} would mark every app repository of the instance as a website and take it out of ${out}`;
            throw new CheckFailed([`${property} is ${why}. An owner makes it not required, without a default value (Settings, Custom properties), then runs this phase again.`]);
          }
          if (own(p, "required") === true) return { status: "warn", detail: "required: every repository of the organisation gets a value, not only the instance's" };
          return { status: "ok", detail: "a string, values editable by organisation actors only" };
        }
        return {
          status: "create",
          detail: `a string, not required, values editable by organisation actors only: ${role}`,
          change: async () => {
            await this.client.write("PUT", `${this.orgPath}/properties/schema/${seg(property)}`, {
              value_type: "string",
              required: false,
              description,
              values_editable_by: "org_actors",
            });
          },
        };
      },
      true,
    );
  }

  /**
   * The organisation ruleset {prefix}-workflows (ADR-0090 section 5), an organisation-level change: created, or updated
   * when it lacks what the platform owns. Its one bypass actor is the automation App, so until instance.yaml has
   * scm.github.apps (instance.sh github-apps), and until the App's first installation (the first app repository, B47),
   * the row waits as a warn, and the phase's other rows go on. Nothing is open meanwhile: the first app repository
   * holds only GitHub's first commit, and no team has write on it before provisioning's unit github gives it.
   */
  private async workflowsRulesetRow(): Promise<void> {
    const name = githubWorkflowsRuleset(this.prefix);
    await this.step(
      "org-ruleset",
      `${this.org}: ${name}`,
      async () => {
        const why = `no push to a repository marked ${githubDeliveryProperty()}=${this.prefix} changes a file under ${WORKFLOW_FILES}, but the automation App's (ADR-0090 section 5; Verify in sandbox: GH-38)`;
        const app = this.inst.scm.github?.apps?.automation;
        if (!app) return { status: "warn", detail: `waits for the automation App, its one bypass actor: run this phase again once instance.yaml has scm.github.apps (instance.sh github-apps): ${why}` };
        const plan = await this.rulesetPlan(`${this.orgPath}/rulesets`, {}, () => true, workflowsRuleset(this.prefix, app.appId), why, "GH-38");
        // Made only once the App has an installation (the first app repository's, B47): GitHub refuses an App installed
        // nowhere in the organisation as a bypass actor (422, see workflowsRuleset). A ruleset already there is checked
        // and put right as always.
        if (plan.status === "create" && this.automationInstallation !== true) {
          return {
            status: "warn",
            detail: `made after the first repository's installation (B47): GitHub takes the automation App as its bypass actor only once the App is installed in the organisation (instance.sh github repository <slug>, then the installation)${this.automationInstallation === undefined ? "; the organisation's installations couldn't be read" : ""}: run this phase again after it: ${why}`,
          };
        }
        return plan;
      },
      true,
    );
  }

  /**
   * The organisation ruleset {prefix}-checks (ADR-0083 section 4), an organisation-level change like {prefix}-workflows,
   * and like it a warn while the automation App, its one bypass actor, isn't in instance.yaml or installed anywhere. It
   * names core's check workflow at the instance's release, so it also waits for {prefix}-core and that release with the
   * workflow (B35; a release before the workflow has none, and the ruleset then stays as it is). It isn't made for
   * internal app repositories: GitHub documents that a private repository's workflow (core's) runs only on private
   * repositories, so every pull request there would wait for a check that can't run (Verify in sandbox: GH-26). The
   * visibility comes first, before the App: an internal instance's row never waits for the App. One that exists anyway
   * (the instance went from private to internal, or someone made it by hand) is a blocked row with its id, never
   * changed or deleted here: an owner deletes it.
   */
  private async checksRulesetRow(): Promise<void> {
    const name = githubChecksRuleset(this.prefix);
    await this.step(
      CHECKS_RULESET_KIND,
      `${this.org}: ${name}`,
      async () => {
        const core = githubCoreRepository(this.prefix);
        const version = this.inst.coreVersion;
        const why = `a pull request to the default branch of a repository marked ${githubDeliveryProperty()}=${this.prefix}, but not ${githubWebsiteProperty()}=${this.prefix} (a website: its publish checks it, ADR-0091 section 4), merges only once ${core}'s ${CHECKS_WORKFLOW} at ${version} passed (the platform check, the build and the scan, without credentials; delivery stays the gate), and nobody but the automation App pushes to that branch directly (ADR-0083 section 4; Verify in sandbox: GH-26)`;
        const visibility = this.inst.scm.github?.repositoryVisibility ?? instanceDefault<"private" | "internal">("$defs/scm/properties/github/properties/repositoryVisibility");
        if (visibility !== "private") {
          const cannot = `the instance's app and website repositories are ${visibility} (scm.github.repositoryVisibility), and GitHub runs a ruleset's workflow from the private ${core} only on private repositories, so their pull requests would wait for checks that can't run (Verify in sandbox: GH-26)`;
          const id = num(
            (await this.client.list(`${this.orgPath}/rulesets`, {})).find((r) => str(r, "name") === name),
            "id",
          );
          if (id !== undefined) {
            throw new CheckFailed([
              `${name} exists (id ${id}), but ${cannot}: every pull request to the default branch of a repository it targets waits for them. The instance makes no ${name} for ${visibility} repositories and never deletes one: an owner deletes it on GitHub (the organisation's Settings, Repository, Rulesets, ${name}, Delete ruleset) or with gh api -X DELETE orgs/${this.org}/rulesets/${id}, then runs this phase again. Delivery checks every change meanwhile.`,
            ]);
          }
          return { status: "warn", detail: `not made: ${cannot}. Delivery checks every change as before: ${why}` };
        }
        const app = this.inst.scm.github?.apps?.automation;
        if (!app) return { status: "warn", detail: `waits for the automation App, its one bypass actor: run this phase again once instance.yaml has scm.github.apps (instance.sh github-apps): ${why}` };
        const repo = await this.repository(core);
        if (!repo) return { status: "warn", detail: `waits for ${core} and its release ${version} (B35: instance.sh github core, then instance.sh core ${version}): ${why}` };
        const file = await this.client.find(`${this.repoPath(core)}/contents/${CHECKS_WORKFLOW.split("/").map(seg).join("/")}`, { ref: `refs/tags/${version}` }, [409]);
        if (!isObject(file)) {
          return {
            status: "warn",
            detail: `${core} has no ${CHECKS_WORKFLOW} at ${version}: the release isn't there yet (instance.sh core ${version}), or it came before the check workflow; a ruleset already there stays as it is: ${why}`,
          };
        }
        const plan = await this.rulesetPlan(`${this.orgPath}/rulesets`, {}, () => true, checksRuleset(this.prefix, app.appId, repo.id, version), why, "GH-26");
        if (plan.status === "create" && this.automationInstallation !== true) {
          return {
            status: "warn",
            detail: `made after the first repository's installation (B47): GitHub takes the automation App as its bypass actor only once the App is installed in the organisation${this.automationInstallation === undefined ? "; the organisation's installations couldn't be read" : ""}: run this phase again after it: ${why}`,
          };
        }
        return plan;
      },
      true,
    );
  }

  /**
   * One row per App of the instance (ADR-0086): where it is installed, judged by src/github/app-reach.ts. The automation
   * App on {prefix}-platform-config, on {prefix}-core or on all repositories is blocked; the portal App outside
   * platform-config and the app repositories is a warn. Read with the person's token, never changed (an installation's
   * repositories are an organisation owner's choice on GitHub):
   *
   * - GET /orgs/{org}/installations (GitHub: the authenticated user must be an organisation owner; the scope it documents
   *   for a classic token, `admin:read`, is no scope of GitHub's list, so admin:org is assumed: Verify in sandbox: GH-36),
   *   each App found by its ID in scm.github.apps, before that by the name its manifest proposes;
   * - a selected installation's repositories with GET /user/installations/{id}/repositories, which GitHub documents for
   *   a GitHub App's user access token only. When it refuses the person's token (GH-36: it does, 403), the automation
   *   App's row is a warn that says where to look, never ok.
   */
  private async appReachRows(): Promise<void> {
    const gh = this.inst.scm.github;
    const access = gh?.repositoryAccess ?? instanceDefault<"selected" | "all">("$defs/scm/properties/github/properties/repositoryAccess");
    let installations: unknown[] | undefined;
    let refusal = "GitHub refused your token";
    try {
      installations = await this.client.listIn(`${this.orgPath}/installations`, "installations", {}, [401, 403, 404]);
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      refusal = e.problems.join(" ");
    }
    for (const role of APP_ROLES) {
      const known = gh?.apps?.[role];
      const proposed = githubApp(this.org, this.prefix, role);
      await this.step("app-reach", `${this.org}: the ${role} App`, async () => {
        if (installations === undefined) {
          return {
            status: "warn",
            detail: `could not read the organisation's App installations (${refusal}): look on GitHub (the organisation's Settings, GitHub Apps) where ${known ? `the App ${known.appId}` : proposed} is installed: the automation App never on ${githubPlatformConfigRepository(this.prefix)} or ${githubCoreRepository(this.prefix)} (ADR-0086)`,
          };
        }
        const found = installations.find((i) => (known ? num(i, "app_id") === known.appId : str(i, "app_slug") === proposed));
        if (role === "automation") {
          this.automationInstallation = found !== undefined;
          if (!found) this.result.automationAppInstallation = null;
        }
        if (!found) return appReach(role, this.prefix, this.org, null, known !== undefined, access);
        const id = num(found, "id");
        const selection = str(found, "repository_selection") ?? "unknown";
        const html = str(found, "html_url");
        const settingsUrl = html?.startsWith(`${this.client.host.web}/`) ? html : `${this.client.host.web}/organizations/${seg(this.org)}/settings/installations/${id ?? ""}`;
        let repositories: string[] | undefined;
        if (selection === "selected" && id !== undefined) {
          try {
            const list = await this.client.listIn(`/user/installations/${id}/repositories`, "repositories", {}, [401, 403, 404, 422]);
            repositories = list?.map((r) => str(r, "name")).filter((n): n is string => n !== undefined);
          } catch (e) {
            if (!(e instanceof CheckFailed)) throw e;
            repositories = undefined;
          }
        }
        let marks: DeliveryMarks = [];
        if (role === "automation") {
          const appRepositories = repositories?.filter((r) => appRepositorySlug(this.prefix, r) !== undefined);
          this.result.automationAppInstallation = { selection, settingsUrl, ...(appRepositories ? { appRepositories } : {}) };
          if (repositories?.length) marks = await this.notMarkedForDelivery(repositories);
        }
        return appReach(role, this.prefix, this.org, { selection, ...(repositories ? { repositories } : {}), settingsUrl }, true, access, marks);
      });
    }
  }

  /**
   * Which of `names` aren't marked saf-delivery={prefix}, from one bulk read of every repository's custom property
   * values (GET /orgs/{org}/properties/values, paginated; organisation members may read them). When GitHub refuses it,
   * or it runs past the client's page cap, why: the app-reach row then says it couldn't check the marks, never ok. Its
   * repository_query takes the search syntax, whose length limit leaves no room for an installation's hundreds of
   * repositories, so the read is of the whole organisation.
   */
  private async notMarkedForDelivery(names: readonly string[]): Promise<DeliveryMarks> {
    let values: unknown[];
    try {
      values = await this.client.list(`${this.orgPath}/properties/values`);
    } catch (e) {
      if (e instanceof CheckFailed) return { unread: e.problems.join(" ") };
      throw e;
    }
    const marked = new Set<string>();
    for (const v of values) {
      const props = isObject(v) ? own(v, "properties") : undefined;
      const name = str(v, "repository_name");
      if (name && Array.isArray(props) && props.some((x) => str(x, "property_name") === githubDeliveryProperty() && str(x, "value") === this.prefix)) marked.add(name.toLowerCase());
    }
    return names.filter((n) => !marked.has(n.toLowerCase()));
  }

  /** The members' base permission as GET /orgs/{org} answered, undefined when it holds none (a token without the right, or null). */
  private get baseLevel(): string | undefined {
    return str(this.orgBody, "default_repository_permission");
  }

  /**
   * Why `admin` stops the instance: every member has the admin role on every repository of the organisation, so any
   * member may delete or replace the rulesets of {prefix}-core and platform-config, and change platform-config's
   * environments (GitHub: configuring an environment needs admin): remove the reviewers of platform-{env}, widen its
   * deployment branches, run core's workflow there from their own branch and so get the provisioning identity's Azure
   * token. A takeover by any member, so it is a blocked row, like a saf-instance defined for repository actors. Blocked
   * changes no organisation setting: an owner does that. Verify in sandbox: GH-33.
   */
  private adminBlocked(): CheckFailed {
    const core = githubCoreRepository(this.prefix);
    const config = githubPlatformConfigRepository(this.prefix);
    return new CheckFailed([
      `admin: every member of ${this.org} has the admin role on every repository of the organisation, ${core} and ${config} among them. A member may then delete or replace their rulesets and change ${config}'s environments (GitHub: configuring an environment needs admin): remove the reviewers of platform-{env}, widen its deployment branches, run core's workflow there from their own branch and so get the provisioning identity's Azure token. That is a takeover by any member, so the phases organization and environments stop until an owner lowers the base permission to read (or none) on GitHub (the organisation's Settings, Member privileges, Base permissions) and gives the platform team and the app teams their access through teams; the instance never changes it (GH-33)`,
    ]);
  }

  /**
   * The organisation's base permission (`default_repository_permission` of GET /orgs/{org}: read, write, admin or none,
   * GitHub's documentation): what every member gets on every repository of the organisation, the instance's too.
   * `read` and `none` are ok. `admin` is blocked (adminBlocked). From write up a member may push to `{prefix}-core`
   * and create a tag in it; the ruleset {prefix}-core-tag-creation refuses that, and platform-config's rulesets hold its
   * default branch, so `write` and a value this check doesn't know (treated as write or more) are warn rows. The
   * instance never changes an organisation-wide setting (ADR-0081 section 3): an owner does. Absent (a token without
   * the right, or null) is unknown, never ok. Verify in sandbox: GH-33.
   */
  private basePermission(): StepPlan {
    const level = this.baseLevel;
    const core = githubCoreRepository(this.prefix);
    const creation = githubCoreTagCreationRuleset(this.prefix);
    const lower = "an owner may lower it to read or none (the organisation's Settings, Member privileges, Base permissions) and give the platform team and the app teams their access through teams; the instance never changes it (GH-33)";
    if (level === "none") return { status: "ok", detail: "none: members get no access to the instance's repositories from it" };
    if (level === "read") return { status: "ok", detail: "read: members may read the instance's repositories, and nobody gets write from it" };
    if (level === "write") {
      return {
        status: "warn",
        detail: `write: every member of ${this.org} may push to every repository of the organisation, ${core} and ${githubPlatformConfigRepository(this.prefix)} among them. A new release tag in ${core} is still created only by an owner (the ruleset ${creation}, made by the phase core), and platform-config's default branch changes only through its pull request, its check and its review (its rulesets), so this is not blocked; ${lower}`,
      };
    }
    if (level === "admin") throw this.adminBlocked();
    if (level !== undefined) {
      return { status: "warn", detail: `${level}: not a value this check knows (read, none, write, admin): treat it as write or more for ${core}; ${lower}` };
    }
    return {
      status: "warn",
      detail: `unknown: GitHub's answer for ${this.org} holds no default_repository_permission (it is returned to an owner's token): look at it by hand, because with write or admin every member may write to the instance's repositories; ${lower}`,
    };
  }

  /** The organisation's OIDC subject claim keys, or null for GitHub's default (no template, or 404). */
  private async orgSubjectTemplate(): Promise<string[] | null> {
    if (this.orgSubject !== undefined) return this.orgSubject;
    const t = await this.client.find(`${this.orgPath}/actions/oidc/customization/sub`);
    const keys = isObject(t) && Array.isArray(own(t, "include_claim_keys")) ? (own(t, "include_claim_keys") as unknown[]).filter((k): k is string => typeof k === "string") : [];
    this.orgSubject = keys.length ? keys : null;
    return this.orgSubject;
  }

  // ------------------------------------------------------------------------------------------
  // teams
  // ------------------------------------------------------------------------------------------

  private teamMark(): string {
    return `[saf-instance=${this.prefix}]`;
  }

  /** The platform team, or null; a team of that name without the instance's mark is an error. */
  private async platformTeam(): Promise<{ id: number; slug: string } | null> {
    const t = await this.client.find(`${this.orgPath}/teams/${seg(this.teamSlug)}`);
    if (!isObject(t)) return null;
    const id = num(t, "id");
    const slug = str(t, "slug");
    if (id === undefined || !slug) throw new CheckFailed([`team ${this.teamSlug}: unexpected answer.`]);
    if (!(str(t, "description") ?? "").includes(this.teamMark())) {
      throw new CheckFailed([
        `the team ${this.teamSlug} exists without the instance's mark ${this.teamMark()} in its description: it isn't this instance's, and the instance never takes over a team. Rename it, or, if it is the instance's, add the mark to its description (GH-15).`,
      ]);
    }
    return { id, slug };
  }

  async teams(): Promise<void> {
    const product = this.inst.productName ?? "SAF";
    let team: { id: number; slug: string } | null = null;
    await this.step("team", `${this.org}/${this.teamSlug}`, async () => {
      team = await this.platformTeam();
      if (team) return { status: "ok", detail: String(team.id) };
      return {
        status: "create",
        detail: "closed; GitHub makes you its maintainer",
        change: async () => {
          const created = await this.client.write("POST", `${this.orgPath}/teams`, {
            name: this.teamSlug,
            description: `${product} platform team of the instance ${this.prefix}: reviews platform-config and approves the platform's environments ${this.teamMark()}`,
            privacy: "closed",
          });
          const id = num(created, "id");
          const slug = str(created, "slug");
          if (id === undefined || !slug) throw new CheckFailed(["creating the team returned no id."]);
          team = { id, slug };
        },
      };
    });
    this.result.team = team;
    const people = this.inst.scm.github?.people ?? instanceDefault<string>("$defs/scm/properties/github/properties/people");
    await this.step("members", `${this.org}/${this.teamSlug}: ${people}`, async () => {
      const approvers = this.inst.approvals?.platformTeam;
      const group = approvers ? `${approvers.displayName ?? ""} ${approvers.objectId}`.trim() : "approvals.platformTeam";
      if (people !== "manual") {
        return {
          status: "warn",
          detail: `link the team to the Entra group ${group} in its settings on GitHub (${people === "emu" ? "its identity provider group" : "team synchronization"}); not automated yet (ADR-0081 section 7, GH-10)`,
        };
      }
      const t: { id: number; slug: string } | null = team;
      if (!t) return { status: "warn", detail: "the team doesn't exist yet: you will be its only member; add the platform team's people on GitHub" };
      const members = await this.client.list(`${this.orgPath}/teams/${seg(t.slug)}/members`);
      const where = `${this.client.host.web}/orgs/${seg(this.org)}/teams/${seg(t.slug)}/members`;
      // approvals.allowSelfApproval: one member is enough, because the bypass is the team itself (ADR-0081, amended 2026-12-05).
      const self = this.selfApproval;
      const count = `${members.length} member${members.length === 1 ? "" : "s"}`;
      if (members.length < (self ? 1 : 2)) return { status: "warn", detail: `${count}: ${self ? "the team's members may merge without a review (approvals.allowSelfApproval), so add yourself or the platform team's people" : "a change needs a reviewer other than its author, so add the platform team's people"} (${where})` };
      return { status: "ok", detail: `${count}, kept on GitHub${self && members.length === 1 ? "; one is enough with approvals.allowSelfApproval, because the team's members may merge pull requests without a review" : ""} (${where})` };
    });
  }

  /** The platform team, or a CheckFailed telling to run the phase teams first. */
  private async needTeam(): Promise<{ id: number; slug: string }> {
    const t = await this.platformTeam();
    if (!t) throw new CheckFailed([`the team ${this.teamSlug} doesn't exist: run the phase teams first.`]);
    return t;
  }

  // ------------------------------------------------------------------------------------------
  // repositories
  // ------------------------------------------------------------------------------------------

  /** A repository of the instance by name, or null; one without the instance's mark is an error (GH-15). */
  private async repository(name: string): Promise<GithubRepoRef | null> {
    const r = await this.client.find(this.repoPath(name));
    if (!isObject(r)) return null;
    const id = num(r, "id");
    if (id === undefined) throw new CheckFailed([`repository ${name}: unexpected answer.`]);
    const values = await this.client.get(`${this.repoPath(name)}/properties/values`);
    const mark = Array.isArray(values) ? values.find((v) => str(v, "property_name") === githubInstanceProperty()) : undefined;
    const value = isObject(mark) ? own(mark, "value") : undefined;
    if (value !== this.prefix) {
      throw new CheckFailed([
        `the repository ${this.org}/${name} exists with ${typeof value === "string" ? `${githubInstanceProperty()}=${value}` : `no ${githubInstanceProperty()}`}, not ${githubInstanceProperty()}=${this.prefix}: it isn't this instance's, and the instance never takes over a repository. Rename or delete it, or choose another naming.prefix (ADR-0081 section 3, GH-15).`,
      ]);
    }
    if (own(r, "archived") === true) throw new CheckFailed([`the repository ${this.org}/${name} is archived: unarchive it first.`]);
    return { id, name: str(r, "name") ?? name, defaultBranch: str(r, "default_branch") ?? "main", visibility: str(r, "visibility") ?? "unknown" };
  }

  /** The repository row: created private and marked at once, or an existing marked one read. */
  private async ensureRepository(name: string, role: string): Promise<void> {
    await this.step("repository", `${this.org}/${name}`, async () => {
      const found = await this.repository(name);
      if (found) {
        if (found.visibility !== "private") return { status: "warn", detail: `visibility ${found.visibility}: the instance's platform repositories are private (its settings, General)` };
        return { status: "ok", detail: `${found.id}, marked ${githubInstanceProperty()}=${this.prefix}` };
      }
      return {
        status: "create",
        detail: `private, marked ${githubInstanceProperty()}=${this.prefix} at once: ${role}`,
        change: async () => {
          await this.client.write("POST", `${this.orgPath}/repos`, {
            name,
            description: role,
            visibility: "private",
            has_issues: false,
            has_projects: false,
            has_wiki: false,
            auto_init: false,
          });
          try {
            await this.client.write("PATCH", `${this.orgPath}/properties/values`, {
              repository_names: [name],
              properties: [{ property_name: githubInstanceProperty(), value: this.prefix }],
            });
          } catch (e) {
            if (!(e instanceof CheckFailed)) throw e;
            throw new CheckFailed([
              `created ${name}, but marking it failed (${e.problems.join(" ")}): an owner sets ${githubInstanceProperty()}=${this.prefix} on it (its settings, Custom properties) before the next run, which otherwise stops on it.`,
            ]);
          }
        },
      };
    });
  }

  /**
   * Allows auto-merge on platform-config (a repository setting, never the organisation's): the portal App turns it on
   * for each request's pull request, so the platform team's approving review is the only step (ADR-0083 section 5).
   * TODO(verify) GH-27: PATCH /repos/{owner}/{repo} with allow_auto_merge, and that the App's graphql call needs no more.
   */
  private async autoMerge(repoName: string): Promise<void> {
    await this.step("auto-merge", `${repoName}: allow auto-merge`, async () => {
      const repo = await this.repository(repoName);
      const why = "the portal App turns on auto-merge on a request's pull request, so the review is the only step (ADR-0083 section 5, GH-27)";
      const change = async (): Promise<void> => {
        await this.client.write("PATCH", this.repoPath(repoName), { allow_auto_merge: true });
      };
      if (!repo) return { status: "create", detail: `after the repository: ${why}`, change };
      const now = await this.client.get(this.repoPath(repoName));
      if (isObject(now) && own(now, "allow_auto_merge") === true) return { status: "ok", detail: why };
      return { status: "update", detail: `off -> on: ${why}`, change };
    });
  }

  /** The platform team's role on a repository: read (pull) or write (push). */
  private async teamAccess(repoName: string, role: "read" | "write", why: string): Promise<void> {
    await this.step("team-access", `${this.teamSlug} on ${repoName}: ${role}`, async () => {
      const team = await this.needTeam();
      const repo = await this.repository(repoName);
      const permission = role === "read" ? "pull" : "push";
      const change = async (): Promise<void> => {
        await this.client.write("PUT", `${this.orgPath}/teams/${seg(team.slug)}/repos/${seg(this.org)}/${seg(repoName)}`, { permission });
      };
      if (!repo) return { status: "create", detail: `after the repository: ${why}`, change };
      const repos = await this.client.list(`${this.orgPath}/teams/${seg(team.slug)}/repos`);
      const hit = repos.find((r) => num(r, "id") === repo.id);
      const now = isObject(hit) ? str(hit, "role_name") : undefined;
      if (now === role) return { status: "ok", detail: why };
      return { status: now ? "update" : "create", detail: `${now ? `${now} -> ` : ""}${role}: ${why}`, change };
    });
  }

  /** approvals.allowSelfApproval: the single-operator switch (ADR-0034). */
  private get selfApproval(): boolean {
    return selfApprovalOf(this.inst);
  }

  /** The setting and the environments of kind prod: one administrator as the recorded choice (ADR-0085). */
  private get oneAdmin(): ReturnType<typeof oneAdministratorOf> {
    return { ...oneAdministratorOf(this.inst), selfApproval: this.selfApproval };
  }

  /**
   * The platform team's ID as the review ruleset's bypass actor, only with approvals.allowSelfApproval. Without the
   * team (it doesn't exist yet, or isn't the instance's) there is no bypass, and `note` says why: never a failure that
   * would leave the branch less protected.
   */
  private async bypassTeam(): Promise<{ id?: number; note?: string }> {
    if (!this.selfApproval) return {};
    try {
      const t = await this.platformTeam();
      return t ? { id: t.id } : { note: `the team ${this.teamSlug} doesn't exist yet` };
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      return { note: e.problems.join(" ") };
    }
  }

  /** A repository ruleset of the instance: created, or updated when it lacks what the platform owns. */
  private async ensureRuleset(repoName: string, name: string, body: () => Promise<RulesetBody>, why: string, verify = "GH-32"): Promise<Item> {
    return this.step("ruleset", `${repoName}: ${name}`, async () => {
      const desired = await body();
      const base = `${this.repoPath(repoName)}/rulesets`;
      if (!(await this.repository(repoName))) return { status: "create", detail: `after the repository: ${why}`, change: async () => confirmStored(desired, await this.client.write("POST", base, desired)) };
      return this.rulesetPlan(base, { includes_parents: "false" }, (r) => str(r, "source_type") !== "Organization", desired, why, verify);
    });
  }

  /**
   * The plan of one ruleset below `base` (a repository's or the organisation's rulesets, listed with `query`; `keep`
   * keeps the list's entries that may be it): create when none of its name, update when it lacks what the platform
   * owns, a warn when only its bypass list is unknown, else ok. Every write is checked against GitHub's answer
   * (confirmStored).
   */
  private async rulesetPlan(base: string, query: Record<string, string>, keep: (r: unknown) => boolean, desired: RulesetBody, why: string, verify: string): Promise<StepPlan> {
    const list = await this.client.list(base, query);
    const id = num(
      list.find((r) => str(r, "name") === desired.name && keep(r)),
      "id",
    );
    if (id === undefined) return { status: "create", detail: why, change: async () => confirmStored(desired, await this.client.write("POST", base, desired)) };
    const actual = obj(await this.client.get(`${base}/${id}`));
    const { differs, bypassUnknown } = rulesetDrift(desired, actual);
    const unknown = `its bypass list wasn't returned (GitHub returns it only to a reader with write access to the ruleset), so whether anyone may bypass it is unknown; Verify in sandbox: ${verify}`;
    if (!differs.length && bypassUnknown) return { status: "warn", detail: `${unknown}: ${why}` };
    if (!differs.length) return { status: "ok", detail: why };
    return {
      status: "update",
      detail: `${differs.join(", ")} differ: ${why}${bypassUnknown ? `; ${unknown}` : ""}`,
      change: async () => confirmStored(desired, await this.client.write("PUT", `${base}/${id}`, desired)),
    };
  }

  // ------------------------------------------------------------------------------------------
  // core (ADR-0067 on GitHub)
  // ------------------------------------------------------------------------------------------

  async core(): Promise<void> {
    const name = githubCoreRepository(this.prefix);
    await this.ensureRepository(name, "The instance's copy of core: the release tags its workflows call (ADR-0067).");
    await this.step("actions-access", `${name}: organization`, async () => {
      const repo = await this.repository(name);
      const change = async (): Promise<void> => {
        await this.client.write("PUT", `${this.repoPath(name)}/actions/permissions/access`, { access_level: "organization" });
      };
      const why = "the organisation's repositories may call its reusable workflows (GH-3)";
      if (!repo) return { status: "create", detail: `after the repository: ${why}`, change };
      const level = str(await this.client.get(`${this.repoPath(name)}/actions/permissions/access`), "access_level");
      if (level === "organization") return { status: "ok", detail: why };
      return { status: "update", detail: `${String(level)} -> organization: ${why}`, change };
    });
    await this.teamAccess(name, "read", "the platform team reads the releases its instance runs");
    // Two rulesets on every tag (ADR-0081, amended 2026-12-05), both before the first tag: instance.sh core pushes the
    // tag only when this phase has no failed or blocked row, so a ruleset that can't be written, or that GitHub stores
    // differently, stops it. The immutability comes first: its ruleset has no bypass and the creation one's failure never
    // touches it; the creation one's failure leaves nothing created, and the other way round.
    await this.ensureRuleset(name, githubCoreTagsRuleset(this.prefix), async () => coreTagsRuleset(this.prefix), "every tag: no deletion, update or force push, and no bypass, an owner's included (Verify in sandbox: GH-33)", "GH-33");
    await this.ensureRuleset(
      name,
      githubCoreTagCreationRuleset(this.prefix),
      async () => coreTagCreationRuleset(this.prefix),
      "every tag: only an organisation owner creates one, whatever write access a member, a role, an App or a grant gives (Verify in sandbox: GH-33)",
      "GH-33",
    );
    const repo = await this.repository(name).catch((e: unknown) => {
      if (e instanceof CheckFailed) return null;
      throw e;
    });
    const version = this.inst.coreVersion;
    const tag = repo ? await this.client.find(`${this.repoPath(name)}/git/ref/tags/${seg(version)}`, {}, [409]) : undefined;
    const tags = isObject(tag) && str(tag, "ref") === `refs/tags/${version}` ? [version] : [];
    this.result.core = { repository: repo, cloneUrl: `${this.client.host.web}/${seg(this.org)}/${seg(name)}.git`, tags };
  }

  // ------------------------------------------------------------------------------------------
  // config
  // ------------------------------------------------------------------------------------------

  private async fileAt(repoName: string, path: string, ref: string): Promise<Buffer | null> {
    const f = await this.client.find(`${this.repoPath(repoName)}/contents/${path.split("/").map(seg).join("/")}`, { ref });
    if (f === undefined) return null;
    const content = str(f, "content");
    if (str(f, "encoding") !== "base64" || content === undefined) throw new CheckFailed([`${path}: no base64 content in the answer.`]);
    return Buffer.from(content.replace(/\s/g, ""), "base64");
  }

  async config(): Promise<void> {
    if (!this.instancePath) throw new CheckFailed(["internal: --phase config needs the instance file."]);
    const file = this.instancePath;
    const local = readFileSync(file);
    const name = githubPlatformConfigRepository(this.prefix);
    const branch = platformConfigDefaultBranch(this.inst);
    await this.ensureRepository(name, "The instance's platform-config: instance.yaml and every app's definition (ADR-0081).");
    await this.step("seed", `${name}: ${branch}`, async () => {
      const team = await this.needTeam();
      // What `platform generate` writes for a GitHub instance without apps (the validation workflow, the code owners,
      // the AI guide), so the first pull request's `generate --check` passes (US16.09).
      const generated = [...renderGenerated(this.inst, [])];
      const owners = Buffer.from(renderGithubCodeOwners(this.inst));
      const repo = await this.repository(name);
      const never = "this phase never pushes to a repository with commits";
      const seed = {
        status: "create" as const,
        detail: `two commits on ${branch}: instance.yaml (${basename(file)}), then the ${generated.length} files of platform generate (the validation workflow, CODEOWNERS: ${team.slug} owns every file, the AI guide)`,
        change: async (): Promise<void> => {
          const now = await this.repository(name);
          if (!now) throw new CheckFailed(["the repository doesn't exist (see the row above)."]);
          if (now.defaultBranch !== branch) throw new CheckFailed([`a new repository's first branch is ${now.defaultBranch} (the organisation's default branch name), but instance.yaml says ${branch}: set scm.github.platformConfigDefaultBranch to ${now.defaultBranch}, or the organisation's default branch name to ${branch}.`]);
          // A person may have pushed since the plan: never push over content.
          if ((await this.branches(name)) > 0) throw new CheckFailed(["the repository has commits now: not seeded (this phase never pushes over content)."]);
          await this.client.write("PUT", `${this.repoPath(name)}/contents/instance.yaml`, {
            message: `Start platform-config: instance.yaml (core ${this.inst.coreVersion})\n\nPushed by platform github bootstrap --phase config (ADR-0081). Every later change is a pull request.`,
            content: local.toString("base64"),
          });
          await this.commitFiles(name, branch, generated, `The files of platform generate (core ${this.inst.coreVersion})\n\nThe validation workflow, CODEOWNERS and the AI guide, pushed by platform github bootstrap --phase config (ADR-0081). Every later change is a pull request.`);
        },
      };
      if (!repo || (await this.branches(name)) === 0) return seed;
      if (repo.defaultBranch !== branch) throw new CheckFailed([`${name}'s default branch is ${repo.defaultBranch}, but instance.yaml says ${branch} (scm.github.platformConfigDefaultBranch): make them equal first.`]);
      const remote = await this.fileAt(name, "instance.yaml", branch);
      if (!remote) return { status: "warn", detail: `no instance.yaml on ${branch}: add it through a pull request (${never})` };
      if (!remote.equals(local)) return { status: "warn", detail: `instance.yaml on ${branch} differs from ${basename(file)}: change it through a pull request (${never})` };
      const ownersNow = await this.fileAt(name, ".github/CODEOWNERS", branch);
      if (!ownersNow || !ownersNow.equals(owners)) return { status: "warn", detail: `.github/CODEOWNERS on ${branch} isn't what platform generate writes ("* @${this.org}/${team.slug}"): change it through a pull request (${never})` };
      return { status: "ok", detail: `instance.yaml equals ${basename(file)}; the platform team owns every file` };
    });
    await this.teamAccess(name, "write", "the platform team reviews and merges; code owners need write");
    await this.autoMerge(name);
    await this.step("oidc", `${name}: OIDC subject`, async () => {
      const keys = await this.orgSubjectTemplate();
      if (!keys) return { status: "ok", detail: "GitHub's default (the organisation has no template)" };
      const repo = await this.repository(name);
      const change = async (): Promise<void> => {
        await this.client.write("PUT", `${this.repoPath(name)}/actions/oidc/customization/sub`, { use_default: true });
      };
      const why = "GitHub's default, which the instance's federated credentials match, not the organisation's template (GH-1)";
      if (!repo) return { status: "create", detail: `after the repository: ${why}`, change };
      const now = await this.client.find(`${this.repoPath(name)}/actions/oidc/customization/sub`);
      if (isObject(now) && own(now, "use_default") === true) return { status: "ok", detail: why };
      return { status: "update", detail: why, change };
    });
    // Two rulesets (ADR-0081, amended 2026-12-05), the review's first. An instance made with one ruleset (review and
    // pull request together) converges with `create` of the review ruleset, then `update` of the old one, which drops
    // its review count to 0 only once the review ruleset is in place and matches: until then the old one keeps the
    // review itself, so the default branch never has a moment without it, and a deleted review ruleset that can't be
    // recreated puts the review back into the old one (fail closed). Both rulesets apply and the stricter wins.
    const bypass = await this.bypassTeam();
    const review = await this.ensureRuleset(
      name,
      githubPlatformConfigReviewRuleset(this.prefix),
      async () => platformConfigReviewRuleset(this.prefix, bypass.id),
      `the default branch: the platform team's review (code owners, nobody approves their own last push); ${bypass.id !== undefined ? "the platform team may bypass it for pull requests (approvals.allowSelfApproval), and only it" : "no bypass"}`,
    );
    // In a plan, the review ruleset is taken as made (the plan says what apply does); in apply, as it turned out.
    const reviewPlaced = review.status === "ok" || (this.apply ? review.result === "done" : review.status === "create" || review.status === "update");
    await this.ensureRuleset(
      name,
      githubPlatformConfigRuleset(this.prefix),
      async () => platformConfigRuleset(this.prefix, await this.actionsAppId(), reviewPlaced),
      `the default branch: a pull request that passes the check ${VALIDATION_CHECK}, no deletion or force push, no bypass${reviewPlaced ? "" : `; asks for the review itself until ${githubPlatformConfigReviewRuleset(this.prefix)} is in place`}`,
    );
    if (this.selfApproval) {
      // ADR-0085: on an instance with production an ok row, the recorded choice; without production ADR-0034's warn row.
      const row = selfApprovalRow(
        this.oneAdmin,
        `members of the platform team may merge any pull request into ${name}'s default branch without a review: their own, another person's or the portal's, but only as a pull request (Verify in sandbox: GH-32)`,
        ": only for an instance one person runs alone",
      );
      this.items.push({
        status: bypass.id !== undefined ? row.status : "warn",
        kind: "approvals",
        name: "approvals.allowSelfApproval is true",
        detail: bypass.id !== undefined ? row.detail : `${bypass.note}: run the phase teams first; until then ${githubPlatformConfigReviewRuleset(this.prefix)} has no bypass and the review is required of everyone`,
      });
    }
    const repo = await this.repository(name).catch((e: unknown) => {
      if (e instanceof CheckFailed) return null;
      throw e;
    });
    this.result.config = { repository: repo };
  }

  /**
   * One commit of `files` on `branch`, on top of its head: a tree with the files' text on the head's tree, the commit,
   * then the branch moved to it, never forced (a branch that moved meanwhile refuses the update).
   */
  private async commitFiles(repoName: string, branch: string, files: [string, string][], message: string): Promise<void> {
    const base = this.repoPath(repoName);
    const ref = await this.client.get(`${base}/git/ref/heads/${branch.split("/").map(seg).join("/")}`);
    const head = str(own(obj(ref), "object"), "sha");
    if (!head) throw new CheckFailed([`${repoName} has no ${branch} to commit on.`]);
    const tree = str(own(obj(await this.client.get(`${base}/git/commits/${head}`)), "tree"), "sha");
    const newTree = str(
      await this.client.write("POST", `${base}/git/trees`, { base_tree: tree, tree: files.map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) }),
      "sha",
    );
    const commit = str(await this.client.write("POST", `${base}/git/commits`, { message, tree: newTree, parents: [head] }), "sha");
    if (!newTree || !commit) throw new CheckFailed(["GitHub answered no tree or commit for the generated files."]);
    await this.client.write("PATCH", `${base}/git/refs/heads/${branch.split("/").map(seg).join("/")}`, { sha: commit, force: false });
  }

  /** How many branches a repository has, up to one: 0 for an empty repository. */
  private async branches(name: string): Promise<number> {
    const b = await this.client.find(`${this.repoPath(name)}/branches`, { per_page: "1" }, [409]);
    return Array.isArray(b) ? b.length : 0;
  }

  private actionsId: number | undefined;
  /** GitHub Actions' App ID (the integration of the required check), from GitHub's public apps. */
  private async actionsAppId(): Promise<number> {
    if (this.actionsId !== undefined) return this.actionsId;
    const id = num(await this.client.get("/apps/github-actions"), "id");
    if (id === undefined) throw new CheckFailed(["GET /apps/github-actions returned no id."]);
    this.actionsId = id;
    return id;
  }

  // ------------------------------------------------------------------------------------------
  // environments
  // ------------------------------------------------------------------------------------------

  async environments(): Promise<void> {
    // With the base permission admin the phase writes nothing: it is the one that makes the provisioning identity's
    // credential usable (the variables), and any member could then change the environments' reviewers and branches.
    if (this.baseLevel === "admin") {
      await this.step("base-permission", `${this.org}: base permission`, async () => {
        throw this.adminBlocked();
      });
      return;
    }
    const repoName = githubPlatformConfigRepository(this.prefix);
    if (this.selfApproval) {
      // The platform team is the only reviewer of platform-config's reviewed environments (platformConfigEnvironments).
      const row = selfApprovalRow(
        this.oneAdmin,
        `a member of ${githubPlatformTeam(this.prefix)}, the only reviewers of ${repoName}'s environments, may approve a run they started themselves`,
        ": only for an instance one person runs alone",
      );
      this.items.push({ status: row.status, kind: "approvals", name: "approvals.allowSelfApproval is true", detail: row.detail });
    }
    // The environments and what each must be come from src/github/environments.ts, which `platform pipeline
    // environments-check` reads too: a run stops before a job names one that is missing or differs (ADR-0090 section 15).
    for (const n of platformConfigEnvironments(this.inst)) {
      const path = `${this.repoPath(repoName)}/environments/${seg(n.name)}`;
      // The environment as the platform makes it (environmentBody): one body for both rows that write it.
      const row = await this.step("environment", `${repoName}: ${n.name}`, async () => {
        const team = await this.needTeam();
        const desired = environmentBody(n, team.id);
        const change = async (): Promise<void> => {
          await this.client.write("PUT", path, desired);
        };
        const why = n.reviewers ? `${team.slug} reviews${n.preventSelfReview ? ", never one's own run" : ""}; ${n.why}` : n.why;
        const repo = await this.repository(repoName);
        if (!repo) throw new CheckFailed([`${repoName} doesn't exist: run the phase config first.`]);
        // ADR-0051 on GitHub: with approvals.entraChanges pullRequest the reviewed pull request approves Entra changes, so
        // platform-entra-{env} goes without reviewers, made so or switched from separate, only while platform-config's
        // review ruleset asks for the platform team's review. Otherwise nothing is written: a new one stays missing and
        // an old one keeps its reviewers, and either stops the provisioning run's environment check (ADR-0090 section 15).
        if (n.approvedByPullRequest && !(await this.reviewRequired(repoName))) {
          throw new CheckFailed([
            `${n.name} takes no review with approvals.entraChanges pullRequest, and ${githubPlatformConfigReviewRuleset(this.prefix)} doesn't require the platform team's review yet: run the phase config first, so the reviewed pull request can approve Entra changes, or set approvals.entraChanges: separate (ADR-0051).`,
          ]);
        }
        const env = await this.client.find(path);
        if (!isObject(env)) return { status: "create", detail: why, change };
        const diffs = environmentDiffs(n, env, { id: team.id });
        if (diffs.length) return { status: "update", detail: `${diffs.join(", ")} differ: ${why}`, change };
        return { status: "ok", detail: why };
      });
      // Nothing more for an Entra environment the phase may not write: its other rows would write into it.
      if (n.approvedByPullRequest && row.status === "blocked") continue;
      // Its own row, so that the review's row says only whether the review is in place (ADR-0085's run-approval) and
      // this one whether anybody may skip it (no-bypass). Anything but an answer of false is not off (adminBypassOff,
      // Verify in sandbox: GH-17): apply writes it and reads it back, and a write GitHub didn't take is blocked, with the
      // setting a person turns off by hand.
      await this.step("admin-bypass", `${repoName}: ${n.name}`, async () => {
        const env = await this.client.find(path);
        const why = `no administrator skips its ${n.reviewers ? "review or its " : ""}deployment branches (can_admins_bypass false; ADR-0085)`;
        if (!isObject(env)) return { status: "create", detail: `made with the environment: ${why}` };
        if (adminBypassOff(env)) return { status: "ok", detail: why };
        return {
          status: "update",
          detail: `${bypassState(own(env, "can_admins_bypass"))}: set it off and read it back: ${why}`,
          change: async () => {
            await this.client.write("PUT", path, environmentBody(n, (await this.needTeam()).id));
            const after = await this.client.find(path);
            if (!adminBypassOff(after)) {
              throw new Blocked([
                `${bypassState(own(obj(after), "can_admins_bypass"))} after this phase set it off (Verify in sandbox: GH-17). A person turns it off: in ${repoName}, Settings, Environments, ${n.name}, deselect "Allow administrators to bypass configured protection rules" and click "Save protection rules"; then run --phase environments again.`,
              ]);
            }
          },
        };
      });
      await this.step("branch-policy", `${repoName}: ${n.name}: ${n.branch}`, async () => {
        const { wanted, extra } = branchPolicies(await this.client.find(`${path}/deployment-branch-policies`, { per_page: "100" }), n.branch);
        const why = `deployments from ${n.branch} only`;
        if (wanted && !extra.length) return { status: "ok", detail: why };
        return {
          status: wanted ? "update" : "create",
          detail: extra.length ? `remove ${extra.map((p) => `${str(p, "type") ?? "untyped"} ${String(str(p, "name"))}`).join(", ")}: ${why}` : why,
          change: async () => {
            if (!wanted) await this.client.write("POST", `${path}/deployment-branch-policies`, { name: n.branch, type: "branch" });
            for (const p of extra) {
              const id = num(p, "id");
              if (id !== undefined) await this.client.write("DELETE", `${path}/deployment-branch-policies/${id}`);
            }
          },
        };
      });
      if (n.signer) await this.environmentVariables(repoName, n.name, n.signer);
    }
    await this.removedEnvironments(repoName);
  }

  /**
   * The GitHub environments of an environment instance.yaml no longer names (ADR-0092 section 6): every environment of
   * platform-config whose name has exactly one of the patterns platform-{env}, platform-{env}-plan, provisioning-{env} and
   * platform-entra-{env} of an environment of platform-config's history that neither instance.yaml nor its default
   * branch names. Deleted (apply) only once every identity that may name it was read (--prune) and no credential there
   * does; until then a waiting row says which bootstrap removes the credential. Never platform, platform-plan, github or
   * any other name (src/github/removed.ts environmentVerdict).
   */
  private async removedEnvironments(repoName: string): Promise<void> {
    if (!(await this.repository(repoName))) return;
    let list: unknown[] | undefined;
    try {
      list = await this.client.listIn(`${this.repoPath(repoName)}/environments`, "environments");
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      await this.step(REMOVED_ENVIRONMENT_KIND, `${repoName}: environments`, async () => {
        throw new CheckFailed([`the environments of ${repoName} could not be listed, so those of an environment instance.yaml no longer names aren't checked: ${e.problems.join(" ")}`]);
      });
      return;
    }
    const desired = new Set(platformConfigEnvironments(this.inst).map((n) => n.name));
    for (const e of list ?? []) {
      const name = str(e, "name");
      if (!name || desired.has(name)) continue;
      const verdict = environmentVerdict(this.inst, this.prune, name);
      if (verdict.action === "skip") continue;
      await this.step(REMOVED_ENVIRONMENT_KIND, `${repoName}: ${name}`, async () => {
        if (verdict.action === "keep") return { status: "warn", detail: verdict.detail };
        if (verdict.action === "unread") throw new CheckFailed([verdict.detail]);
        if (verdict.action === "wait") throw new WaitingFor([verdict.detail]);
        return {
          status: "extra",
          detail: `deleted with --apply: ${verdict.detail}`,
          change: async () => {
            await this.client.write("DELETE", `${this.repoPath(repoName)}/environments/${seg(name)}`);
          },
        };
      });
    }
  }

  /**
   * The variables of an environment a job signs in from (ADR-0081 section 6, ADR-0090 section 4): the client ID of its
   * signer (an environment's provisioning identity, or the automation App's signer in the portal host) and that
   * identity's tenant and subscription, from the bootstrap outputs of the signer's environment, which azure/login of
   * core's workflows reads. Not secrets: the identity signs in only through its federated credential.
   */
  private async environmentVariables(repoName: string, environment: string, signer: EnvironmentSigner): Promise<void> {
    const path = `${this.repoPath(repoName)}/environments/${seg(environment)}/variables`;
    await this.step("variables", `${repoName}: ${environment}: ${ENVIRONMENT_VARIABLES.join(", ")}`, async () => {
      const env = signer.environment;
      const outputs = this.identities[env];
      if (!outputs) throw new CheckFailed([`no bootstrap outputs of ${env} (--identities ${env}=<file>): run instance.sh bootstrap ${env} --apply first.`]);
      const identity =
        signer.identity === "provisioning" ? outputs.provisioningIdentity : signer.identity === "githubAutomation" ? outputs.githubAutomationIdentity : outputs.entraProvisioningIdentity;
      if (!identity) {
        const what = signer.identity === "githubAutomation" ? "githubAutomationIdentity (the automation App's signer)" : "entraProvisioningIdentity (the Entra provisioning identity)";
        throw new CheckFailed([`the bootstrap outputs of ${env} hold no ${what}: run instance.sh bootstrap ${env} --apply with this core version first.`]);
      }
      const want: Record<EnvironmentVariable, string> = {
        AZURE_CLIENT_ID: identity.clientId,
        AZURE_TENANT_ID: outputs.tenantId,
        AZURE_SUBSCRIPTION_ID: outputs.subscriptionId,
      };
      const exists = isObject(await this.client.find(`${this.repoPath(repoName)}/environments/${seg(environment)}`));
      const answers: Partial<Record<EnvironmentVariable, unknown>> = {};
      if (exists) for (const k of ENVIRONMENT_VARIABLES) answers[k] = await this.client.find(`${path}/${k}`);
      // The one comparison (src/github/environments.ts); a variable GitHub answers is changed in place, any other made.
      const todo = variableDiffs(want, answers);
      const why = `${identity.name} in subscription ${outputs.subscriptionId}`;
      if (!todo.length) return { status: "ok", detail: why };
      return {
        status: todo.some((k) => isObject(answers[k])) ? "update" : "create",
        detail: `${todo.join(", ")}: ${why}`,
        change: async () => {
          for (const k of todo) {
            if (isObject(answers[k])) await this.client.write("PATCH", `${path}/${k}`, { name: k, value: want[k] });
            else await this.client.write("POST", path, { name: k, value: want[k] });
          }
        },
      };
    });
  }

  /**
   * Whether platform-config's review ruleset is in place exactly as the platform makes it (the review, active, on the
   * default branch, and the bypass list it should have): a code owner's review of every change, for ADR-0051. Read
   * once per phase, for every Entra environment that asks.
   */
  private reviewRead: Promise<boolean> | undefined;
  private reviewRequired(repoName: string): Promise<boolean> {
    this.reviewRead ??= this.readReviewRequired(repoName);
    return this.reviewRead;
  }

  private async readReviewRequired(repoName: string): Promise<boolean> {
    const name = githubPlatformConfigReviewRuleset(this.prefix);
    const list = await this.client.list(`${this.repoPath(repoName)}/rulesets`, { includes_parents: "false" });
    const id = num(list.find((r) => str(r, "name") === name && str(r, "source_type") !== "Organization"), "id");
    if (id === undefined) return false;
    const actual = obj(await this.client.get(`${this.repoPath(repoName)}/rulesets/${id}`));
    const drift = rulesetDrift(platformConfigReviewRuleset(this.prefix, (await this.bypassTeam()).id), actual);
    return !drift.differs.length && !drift.bypassUnknown;
  }

  async run(phase: GithubBootstrapPhase): Promise<void> {
    await this.resolve();
    if (!this.items.some((i) => i.status === "blocked")) {
      if (phase === "organization") await this.organization();
      else if (phase === "teams") await this.teams();
      else if (phase === "core") await this.core();
      else if (phase === "config") await this.config();
      else await this.environments();
    }
    this.oneAdministrator(phase);
  }

  /**
   * After a phase, on an instance with approvals.allowSelfApproval and an environment of kind prod (ADR-0085): what
   * stands in for a second person that this phase read (core: the tag rulesets; config: platform-config's two
   * rulesets; environments: the platform environments' reviewers, their administrators' bypass and their deployment
   * branches), from its own rows, into `result.oneAdministrator`. Reads nothing more and changes nothing.
   */
  private oneAdministrator(phase: GithubBootstrapPhase): void {
    const read: Partial<Record<StandInId, StandInRead>> = {};
    const rows = (test: (i: Item) => boolean): Item[] => this.items.filter(test);
    const ruleset = (repo: string, ...names: string[]) => rows((i) => i.kind === "ruleset" && names.some((n) => i.name === `${repo}: ${n}`));
    if (phase === "core") read["core-tags"] = stateOfRows(ruleset(githubCoreRepository(this.prefix), githubCoreTagsRuleset(this.prefix), githubCoreTagCreationRuleset(this.prefix)), this.apply);
    if (phase === "config") {
      const repo = githubPlatformConfigRepository(this.prefix);
      read["pull-request"] = stateOfRows(ruleset(repo, githubPlatformConfigRuleset(this.prefix)), this.apply);
      // The choice's own row too: it warns while the team doesn't exist, so the ruleset has no bypass for it yet.
      read["team-merge"] = stateOfRows([...ruleset(repo, githubPlatformConfigReviewRuleset(this.prefix)), ...rows((i) => i.kind === "approvals")], this.apply);
    }
    if (phase === "environments") {
      const repo = githubPlatformConfigRepository(this.prefix);
      const reviewed = new Set(platformConfigEnvironments(this.inst).filter((n) => n.reviewers).map((n) => n.name));
      const envRows = rows((i) => i.kind === "environment" && [...reviewed].some((n) => i.name === `${repo}: ${n}`));
      const stopped = rows((i) => i.kind === "base-permission" && i.status === "blocked");
      read["run-approval"] = stateOfRows([...envRows, ...stopped], this.apply);
      // Every platform environment's administrators' bypass, the plan's too: the phase sets it off on all (US17.11).
      read["no-bypass"] = stateOfRows([...rows((i) => i.kind === "admin-bypass"), ...stopped], this.apply);
      // Every platform environment's deployment branches, the plan's too: its job signs in as well (ADR-0043).
      read["pipeline-guards"] = stateOfRows(rows((i) => i.kind === "branch-policy" || (i.kind === "base-permission" && i.status === "blocked")), this.apply);
    }
    const report = phaseReport("github", this.oneAdmin, phase, read);
    if (report) this.result.oneAdministrator = report;
  }
}
