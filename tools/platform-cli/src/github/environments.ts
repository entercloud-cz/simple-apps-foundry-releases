import { hostsApps } from "../hosts-apps.js";
import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { provisioningHostEnvironment } from "../provisioning/generate.js";
import { entraChangesMode, instanceDefault, instanceEnvironmentsOrdered, orderedEnvironments, platformConfigDefaultBranch } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { WEBSITE_DRAFT_BRANCH, isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import {
  githubAppDraftEnvironment,
  githubAppEnvironment,
  githubAppPreviewEnvironment,
  githubAutomationEnvironment,
  githubEntraEnvironment,
  githubPlatformEnvironment,
  githubPlatformPlanEnvironment,
  githubProvisioningEnvironment,
} from "./names.js";

/**
 * The GitHub environments of platform-config, as the platform makes them, and how GitHub's answer for one compares with
 * them: one definition for the code that writes them (`platform github bootstrap --phase environments`, ADR-0081
 * sections 4 and 6) and for the check that stops a run before a job names one that is missing or differs (`platform
 * pipeline environments-check`, ADR-0090 section 15). GitHub creates an environment a job names when it doesn't exist,
 * with no reviewers and no branch policy, and the federated credentials match the environment's name only.
 *
 * Per environment of the instance (the portal host first):
 *
 *   platform-{env}-plan  the platform workflow's plan (ADR-0043): no reviewer, it only previews; signs in as {env}'s
 *                        provisioning identity
 *   platform-{env}       the platform workflow's deploy: the platform team reviews; the same identity
 *   provisioning-{env}   the provisioning workflow's jobs of {env} (ADR-0090 section 4): the plan's read, the landing zones,
 *                        the releases and the record, in the host's also the decision and the Entra plan; no
 *                        reviewer; the same identity
 *   platform-entra-{env} in an environment that hosts apps, always (ADR-0090 section 4): the Entra job of {env}; signs
 *                        in as the Entra provisioning identity of the portal host, whose credential github-entra-{env}
 *                        names this environment alone. The platform team reviews Entra changes there with
 *                        approvals.entraChanges separate (ADR-0051, ADR-0084 section 7); with pullRequest nobody does,
 *                        as the reviewed pull request was the approval, and the environment stays: a switch removes its
 *                        reviewers, never the environment (GitHub would make a missing one again, unprotected, the
 *                        moment a job names it)
 *
 * and once for the instance:
 *
 *   github               the provisioning workflow's jobs that call GitHub as the automation App (ADR-0090 section 4):
 *                        no reviewer; signs in as id-{prefix}-github-automation, the App key's one signer, in the
 *                        portal host's subscription
 *
 * Every one takes deployments from platform-config's default branch only and never lets an administrator bypass its
 * rules (can_admins_bypass false, US17.11, ADR-0085).
 *
 * The environments of an app's or website's own repository come from the same types (appRepositoryEnvironments): the
 * unit `github` writes them (`platform github app apply --phase repository`, ADR-0090 section 5).
 */

/** The variables of an environment a job signs in to Azure from: what azure/login reads (ADR-0081 section 6). */
export const ENVIRONMENT_VARIABLES = ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID"] as const;
export type EnvironmentVariable = (typeof ENVIRONMENT_VARIABLES)[number];

/**
 * Whose client ID an environment's variables hold: an environment's provisioning identity, the automation App's signer
 * or the Entra provisioning identity.
 */
export interface EnvironmentSigner {
  identity: "provisioning" | "githubAutomation" | "entraProvisioning";
  /** The environment whose bootstrap outputs name the identity (githubAutomation, entraProvisioning: the portal host's). */
  environment: string;
}

/** An environment's protection as the platform writes it, in platform-config or in an app's repository. */
export interface EnvironmentProtection {
  /** Its name in its repository. */
  name: string;
  /** What signs in there, for a person reading the plan. */
  why: string;
  /** The platform team is its one required reviewer; false: nobody reviews. */
  reviewers: boolean;
  /** prevent_self_review: with reviewers, unless approvals.allowSelfApproval (ADR-0034); false without reviewers. */
  preventSelfReview: boolean;
  /**
   * The one name pattern of the branches it takes deployments from (a branch policy of type branch, so never a tag): a
   * branch's name, or EVERY_BRANCH for an app's build environment (ADR-0091 section 2).
   */
  branch: string;
  /** Administrators may never bypass its rules (US17.11, ADR-0085). */
  canAdminsBypass: false;
}

export interface PlatformConfigEnvironment extends EnvironmentProtection {
  /** Whose IDs its variables hold (ENVIRONMENT_VARIABLES); absent: no variables written here. */
  signer?: EnvironmentSigner;
  /**
   * A platform-entra-{env} without reviewers (approvals.entraChanges pullRequest): the reviewed pull request is the
   * approval of its Entra changes, so the phase writes it so, or takes its reviewers away, only once platform-config's
   * review ruleset requires the platform team's review (ADR-0051), as Azure DevOps removes sc-platform-entra's
   * Approval check only once its policy exists. Absent elsewhere.
   */
  approvedByPullRequest?: true;
}

/** approvals.allowSelfApproval, or the schema's default: the single-operator switch (ADR-0034). */
export function selfApprovalOf(inst: Instance): boolean {
  return inst.approvals?.allowSelfApproval ?? instanceDefault<boolean>("properties/approvals/properties/allowSelfApproval");
}

/** The environments of platform-config, in the order the phase writes them (see the module's comment). */
export function platformConfigEnvironments(inst: Instance): PlatformConfigEnvironment[] {
  const branch = platformConfigDefaultBranch(inst);
  const self = selfApprovalOf(inst);
  const make = (name: string, why: string, reviewers: boolean, signer?: EnvironmentSigner): PlatformConfigEnvironment => ({
    name,
    why,
    reviewers,
    preventSelfReview: reviewers && !self,
    branch,
    canAdminsBypass: false,
    ...(signer ? { signer } : {}),
  });
  const out: PlatformConfigEnvironment[] = [];
  const host = provisioningHostEnvironment(inst);
  const separate = entraChangesMode(inst) === "separate";
  for (const e of instanceEnvironmentsOrdered(inst)) {
    const provisioning: EnvironmentSigner = { identity: "provisioning", environment: e.name };
    out.push(make(githubPlatformPlanEnvironment(e.name), `the plan of the platform workflow of ${e.name}: no review, it only previews (ADR-0043)`, false, provisioning));
    out.push(make(githubPlatformEnvironment(e.name), `the platform workflow of ${e.name} (ADR-0043)`, true, provisioning));
    out.push(make(githubProvisioningEnvironment(e.name), `the provisioning workflow's jobs in ${e.name}: no review (ADR-0090 section 4)`, false, provisioning));
    // The platform environment hosts no app, so it has no Entra registration (ADR-0084 section 7). Every other one has
    // its Entra environment whatever approvals.entraChanges says: the credential names it (ADR-0090 section 4).
    if (hostsApps(e)) {
      const why = separate
        ? `the provisioning workflow's Entra job in ${e.name}, Entra changes reviewed there (approvals.entraChanges separate, ADR-0051, ADR-0090 section 4)`
        : `the provisioning workflow's Entra job in ${e.name}: no review, the reviewed pull request approved its Entra changes (approvals.entraChanges pullRequest, ADR-0051, ADR-0090 section 4)`;
      const entra = make(githubEntraEnvironment(e.name), why, separate, { identity: "entraProvisioning", environment: host });
      out.push(separate ? entra : { ...entra, approvedByPullRequest: true });
    }
  }
  out.push(
    make(githubAutomationEnvironment(), "the provisioning workflow's jobs that call GitHub as the automation App: no review (ADR-0090 section 4)", false, {
      identity: "githubAutomation",
      environment: host,
    }),
  );
  return out;
}

/** Deployments from the branches the environment's own policies name (exactly its branch, branchPolicies). */
export const DEPLOYMENT_BRANCH_POLICY = { protected_branches: false, custom_branch_policies: true } as const;

/**
 * The branch policy of an environment that takes deployments from every branch, and from no tag (ADR-0091 section 2):
 * an app's build environment. GitHub matches a policy's name pattern with Ruby's File.fnmatch, and "Wildcard characters
 * will not match /" (docs.github.com, REST API "Create a deployment branch policy" and "Deployments and environments",
 * read 2026-12-21): a single star would take `main` but not `feature/x`. In File.fnmatch with FNM_PATHNAME a leading
 * double star and slash match any number of path components, none included, so EVERY_BRANCH (double star, slash,
 * star) matches every branch name; git refuses a component that starts with a dot, which a star wouldn't match. The
 * policy's type `branch` keeps tags out. Verify in sandbox: GH-47 (which names GitHub takes with it, and what it
 * stores).
 */
export const EVERY_BRANCH = "**/*";

/** A policy's branch pattern for a person reading the plan or a check's finding. */
export const branchesShown = (branch: string): string => (branch === EVERY_BRANCH ? `every branch (${EVERY_BRANCH})` : branch);

/**
 * The environment as the platform writes it (PUT /repos/{owner}/{repo}/environments/{name}). can_admins_bypass false on
 * every environment, the plan's too: no administrator skips its rules (US17.11, ADR-0085: with one administrator the
 * approval is their own, still given and recorded; the bypass would skip it and record none), and GitHub's
 * documentation doesn't say whether the bypass also lifts the deployment branch policy, while every job there signs in.
 */
export function environmentBody(e: EnvironmentProtection, teamId: number | undefined) {
  if (e.reviewers && teamId === undefined) throw new CheckFailed([`internal: ${e.name} has reviewers, but no team was given.`]);
  return {
    wait_timer: 0,
    prevent_self_review: e.preventSelfReview,
    reviewers: e.reviewers ? [{ type: "Team", id: teamId }] : [],
    deployment_branch_policy: { ...DEPLOYMENT_BRANCH_POLICY },
    can_admins_bypass: e.canAdminsBypass,
  };
}

/**
 * The platform team as the caller knows it: by its ID (an owner's token reads the team) or by its slug, unique in the
 * organisation (a job's GITHUB_TOKEN has no organisation permission, so it can't read teams; GitHub's answer for an
 * environment names each reviewing team with its `slug`).
 */
export type PlatformTeamRef = { id: number } | { slug: string };

const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};
const num = (o: unknown, k: string): number | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
};

function isTeam(reviewer: unknown, team: PlatformTeamRef): boolean {
  const who = isObject(reviewer) ? own(reviewer, "reviewer") : undefined;
  if (str(reviewer, "type") !== "Team") return false;
  return "id" in team ? num(who, "id") === team.id : str(who, "slug") === team.slug;
}

/**
 * What differs between GitHub's answer for an environment (GET /repos/{owner}/{repo}/environments/{name}) and the
 * environment as the platform writes it: its reviewers (exactly the platform team, or none), their self-review, its
 * deployment branch policy and its wait timer. A field the answer doesn't hold counts as a difference: protection rules
 * that aren't a list, a reviewing team the answer doesn't name. The administrators' bypass (adminBypassOff), the branch
 * policies (branchPolicies) and the variables (variableDiffs) are read on their own.
 */
export function environmentDiffs(e: EnvironmentProtection, answer: unknown, team: PlatformTeamRef): string[] {
  const listed = isObject(answer) ? own(answer, "protection_rules") : undefined;
  const rules = Array.isArray(listed) ? (listed as unknown[]) : [];
  const reviewRule = rules.find((r) => str(r, "type") === "required_reviewers");
  const reviewers = isObject(reviewRule) && Array.isArray(own(reviewRule, "reviewers")) ? (own(reviewRule, "reviewers") as unknown[]) : [];
  const diffs: string[] = [];
  if (!Array.isArray(listed)) diffs.push("protection rules");
  const onlyTeam = reviewers.length === 1 && isTeam(reviewers[0], team);
  if (e.reviewers ? !onlyTeam : reviewers.length > 0) diffs.push("reviewers");
  if (e.reviewers && (!isObject(reviewRule) || own(reviewRule, "prevent_self_review") !== e.preventSelfReview)) diffs.push("self-review");
  const policy = isObject(answer) ? own(answer, "deployment_branch_policy") : undefined;
  if (
    !isObject(policy) ||
    own(policy, "protected_branches") !== DEPLOYMENT_BRANCH_POLICY.protected_branches ||
    own(policy, "custom_branch_policies") !== DEPLOYMENT_BRANCH_POLICY.custom_branch_policies
  ) {
    diffs.push("deployment branches");
  }
  if (rules.some((r) => str(r, "type") === "wait_timer" && num(r, "wait_timer") !== 0)) diffs.push("wait timer");
  return diffs;
}

/**
 * Whether GitHub's answer says that no administrator bypasses the environment's rules. GitHub's REST description
 * documents can_admins_bypass in neither the environment's answer nor the write; go-github and the Terraform provider
 * send it in the write and read it from the answer (GitHub's default for a new environment: true). Anything but an
 * answer of false is not off. Verify in sandbox: GH-17 (an owner's token), GH-41 (a job's GITHUB_TOKEN).
 */
export const adminBypassOff = (answer: unknown): boolean => isObject(answer) && own(answer, "can_admins_bypass") === false;

/** What GitHub's answer says of an environment's administrators' bypass, when it isn't off (US17.11). */
export const bypassState = (v: unknown): string =>
  v === true
    ? "administrators may bypass its rules (can_admins_bypass true)"
    : "GitHub's answer doesn't say that administrators may not bypass its rules (no can_admins_bypass false in it)";

/**
 * An environment's deployment branch policies (GET .../environments/{name}/deployment-branch-policies) against the
 * platform's: exactly `branch`, as a branch. `wanted` is that policy if GitHub lists it, `extra` every other; an answer
 * without a list of policies lists none, and a policy without its type is no branch's (it could be a tag's: fail
 * closed). The environment is as the platform writes it when `wanted` is there and `extra` is empty.
 */
export function branchPolicies(answer: unknown, branch: string): { wanted: unknown; extra: unknown[] } {
  const listed = isObject(answer) ? own(answer, "branch_policies") : undefined;
  const list = Array.isArray(listed) ? (listed as unknown[]) : [];
  const wanted = list.find((p) => str(p, "name") === branch && str(p, "type") === "branch");
  return { wanted, extra: list.filter((p) => p !== wanted) };
}

/**
 * The variables of an environment with a signer that differ from what the platform writes: each of
 * ENVIRONMENT_VARIABLES whose GitHub answer (`answers`: GET .../environments/{name}/variables/{variable}) has no
 * `value` equal to `want`'s, the signer's IDs from its bootstrap outputs; a variable GitHub doesn't answer differs. Only
 * the bootstrap reads them: a run's check doesn't have the bootstrap outputs the IDs come from, and a wrong ID makes
 * the job's sign-in fail rather than skip a review, since an identity's federated credential names the environment.
 */
export function variableDiffs(want: Record<EnvironmentVariable, string>, answers: Partial<Record<EnvironmentVariable, unknown>>): EnvironmentVariable[] {
  return ENVIRONMENT_VARIABLES.filter((k) => str(answers[k], "value") !== want[k]);
}

/**
 * An environment of an app's or website's own repository, written by the unit `github` (`platform github app apply
 * --phase repository`, ADR-0090 section 5). Its variables (ENVIRONMENT_VARIABLES) hold the IDs of the app's delivery
 * identity in `environment`, which signs in there through its federated credential (the unit `federation`, section 11).
 */
export interface AppRepositoryEnvironment extends EnvironmentProtection {
  /** The instance environment whose delivery identity signs in there. */
  environment: string;
  /** live: {env}; draft: a website's {env}-draft (section 9); preview: an app's {env}-preview (section 11). */
  role: "live" | "draft" | "preview";
}

/**
 * The environments of an app's or website's repository, in the order the unit writes them, per environment of the app
 * in delivery order (orderedEnvironments):
 *
 *   {env}          an app's build environment (no promoteFrom): deployments from every branch (EVERY_BRANCH), as a push
 *                  of any branch delivers there when platform.yaml deploy.branches takes it (ADR-0091 section 2). An
 *                  app's promotion environment and a website's: deployments from the repository's default branch only.
 *                  The platform team reviews in an environment of kind prod (self-review as approvals.allowSelfApproval
 *                  says, ADR-0034); a website's has no reviewers (ADR-0080: a push is live within about a minute)
 *   {env}-draft    a website only: deployments from the branch draft, no reviewers (section 9)
 *   {env}-preview  an app's promotion environment of kind prod only: the what-if before the promotion's review, from
 *                  the default branch, no reviewers, so it never waits for the review it informs (section 11; the
 *                  Azure DevOps twin is the stage preview_<env>, app-delivery.yml)
 *
 * None lets an administrator bypass its rules (can_admins_bypass false, US17.11, ADR-0085).
 */
export function appRepositoryEnvironments(inst: Instance, app: AppData): AppRepositoryEnvironment[] {
  const self = selfApprovalOf(inst);
  const branch = app.repository.defaultBranch ?? "main";
  const website = isWebsite(app);
  const out: AppRepositoryEnvironment[] = [];
  for (const e of orderedEnvironments(app, inst)) {
    const reviewers = !website && e.kind === "prod";
    const make = (role: AppRepositoryEnvironment["role"], name: string, why: string, on: string, reviewed: boolean): AppRepositoryEnvironment => ({
      name,
      why,
      reviewers: reviewed,
      preventSelfReview: reviewed && !self,
      branch: on,
      canAdminsBypass: false,
      environment: e.name,
      role,
    });
    if (website) {
      out.push(make("live", githubAppEnvironment(e.name), `the website's live publish in ${e.name} (ADR-0080)`, branch, false));
      out.push(make("draft", githubAppDraftEnvironment(e.name), `the website's draft in ${e.name}, from the branch ${WEBSITE_DRAFT_BRANCH} (ADR-0090 section 9)`, WEBSITE_DRAFT_BRANCH, false));
      continue;
    }
    // ADR-0091 section 2: a build environment takes every branch, a promotion environment the default branch only.
    const build = !e.promoteFrom;
    out.push(
      make(
        "live",
        githubAppEnvironment(e.name),
        `the app's deploy in ${e.name}${build ? ", from every branch" : ""}${reviewers ? ", reviewed by the platform team" : ""} (ADR-0090 section 5, ADR-0091 section 2)`,
        build ? EVERY_BRANCH : branch,
        reviewers,
      ),
    );
    if (e.promoteFrom && e.kind === "prod") {
      out.push(make("preview", githubAppPreviewEnvironment(e.name), `the what-if before the promotion to ${e.name} is reviewed: no review (ADR-0090 section 11)`, branch, false));
    }
  }
  return out;
}
