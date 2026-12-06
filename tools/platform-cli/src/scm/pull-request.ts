import { CheckFailed } from "../pipeline/common.js";

/**
 * A person's pull request of a branch they pushed into platform-config's default branch (`instance.sh upgrade`,
 * docs/runbooks/upgrade-instance-core.md), the same on each SCM provider: `platform ado pull-request`
 * (src/ado/pull-request.ts) and `platform github pull-request` (src/github/pull-request.ts) take these options and
 * give this result. Neither ever votes, approves, merges or sets auto-complete: a person reviews and completes it.
 */

const SHA_RE = /^[0-9a-f]{40}$/;

export const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!refs\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** Azure DevOps refuses a longer description (4000 characters); titles are limited to 400. */
export const MAX_DESCRIPTION = 4000;
export const MAX_TITLE = 400;

export interface PullRequestOptions {
  /** The branch, without refs/heads/. */
  source: string;
  /** The commit the person pushed: the branch must be there. */
  commit: string;
  title: string;
  description: string;
  /** Seconds to wait for the Build validation's build before re-queuing it once. */
  buildWait: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What became of the Build validation: none (no Build policy evaluation), built (each has a build or a result), requeued, requeue-failed. */
export type BuildValidation = "none" | "built" | "requeued" | "requeue-failed";

export interface PullRequestResult {
  organization: string;
  project: string;
  repository: string;
  pullRequestId: number;
  url: string;
  created: boolean;
  sourceRefName: string;
  targetRefName: string;
  buildValidation: BuildValidation;
  /** Status lines, `ok` / `warn`, as the other `platform ado` commands print them. */
  lines: string[];
}

/** Throws on options a caller can't have meant. */
export function checkPullRequestOptions(o: PullRequestOptions, provider = "Azure DevOps"): void {
  if (!BRANCH_RE.test(o.source)) throw new CheckFailed([`--source ${o.source.slice(0, 60)} is not a branch name (without refs/heads/).`]);
  if (!SHA_RE.test(o.commit)) throw new CheckFailed(["--commit must be a full commit ID (40 lowercase hex digits)."]);
  if (!o.title.trim() || o.title.length > MAX_TITLE || /[\r\n]/.test(o.title)) throw new CheckFailed([`--title must be one line of 1 to ${MAX_TITLE} characters.`]);
  if (o.description.length > MAX_DESCRIPTION) throw new CheckFailed([`the description has ${o.description.length} characters; ${provider} takes at most ${MAX_DESCRIPTION}.`]);
  if (!Number.isInteger(o.buildWait) || o.buildWait < 0 || o.buildWait > 600) throw new CheckFailed(["--build-wait must be 0 to 600 seconds."]);
}

