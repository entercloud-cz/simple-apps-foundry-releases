import { CheckFailed } from "../pipeline/common.js";
import { scalar } from "../provisioning/generate.js";
import type { Instance } from "../provisioning/model.js";
import { WEBSITE_DRAFT_BRANCH, isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { githubCallerFile, githubCoreRepository, githubRepository, githubWorkflowsRuleset } from "./names.js";

/**
 * The caller file of an app or website repository on a GitHub instance (ADR-0081 section 5, ADR-0090 section 7):
 * `.github/workflows/saf-delivery.yml`, which calls core's reusable workflow at the instance's release, saf-delivery.yml
 * for an app and saf-website.yml for a website, and passes nothing but the trigger. The unit github seeds it with the
 * starter, and the organisation ruleset {prefix}-workflows keeps it: no push but the automation App's changes it.
 *
 * - Triggers: an app's caller runs on a push to any branch, never a tag (ADR-0091 section 2): delivery then decides, as
 *   on Azure DevOps, that platform.yaml `deploy.branches` picks the branches that deploy to the build environments and
 *   that only the default branch promotes (release-manifest.sh decide). A website's runs on a push to the default
 *   branch and to `draft` (ADR-0080, ADR-0090 section 9). Both run on `workflow_dispatch` for the portal's redeploy and
 *   rollback, with the inputs of Azure DevOps' delivery.yml (action, targetEnvironment, sourceRunId). The reusable
 *   workflow checks them as untrusted text (`platform pipeline website-run` or `delivery-run`), and accepts a dispatch
 *   only from the portal's App (ADR-0081 section 5, src/pipeline/dispatch.ts).
 *   Every branch is the filter `branches: ['**']` and nothing else: GitHub's workflow syntax says that `**` "Matches
 *   all branch and tag names", and that "If you define only tags/tags-ignore or only branches/branches-ignore, the
 *   workflow won't run for events affecting the undefined Git ref" (docs.github.com, "Workflow syntax for GitHub
 *   Actions", on.push.<branches|tags|branches-ignore|tags-ignore> and the filter pattern cheat sheet, read
 *   2026-12-21). So a tag's push starts no run; the reusable workflow's job core refuses any ref but a branch as well,
 *   and delivery-run a tag. Verify in sandbox: GH-47.
 * - Permissions: none at the top; the call grants exactly what core's workflow's jobs ask for together, no more
 *   (check-workflows.py W03, against the sketches pipelines/github/tests/fixtures/good/app-caller.yml and
 *   website-caller.yml, which test/github-caller.test.ts holds equal to this rendering). Each job asks for less: the
 *   build job nothing but `contents: read`, the sign-in jobs `id-token: write`, and only the job that pushes an app's
 *   image, saf-delivery.yml's deploy-1, `attestations: write` (its build provenance, ADR-0083 section 6, ADR-0090
 *   section 12). Verify in sandbox: GH-42.
 * - Only to a workflow its release has: the seed writes a caller only when core's release ships the workflow it calls
 *   (RELEASE_WORKFLOWS, seedWaitsFor), and the provisioning plan holds an app's unit github until then. The release
 *   that brings saf-delivery.yml (US16.14) seeds the apps' repositories too.
 */

/** core's reusable workflow an app's or a website's caller names (ADR-0090 section 11: the credentials match it). */
export const callerWorkflow = (app: Pick<AppData, "kind">): string => (isWebsite(app) ? "saf-website.yml" : "saf-delivery.yml");

/**
 * The workflows a caller calls that this core release ships in its .github/workflows. The seed's push starts the first
 * delivery (ADR-0090 section 7, as a website's seed on Azure DevOps waits for its delivery pipeline, ADR-0080 amended
 * 2026-11-30). A caller of a workflow its release lacks would fail on every push and stay that way: the unit never
 * seeds a repository again once the caller is there, and only an app's upgrade rewrites a caller (ADR-0083 section 8,
 * US16.17). So the provisioning plan holds the unit github of an app whose caller's workflow isn't here (githubWaits
 * of `platform provisioning units`), and the unit's seed waits (seedWaitsFor). A release older than the one with
 * saf-delivery.yml (US16.14) holds every app. test/github-caller.test.ts holds this list to core's .github/workflows,
 * so the change that adds a workflow adds its name here too. The portal's GitHub setup reads it through seedWaitsFor as
 * well (portal/api/src/github/setup.ts): the portal image and the provisioning workflow come from the same core
 * release. A run by hand (`platform github app apply`) takes only the CLI of the instance's coreVersion, so this list is
 * always that release's (instanceReleaseProblem in src/github/index.ts).
 */
export const RELEASE_WORKFLOWS: readonly string[] = ["saf-delivery.yml", "saf-website.yml"];

/**
 * Why the seed of `app` waits for a later core release: its caller's workflow isn't among `workflows` (this release's,
 * RELEASE_WORKFLOWS; a test passes another release's). Undefined when the seed may go. The provisioning plan holds
 * such an app's whole unit github (plan-units), so this is the guard of a run by hand.
 */
export function seedWaitsFor(app: Pick<AppData, "kind">, workflows: readonly string[] = RELEASE_WORKFLOWS): string | undefined {
  const workflow = callerWorkflow(app);
  if (workflows.includes(workflow)) return undefined;
  return `the seed waits for a core release with ${workflow}, the workflow its caller calls (US16.14): this release of core doesn't ship it, and a caller of a missing workflow would fail on every push, as the unit never seeds twice. The first run on a release with it seeds the starter and the caller and gives the team its write: nothing to do but the upgrade (ADR-0090 section 7).`;
}

/** The caller file's content, for the instance's core release. */
export function renderCaller(inst: Instance, app: AppData): string {
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["the caller file is a GitHub instance's: scm.provider must be github."]);
  const website = isWebsite(app);
  return renderCallerText({
    organization: gh.organization,
    prefix: inst.naming.prefix,
    slug: app.slug,
    website,
    ...(website ? { defaultBranch: app.repository.defaultBranch ?? "main" } : {}),
    coreVersion: inst.coreVersion,
  });
}

/** The push filter of an app's caller: every branch (ADR-0091 section 2). Never a tag: the caller names no `tags`. */
export const CALLER_EVERY_BRANCH = "**";

/**
 * What a caller file names, and all its text depends on: renderCallerText's input. parseCaller recovers it from a
 * repository's caller, so that `platform check` (PC058, src/checks/caller.ts) renders it again and compares: the
 * repository knows nothing of its instance, so a caller is the platform's when it is exactly what the platform writes
 * for the values it names. A stale caller (an older coreVersion) is still the platform's; the app's upgrade rewrites it
 * (ADR-0083 section 8).
 */
export interface CallerValues {
  /** scm.github.organization */
  organization: string;
  /** naming.prefix */
  prefix: string;
  /** The app's or website's slug. */
  slug: string;
  /** A website's caller (saf-website.yml, on its default branch and `draft`), else an app's (saf-delivery.yml, on every branch). */
  website: boolean;
  /**
   * A website's app.yaml repository.defaultBranch (default main), its live branch. An app's caller runs on every branch
   * and names none (ADR-0091 section 2), so an app's values have none.
   */
  defaultBranch?: string;
  /** The core release the caller calls (instance.yaml coreVersion when it was written). */
  coreVersion: string;
}

/**
 * The caller file's text for plain values: renderCaller's, and what PC058 compares a repository's caller with. A change
 * of this text makes a newer CLI's PC058 report the callers an older release wrote as changed, until the app's upgrade
 * rewrites them; delivery runs the CLI of the release its caller names, so it never sees that.
 */
export function renderCallerText(v: CallerValues): string {
  const { prefix, website } = v;
  const workflow = callerWorkflow({ kind: website ? "website" : "app" });
  if (website && !v.defaultBranch) throw new CheckFailed(["internal: a website's caller names its default branch."]);
  if (!website && v.defaultBranch !== undefined) throw new CheckFailed(["internal: an app's caller runs on every branch and names no default branch."]);
  const branches = website ? [v.defaultBranch as string, WEBSITE_DRAFT_BRANCH] : [CALLER_EVERY_BRANCH];
  const lines = [
    `# Platform-owned (ADR-0081 section 5): the ${website ? "publishing" : "delivery"} of ${githubRepository(prefix, v.slug)} is core's ${workflow} at the`,
    `# instance's release. Provisioning wrote this file and the organisation ruleset ${githubWorkflowsRuleset(prefix)} keeps it:`,
    "# a push that changes it is refused, and a changed copy would get no Azure token. Don't edit or rename it.",
    `name: ${website ? "website" : "delivery"}`,
    "",
    "on:",
    "  push:",
    "    branches:",
    ...branches.map((b) => `      - ${scalar(b)}`),
    "  workflow_dispatch:",
    "    inputs:",
    "      action:",
    "        description: deliver, or redeploy an earlier run (the portal's)",
    "        type: string",
    "        default: deliver",
    "      targetEnvironment:",
    "        description: the environment of a redeploy",
    "        type: string",
    "        default: none",
    "      sourceRunId:",
    "        description: the run a redeploy takes its build from",
    "        type: string",
    "        default: '0'",
    "",
    "permissions: {}",
    "",
    "jobs:",
    `  ${website ? "website" : "delivery"}:`,
    `    uses: ${v.organization}/${githubCoreRepository(prefix)}/.github/workflows/${workflow}@${v.coreVersion}`,
    "    permissions:",
    "      contents: read",
    "      actions: read",
    "      id-token: write",
    ...(website ? [] : ["      attestations: write"]),
  ];
  return lines.join("\n") + "\n";
}

/** The caller file's path in the repository. */
export const CALLER_FILE = githubCallerFile();

/** A release tag of core, as instance.schema.json's coreVersion: what a caller's `uses:` ends in (never a branch or a SHA). */
const CORE_VERSION_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
/** instance.schema.json's scm.github.organization. */
const ORGANIZATION_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** A GitHub repository's name. */
const REPOSITORY_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** What a caller file names: renderCallerText's values, and the repository whose workflow its `uses:` line calls. */
export interface ParsedCaller extends CallerValues {
  /** The repository the caller calls core's workflow from, `{organization}/{this}`; the platform writes {prefix}-core. */
  coreRepository: string;
}

/**
 * Whether a caller is the one of `app`'s repository, by the values parseCaller read: its slug, prefix and kind, and the
 * workflow of {prefix}-core in the app's organisation (`organization`, the owner of the run's repository). GitHub
 * compares organisation and repository names without case. Delivery (delivery-core) and core's check of a pull
 * request (checks-run) refuse any other: a caller that calls another repository's workflow, even one of the same name
 * in another organisation, isn't the app's delivery. PC058 compares the whole text besides.
 */
export function isCallerOf(v: ParsedCaller, app: { organization: string; prefix: string; slug: string; website: boolean }): boolean {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  return (
    v.slug === app.slug &&
    v.prefix === app.prefix &&
    v.website === app.website &&
    same(v.organization, app.organization) &&
    same(v.coreRepository, githubCoreRepository(app.prefix))
  );
}

/**
 * The values a caller's text names, or undefined when it can't be read as a caller. Each value is read in one place
 * only: prefix and slug from the first line's repository ({prefix}-{slug}; a prefix has no hyphen), the kind from the
 * workflow `uses:` calls, the organization, the core repository and the core release from the same line (a release
 * tag), a website's default branch from its first push branch (an app's caller names none: it runs on every branch).
 * Every other place a value appears, and the rest of the text, the push branches of an app included, is what PC058
 * checks by rendering the values again (renderCallerText) and comparing. CRLF line endings read as LF.
 *
 * What it can't tell: whose repository it is; the repository doesn't know its organization. isCallerOf compares the
 * values with the app's, and the organisation with the run's repository's owner.
 */
export function parseCaller(text: string): ParsedCaller | undefined {
  const t = text.replace(/\r\n/g, "\n");
  const header = /^# Platform-owned \(ADR-0081 section 5\): the (?:delivery|publishing) of ([a-z][a-z0-9]*)-([a-z0-9-]+) is core's /.exec(t);
  const uses = /^ {4}uses: ([^/\s]+)\/([^/\s]+)\/\.github\/workflows\/(saf-delivery|saf-website)\.yml@(\S+)$/m.exec(t);
  const branch = /^ {4}branches:\n {6}- (\S.*)$/m.exec(t);
  if (!header || !uses || !branch) return undefined;
  const [prefix, slug] = [header[1] as string, header[2] as string];
  const [organization, coreRepository, workflow, coreVersion] = [uses[1] as string, uses[2] as string, uses[3] as string, uses[4] as string];
  if (!ORGANIZATION_RE.test(organization) || !REPOSITORY_NAME_RE.test(coreRepository) || !CORE_VERSION_RE.test(coreVersion)) return undefined;
  if (workflow !== "saf-website") return { organization, prefix, slug, website: false, coreVersion, coreRepository };
  const raw = branch[1] as string;
  const quoted = /^'((?:[^']|'')*)'$/.exec(raw);
  const defaultBranch = quoted ? (quoted[1] as string).replace(/''/g, "'") : raw;
  return { organization, prefix, slug, website: true, defaultBranch, coreVersion, coreRepository };
}
