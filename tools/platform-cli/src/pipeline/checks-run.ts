import { reservationOf } from "../capacity.js";
import { ciProvider } from "../ci.js";
import { isCallerOf, parseCaller } from "../github/caller.js";
import { githubCallerFile, githubChecksRuleset, githubCoreRepository } from "../github/names.js";
import { orderedEnvironments } from "../provisioning/model.js";
import { compareVersions, isCoreVersion } from "../provisioning/units.js";
import { isWebsite } from "../validate-app.js";
import { CheckFailed, KiB, readText } from "./common.js";
import type { DeliveryEnvironment } from "./delivery-run.js";
import type { DeliveryReader } from "./reads.js";
import { loadRepositoryView } from "./repository-view.js";

/**
 * `platform pipeline checks-base --config-dir <dir> --output <file>` and `platform pipeline checks-run --config-dir
 * <dir> --caller <file> --caller-status <code> --core-version <tag> --output <file>` (ADR-0083 section 4, ADR-0091
 * sections 3 and 4; US16.14 criteria 4, 7 and 9): which checks a run of core's check workflow
 * (.github/workflows/saf-checks.yml) makes. The organisation ruleset {prefix}-checks requires that workflow on a pull
 * request to the default branch of the repositories marked saf-delivery and not saf-website; it has no credential and
 * names no environment. Delivery's own jobs run the same checks after the merge and stay the gate. Decided once, in the
 * job check's step decide:
 *
 * 1. checks-base checks the run (a pull request to the app's default branch) and names that branch from the view, for
 *    the query of the read.
 * 2. The step reads the app's caller (.github/workflows/saf-delivery.yml) at the tip of that branch with the job's
 *    `contents: read` token, one call of GitHub's contents API, and hands the file and the answer's HTTP status to
 *    checks-run.
 * 3. checks-run decides.
 *
 * - **The repository:** the one app or website the view's configuration (`config-view`, `<dir>`) holds, whose
 *   repository is the run's (loadRepositoryView, either kind).
 * - **The run:** a pull request (GITHUB_EVENT_NAME pull_request) to the app's default branch (GITHUB_BASE_REF), the only
 *   branch the ruleset targets. GitHub runs a ruleset's workflow for a pull request and ignores the workflow's own
 *   filters then (`branches-ignore: ['**']`, which keeps it from running in core's repositories; Verify in sandbox:
 *   GH-26). Anything else is refused, merge_group included.
 * - **The check judges only an app on its own core** (ADR-0091 section 3). The release the app's delivery runs is the one
 *   its caller names at the tip of the pull request's base branch, the default branch, when the run reads it: what
 *   delivery runs after the merge (delivery-core reads the same file). Nobody but the automation App changes a caller,
 *   and a branch made before an upgrade carries the older caller, which the merge doesn't keep. Never the event's
 *   `pull_request.base.sha`: that is the base branch when the event was made, an upgrade that lands later makes no
 *   event of the pull request, and a re-run reuses its event, so a pull request opened while its app was held would
 *   read the older caller after the app's upgrade and pass unjudged. The caller is read as `platform check` PC058 reads
 *   it (parseCaller). It names this run's core (`--core-version`, the tag the job core took from the run's workflow
 *   ref): the run judges, and the app gets delivery's build and scan (prepare.sh, build-image.sh with the run's
 *   parameters, check-app.sh, scan.sh), so the signal is the gate's, from the same scripts. It names another release,
 *   older (held by a controlled upgrade, ADR-0049) or newer (the ruleset waits for `instance.sh github organization
 *   --apply` after an upgrade): the check passes without the build and the scan, with a notice that says which core the
 *   app's delivery runs. A caller that is missing or can't be read as the platform's fails the check: the app's
 *   delivery couldn't run either, and so does the caller of another repository (its slug, kind, prefix, organisation or
 *   core repository isn't this app's, isCallerOf). A pass stays with the pull request's head commit: one that passed
 *   while the app was held keeps it after the app's upgrade until the check runs again (a push, or a re-run), which then
 *   judges it; delivery checks the merge as always. Verify in sandbox: GH-47.
 * - **A website** has no check here (ADR-0091 section 4): its checks run in its publish (saf-website.yml's job check)
 *   before anything is published, and {prefix}-checks excludes its repository by the property saf-website. A website
 *   whose mark is gone is inside the ruleset: its run passes with a notice that says so; the caller isn't looked at.
 * - **The run's parameters** of an app it judges, as delivery-run gives them: its environments with their capacity
 *   reservation (build-image.sh's release-inputs), and the instance's environment names, which the build job gets
 *   without the view (`core-job.sh names`). Otherwise both are empty.
 *
 * Reads the runner's own variables GITHUB_EVENT_NAME, GITHUB_BASE_REF and GITHUB_REPOSITORY, which a workflow can't
 * override; GitHub only.
 */

/** What checks-run reads of the view: the repository's name (naming.prefix), the run's parameters. */
export const CHECKS_RUN_READERS: readonly DeliveryReader[] = ["app-environments", "run-parameters"];

export interface ChecksRun {
  /** The repository's kind, from the view. */
  kind: "app" | "website";
  slug: string;
  /** Whether this run judges the pull request with the build and the scan: an app whose caller names this run's core. */
  judge: boolean;
  /** The core the app's delivery runs: the release its caller names on the default branch; "" for a website. */
  appCore: string;
  /** This run's core: the release tag of its workflow ref. */
  checksCore: string;
  /** The notice on the check when it doesn't judge (one line of plain words); "" when it judges. */
  notice: string;
  /** An app's environments, in promotion order, with their capacity reservation (SAF_ENVIRONMENTS_JSON); [] unless judged. */
  environments: DeliveryEnvironment[];
  /** The instance's environment names, in its order (`core-job.sh names`); [] unless judged. */
  environmentNames: string[];
}

/** A branch named in a message: only one without odd characters (anything else is "another branch"). */
const SHOWN_BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
/** An HTTP status code as curl's `%{http_code}` writes it. */
const HTTP_STATUS_RE = /^[0-9]{3}$/;
/** The caller is a short file the platform writes; anything much larger isn't it. */
const CALLER_MAX = 64 * KiB;
/**
 * The characters of a notice, which the step decide prints as a workflow command (`::notice::`) after checking them:
 * no `%` (GitHub decodes %25, %0D and %0A there), no line break, no quote. Every notice is fixed text with a slug, a
 * release tag and names from naming in it.
 */
export const NOTICE_RE = /^[A-Za-z0-9 .,:;()/_-]{0,2000}$/;

/** The refusal of a run on any event but a pull request, the same in both commands. */
function eventProblem(env: NodeJS.ProcessEnv): string | undefined {
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event === "pull_request") return undefined;
  return `core's check workflow runs on a pull request, as the organisation ruleset requires it, not on the event ${/^[a-z_]{1,40}$/.test(event) ? event : "this run has"}.`;
}

function requireGithub(env: NodeJS.ProcessEnv, command: string): void {
  if (ciProvider(env) !== "github") throw new CheckFailed([`${command} decides a run of core's check workflow on GitHub (GITHUB_ACTIONS=true); Azure DevOps has no such workflow (ADR-0083 section 4).`]);
}

/**
 * The app's default branch, the one the ruleset targets, once the run is a pull request to it; refused otherwise. The
 * branch comes from the view (app.yaml repository.defaultBranch), never from the event's text: GITHUB_BASE_REF is only
 * compared with it.
 */
function defaultBranchOfRun(app: { repository: { defaultBranch?: string } }, env: NodeJS.ProcessEnv): string {
  const wrong = eventProblem(env);
  if (wrong) throw new CheckFailed([wrong]);
  const defaultBranch = app.repository.defaultBranch ?? "main";
  const base = env.GITHUB_BASE_REF ?? "";
  if (base !== defaultBranch) {
    throw new CheckFailed([
      `this pull request is to ${SHOWN_BRANCH_RE.test(base) ? base : "another branch"}: core's checks run on a pull request to the default branch ${defaultBranch}, the one the organisation ruleset targets.`,
    ]);
  }
  return defaultBranch;
}

/** A query value with every character outside RFC 3986's unreserved ones percent-encoded: only [A-Za-z0-9._~%-]. */
const queryValue = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface ChecksBase {
  /** The app's default branch, the pull request's base branch. */
  branch: string;
  /** The same, as the `ref` of the contents API's query: percent-encoded, only [A-Za-z0-9._~%-]. */
  ref: string;
}

/**
 * `checks-base`: the branch whose tip holds the caller the check reads, the pull request's base branch, which is the
 * app's default branch. Refused unless the run is a pull request to it.
 */
export function checksBase(args: { configDir: string }, env: NodeJS.ProcessEnv): ChecksBase {
  requireGithub(env, "checks-base");
  const { app } = loadRepositoryView(args.configDir, env, "either", CHECKS_RUN_READERS);
  const branch = defaultBranchOfRun(app, env);
  return { branch, ref: queryValue(branch) };
}

export function formatChecksBase(b: ChecksBase): string {
  return `OK  the caller is read at the tip of the default branch ${SHOWN_BRANCH_RE.test(b.branch) ? b.branch : "(not shown)"}\n`;
}

export interface ChecksRunArgs {
  configDir: string;
  /** The file the step read the caller into (curl's -o). */
  caller: string;
  /** The HTTP status of that read (curl's %{http_code}). */
  callerStatus: string;
  /** This run's core: the job core's output tag, from GITHUB_WORKFLOW_REF. */
  coreVersion: string;
}

/** The default branch as a message names it: only one without odd characters. */
const onBranch = (branch: string): string => `on the default branch${SHOWN_BRANCH_RE.test(branch) ? ` ${branch}` : ""}`;

/**
 * The release the app's caller names on the default branch; refused when it is missing, isn't the platform's, or is
 * another repository's (isCallerOf). Only the values parseCaller reads are compared, never the text against this
 * release's rendering: a caller an older core wrote differs from it whenever the caller's text changed since (PC058
 * reports that), and a held app is exactly such a caller.
 */
function callerCore(a: ChecksRunArgs, slug: string, prefix: string, organization: string, branch: string): string {
  const file = `${githubCallerFile()} ${onBranch(branch)}`;
  const status = a.callerStatus;
  if (status === "404") {
    throw new CheckFailed([`${file} is missing: the delivery of ${slug} couldn't run either. Provisioning writes it (the unit github); ask the platform team.`]);
  }
  if (status !== "200") {
    throw new CheckFailed([`GitHub answered ${HTTP_STATUS_RE.test(status) ? `HTTP ${status}` : "no status"} to the read of ${file}, with the job's token (contents: read).`]);
  }
  const values = parseCaller(readText(a.caller, CALLER_MAX, file));
  if (!values) {
    throw new CheckFailed([
      `${file} can't be read as the platform's caller (its first line, the push branches or the call of core's workflow at a release tag), as platform check PC058 reads it: the delivery of ${slug} couldn't run on it either. Provisioning writes it (the unit github); ask the platform team.`,
    ]);
  }
  if (!isCallerOf(values, { organization, prefix, slug, website: false })) {
    throw new CheckFailed([
      `${file} isn't the caller of ${slug}: it calls ${values.website ? "saf-website.yml, a website's workflow," : "saf-delivery.yml"} of ${values.organization}/${values.coreRepository} for ${values.prefix}-${values.slug}, and the app's is saf-delivery.yml of ${organization}/${githubCoreRepository(prefix)}. Provisioning writes it (the unit github); ask the platform team.`,
    ]);
  }
  return values.coreVersion;
}

/** The notice of an app on another core: which core its delivery runs, and when the ruleset's checks apply. */
function versionNotice(slug: string, appCore: string, checksCore: string, ruleset: string, branch: string): string {
  const head = `The delivery of ${slug} runs core ${appCore}, the release its caller ${githubCallerFile()} names ${onBranch(branch)}, and this check is core ${checksCore}: the check passes without the build and the scan.`;
  const when =
    compareVersions(appCore, checksCore) < 0
      ? ` The app stays on the older core until its upgrade (ADR-0049), and the checks of the ruleset ${ruleset} apply from then: after the upgrade, re-run this check or push to the pull request, or this pass stays.`
      : ` The ruleset ${ruleset} names the older core until an organisation owner moves it after the instance upgrade (instance.sh github organization --apply), and its checks apply from then.`;
  return `${head}${when} The delivery checks, builds and scans this change after the merge, on its own core.`;
}

/** The command: decides the run from GITHUB_EVENT_NAME and GITHUB_BASE_REF, and the caller on the default branch. */
export function checksRun(args: ChecksRunArgs, env: NodeJS.ProcessEnv): ChecksRun {
  requireGithub(env, "checks-run");
  const view = loadRepositoryView(args.configDir, env, "either", CHECKS_RUN_READERS);
  const { app, instance: inst } = view;
  const defaultBranch = defaultBranchOfRun(app, env);
  const checksCore = args.coreVersion;
  if (!isCoreVersion(checksCore)) throw new CheckFailed(["--core-version names no release of core (vX.Y.Z or vX.Y.Z-prerelease): the job core's output tag."]);
  const ruleset = githubChecksRuleset(inst.naming.prefix);
  const pass = (kind: ChecksRun["kind"], appCore: string, notice: string): ChecksRun => ({ kind, slug: app.slug, judge: false, appCore, checksCore, notice, environments: [], environmentNames: [] });
  if (isWebsite(app)) {
    return pass(
      "website",
      "",
      `${app.slug} is a website, and core checks no pull request of a website (ADR-0091 section 4): the check passes. Its checks, the platform check and the secret scan, run in its publish (saf-website.yml, job check) before anything is published.`,
    );
  }
  // The organisation is the owner of the run's repository, which the view checked is this app's.
  const appCore = callerCore(args, app.slug, inst.naming.prefix, view.repository.split("/")[0]!, defaultBranch);
  // The same release, exactly as the tag names it: the core the app's delivery calls is the one this run fetched.
  if (appCore !== checksCore) return pass("app", appCore, versionNotice(app.slug, appCore, checksCore, ruleset, defaultBranch));
  const envs = orderedEnvironments(app, inst);
  return {
    kind: "app",
    slug: app.slug,
    judge: true,
    appCore,
    checksCore,
    notice: "",
    environments: envs.map((e) => ({ name: e.name, kind: e.kind, promoteFrom: e.promoteFrom ?? "", capacity: reservationOf(app.environments[e.name], inst) })),
    environmentNames: inst.environments.map((e) => e.name),
  };
}

/**
 * What checks-run writes to --output. The step decide hands on judge, slug, environments and environmentNames, each one
 * line of a fixed shape, and prints the notice; kind and appCore are for the log and the tests.
 */
export function checksRunOutputs(r: ChecksRun): Record<string, string> {
  return {
    kind: r.kind,
    judge: String(r.judge),
    slug: r.slug,
    appCore: r.appCore,
    environments: JSON.stringify(r.environments),
    environmentNames: JSON.stringify(r.environmentNames),
    notice: r.notice,
  };
}

export function formatChecksRun(r: ChecksRun): string {
  if (r.judge) return `OK  ${r.slug} on core ${r.checksCore}: the platform check, the build and the scan of an app\n`;
  return `OK  ${r.slug}: no build and no scan. ${r.notice}\n`;
}
