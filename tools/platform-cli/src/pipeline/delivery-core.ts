import type { GithubHost } from "../github/apps.js";
import { CALLER_FILE, isCallerOf, parseCaller } from "../github/caller.js";
import { GithubClient, githubToken } from "../github/client.js";
import { ciProvider } from "../ci.js";
import { CheckFailed, CORE_VERSION_RE, KiB, isObject, own } from "./common.js";
import { DELIVERY_RUN_READERS } from "./delivery-run.js";
import { loadRepositoryView } from "./repository-view.js";
import { runnerGithubHost } from "./website-run.js";

/**
 * `platform pipeline delivery-core --config-dir <dir> --core-tag <vX.Y.Z>` (US16.14; ADR-0083 section 8, ADR-0091
 * section 3): the job `check` of core's delivery workflow accepts a run only when the release of core it runs is the
 * release the app runs, the one its caller file on the default branch names.
 *
 * Why: an app's caller runs on a push to every branch (ADR-0091 section 2), and a branch keeps the caller it was made
 * with. A branch made before the app's upgrade still calls the older release's saf-delivery.yml, and the delivery
 * identity's credential takes any release tag of core, so without this check that branch would deliver to the build
 * environments with an older core, past every later fix of delivery (hard rule 3). The version an app runs is its
 * default branch's caller, as ADR-0083 section 8 and ADR-0091 section 3 (core's check of a pull request) read it.
 *
 * - **The run's release** (`--core-tag`): the tag the job `core` took from its OIDC token's job_workflow_ref, never the
 *   app's text.
 * - **The app's release:** the caller file `.github/workflows/saf-delivery.yml` at the app's default branch (the view's
 *   repository.defaultBranch), read with the job's token (`contents: read`) through GitHub's contents API, and read as
 *   PC058 reads it (parseCaller): an app's caller of this app and prefix, which calls the workflow of {prefix}-core in
 *   the organisation of the run's repository (isCallerOf).
 * - **Fails closed:** no caller there, a caller that doesn't read as this app's, an answer GitHub refuses or one that
 *   isn't the file: the run stops before any job names an environment (the level jobs need `check`, W25).
 * - Every run, a dispatch's too: on the default branch the two agree unless the app was upgraded after the run started,
 *   and then the newer run delivers.
 *
 * One GET with the job's token (env GITHUB_TOKEN), on the runner's GitHub (GITHUB_SERVER_URL); never a write.
 */

export interface DeliveryCore {
  /** The run's repository, owner/name. */
  repository: string;
  /** The app's default branch, whose caller names the release the app runs. */
  defaultBranch: string;
  /** The release of core this run runs (the job core's tag). */
  runCore: string;
  /** The release the app runs: its default branch's caller's. */
  appCore: string;
}

/** A ref named in a message: only one without odd characters (anything else is "this branch"). */
const SHOWN_REF_RE = /^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/;
/** A caller file is a few hundred bytes; a bigger answer isn't one. */
const MAX_CALLER = 64 * KiB;
const seg = (s: string): string => encodeURIComponent(s);

/** The caller's text from GitHub's answer for a file (`GET /repos/{o}/{r}/contents/{path}`), or undefined. */
function callerText(answer: unknown): string | undefined {
  if (!isObject(answer) || own(answer, "type") !== "file" || own(answer, "encoding") !== "base64") return undefined;
  const content = own(answer, "content");
  if (typeof content !== "string" || content.length > (MAX_CALLER * 4) / 3 + 4 * KiB) return undefined;
  const text = Buffer.from(content, "base64").toString("utf8");
  return text.length > 0 && text.length <= MAX_CALLER ? text : undefined;
}

/** The command: refuses the run unless its core is the release the app's default branch's caller names. */
export async function deliveryCore(
  args: { configDir: string; coreTag: string },
  env: NodeJS.ProcessEnv,
  connect: (host: GithubHost, token: string) => GithubClient = (host, token) => new GithubClient(host, token, true),
): Promise<DeliveryCore> {
  if (ciProvider(env) !== "github") throw new CheckFailed(["delivery-core checks a run of core's delivery workflow on GitHub (GITHUB_ACTIONS=true)."]);
  if (!CORE_VERSION_RE.test(args.coreTag)) throw new CheckFailed(["--core-tag must be a release tag of core (vX.Y.Z or vX.Y.Z-rc.N): the job core's tag."]);
  const view = loadRepositoryView(args.configDir, env, "app", DELIVERY_RUN_READERS);
  const { app, instance: inst, repository } = view;
  const branch = app.repository.defaultBranch ?? "main";
  const [owner, name] = repository.split("/") as [string, string];
  const client = connect(runnerGithubHost(env), githubToken(env));
  const path = `/repos/${seg(owner)}/${seg(name)}/contents/${CALLER_FILE.split("/").map(seg).join("/")}`;
  const where = `${CALLER_FILE} on the app's default branch ${branch}`;
  const stop = `Nothing is deployed.`;
  const answer = await client.find(path, { ref: branch });
  if (answer === undefined) {
    throw new CheckFailed([`${where} is missing, so the release of core the app runs is unknown. Provisioning writes it (the unit github). ${stop}`]);
  }
  const text = callerText(answer);
  const caller = text === undefined ? undefined : parseCaller(text);
  if (!caller || !isCallerOf(caller, { organization: owner, prefix: inst.naming.prefix, slug: app.slug, website: false })) {
    throw new CheckFailed([`${where} is not the platform's caller of ${app.slug} (platform check reports it as PC058), so the release of core the app runs is unknown. ${stop}`]);
  }
  if (caller.coreVersion !== args.coreTag) {
    const ref = env.GITHUB_REF ?? "";
    const shown = SHOWN_REF_RE.test(ref) ? ref.slice("refs/heads/".length) : "this branch";
    throw new CheckFailed([
      `this run is core ${args.coreTag}, which the caller file on ${shown} names, but ${app.slug} runs core ${caller.coreVersion}, ` +
        `which ${where} names: the branch was made before the app's last upgrade, and only the release the app runs delivers. ` +
        `Merge the default branch ${branch} into ${shown} and push it again. ${stop}`,
    ]);
  }
  return { repository, defaultBranch: branch, runCore: args.coreTag, appCore: caller.coreVersion };
}

export function formatDeliveryCore(r: DeliveryCore): string {
  return `OK  core ${r.runCore} is the release ${r.repository} runs (its caller on the default branch ${r.defaultBranch})\n`;
}
