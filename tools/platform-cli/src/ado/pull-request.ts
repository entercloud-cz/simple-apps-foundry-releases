import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { platformConfigDefaultBranch } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { API, POLICY_TYPE } from "./api-versions.js";
import { seg, valueList } from "./client.js";
import type { AdoClient } from "./client.js";

/**
 * `platform ado pull-request` (`instance.sh upgrade`, docs/runbooks/upgrade-instance-core.md): the pull request of a
 * branch a person pushed into platform-config's default branch, opened with that person's own token.
 *
 *   GET   {project}/_apis/git/repositories/{repo}                       platform-config: its ID, project ID, default branch
 *   GET   …/repositories/{id}/refs?filter=heads/{branch}               the branch is at --commit (what the person pushed)
 *   GET   …/repositories/{id}/pullrequests?searchCriteria…             an active pull request of that branch, reused
 *   POST  …/repositories/{id}/pullrequests                             else a new one (title and description only)
 *   GET   {project}/_apis/policy/evaluations?artifactId=vstfs:///CodeReview/CodeReviewId/{projectId}/{id}
 *   PATCH {project}/_apis/policy/evaluations/{evaluationId}            re-queued once: a Build evaluation still queued
 *                                                                      without a build after --build-wait seconds
 *
 * It never votes, approves, completes, sets auto-complete or abandons: a person reviews and completes the pull
 * request. The Build validation of platform-config (ADR-0040) is queued by hand (`manualQueueOnly`), so its
 * evaluation waits without a build until someone queues it; re-queuing it is the same as the Queue button on the pull
 * request's page, done for the person who pushed the branch. On the test instance (2026-11-28) the evaluation
 * stayed `queued` without a build until it was re-queued with that PATCH. Sources (Microsoft Learn, REST 7.1):
 * Repositories - Get, Refs - List, Pull Requests - Get Pull Requests / Create, Evaluations - List / Requeue Policy
 * Evaluation. TODO(verify) ONB-5: that a Build evaluation's `context.buildId` names its build once there is one (a
 * queued evaluation without it is re-queued), and the re-queue by the person who pushed the branch.
 */

export const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!refs\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** Azure DevOps refuses a longer description (4000 characters); titles are limited to 400. */
export const MAX_DESCRIPTION = 4000;
export const MAX_TITLE = 400;
/** How often the Build evaluations are read while waiting for a build. */
const POLL_MS = 5000;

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

interface BuildEvaluation {
  id: string;
  name: string;
  status: string;
  buildId: number | null;
}

/** Throws on options a caller can't have meant. */
export function checkPullRequestOptions(o: PullRequestOptions): void {
  if (!BRANCH_RE.test(o.source)) throw new CheckFailed([`--source ${o.source.slice(0, 60)} is not a branch name (without refs/heads/).`]);
  if (!SHA_RE.test(o.commit)) throw new CheckFailed(["--commit must be a full commit ID (40 lowercase hex digits)."]);
  if (!o.title.trim() || o.title.length > MAX_TITLE || /[\r\n]/.test(o.title)) throw new CheckFailed([`--title must be one line of 1 to ${MAX_TITLE} characters.`]);
  if (o.description.length > MAX_DESCRIPTION) throw new CheckFailed([`the description has ${o.description.length} characters; Azure DevOps takes at most ${MAX_DESCRIPTION}.`]);
  if (!Number.isInteger(o.buildWait) || o.buildWait < 0 || o.buildWait > 600) throw new CheckFailed(["--build-wait must be 0 to 600 seconds."]);
}

/** The pull request's page: {organization}/{project}/_git/{repository}/pullrequest/{id}. */
export function pullRequestUrl(orgUrl: string, project: string, repo: string, id: number): string {
  return `${orgUrl.replace(/\/+$/, "")}/${seg(project)}/_git/${seg(repo)}/pullrequest/${id}`;
}

export async function openPullRequest(client: AdoClient, inst: Instance, o: PullRequestOptions): Promise<PullRequestResult> {
  checkPullRequestOptions(o);
  const ado = inst.scm.azureDevOps;
  if (inst.scm.provider !== "azureDevOps" || !ado) throw new CheckFailed(["instance.yaml scm.provider must be azureDevOps."]);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const project = ado.platformProject;
  const repoName = ado.platformConfigRepo ?? "platform-config";
  const target = `refs/heads/${platformConfigDefaultBranch(inst)}`;
  const source = `refs/heads/${o.source}`;
  if (source === target) throw new CheckFailed([`--source ${o.source} is the default branch of ${repoName}.`]);
  const lines: string[] = [];

  // platform-config, and the branch where the person pushed it.
  const repo = await client.find(`${seg(project)}/_apis/git/repositories/${seg(repoName)}`, API.git);
  if (!isObject(repo) || typeof own(repo, "id") !== "string") throw new CheckFailed([`repository ${project}/${repoName} not found.`]);
  const repoId = own(repo, "id") as string;
  const projectRef = own(repo, "project");
  const projectId = isObject(projectRef) ? own(projectRef, "id") : undefined;
  if (typeof projectId !== "string" || !GUID_RE.test(projectId)) throw new CheckFailed([`repository ${project}/${repoName}: no project ID in the answer.`]);
  const defaultBranch = own(repo, "defaultBranch");
  if (defaultBranch !== target) {
    throw new CheckFailed([`${repoName}'s default branch is ${String(defaultBranch)}, but instance.yaml says ${target} (scm.azureDevOps.platformConfigDefaultBranch).`]);
  }
  const base = `${seg(project)}/_apis/git/repositories/${seg(repoId)}`;
  const refs = valueList(await client.get(`${base}/refs`, API.git, { filter: source.slice("refs/".length) }), "git/refs");
  const head = refs.find((r) => isObject(r) && own(r, "name") === source);
  const at = isObject(head) ? own(head, "objectId") : undefined;
  if (typeof at !== "string") throw new CheckFailed([`${repoName} has no branch ${o.source}: push it first.`]);
  if (at !== o.commit) throw new CheckFailed([`${repoName}'s branch ${o.source} is at ${at}, not at ${o.commit}: the pull request would not be what you pushed.`]);
  lines.push(`ok      branch              ${project}/${repoName}: ${o.source} at ${o.commit.slice(0, 12)}`);

  // An active pull request of the branch is reused (a second run after a failure); else a new one.
  const active = valueList(
    await client.get(`${base}/pullrequests`, API.git, { "searchCriteria.sourceRefName": source, "searchCriteria.targetRefName": target, "searchCriteria.status": "active" }),
    "pullrequests",
  ).filter((p) => isObject(p) && own(p, "sourceRefName") === source && own(p, "targetRefName") === target && typeof own(p, "pullRequestId") === "number");
  let id: number;
  let created = false;
  if (active.length > 0) {
    const pr = active[0] as Record<string, unknown>;
    id = own(pr, "pullRequestId") as number;
    lines.push(`ok      pull request        ${id} exists already: ${String(own(pr, "title") ?? "").slice(0, 120)}`);
  } else {
    const pr = await client.write("POST", `${base}/pullrequests`, API.git, { sourceRefName: source, targetRefName: target, title: o.title, description: o.description });
    const newId = isObject(pr) ? own(pr, "pullRequestId") : undefined;
    if (typeof newId !== "number") throw new CheckFailed(["POST pullrequests: no pullRequestId in the answer."]);
    id = newId;
    created = true;
    lines.push(`create  pull request        ${id}: ${o.title}`);
  }

  // The Build validation: wait for its build, then re-queue once what is still queued without one.
  const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${id}`;
  const read = async (): Promise<BuildEvaluation[]> =>
    buildEvaluations(valueList(await client.get(`${seg(project)}/_apis/policy/evaluations`, API.policyEvaluations, { artifactId }), "policy/evaluations"));
  const waiting = (e: BuildEvaluation): boolean => e.status === "queued" && e.buildId === null;
  const deadline = now() + o.buildWait * 1000;
  let evaluations = await read();
  while (evaluations.length === 0 || evaluations.some(waiting)) {
    const left = deadline - now();
    if (left <= 0) break;
    await sleep(Math.min(POLL_MS, left));
    evaluations = await read();
  }
  let buildValidation: BuildValidation = evaluations.length === 0 ? "none" : "built";
  if (evaluations.length === 0) lines.push(`warn    build validation    pull request ${id} has no Build validation policy evaluation after ${o.buildWait} s`);
  for (const e of evaluations) {
    if (!waiting(e)) {
      lines.push(`ok      build validation    "${e.name}": ${e.buildId !== null ? `build ${e.buildId}` : e.status}`);
      continue;
    }
    try {
      await client.write("PATCH", `${seg(project)}/_apis/policy/evaluations/${seg(e.id)}`, API.policyEvaluations, {});
      if (buildValidation !== "requeue-failed") buildValidation = "requeued";
      lines.push(`update  build validation    "${e.name}": no build after ${o.buildWait} s, re-queued once (evaluation ${e.id})`);
    } catch (err) {
      buildValidation = "requeue-failed";
      const why = err instanceof CheckFailed ? err.problems.join(" ") : (err as Error).message;
      lines.push(`warn    build validation    "${e.name}": no build after ${o.buildWait} s, and the re-queue failed (${why.slice(0, 200)}): queue it on the pull request's page`);
    }
  }
  return {
    organization: client.org.url,
    project,
    repository: repoName,
    pullRequestId: id,
    url: pullRequestUrl(client.org.url, project, repoName, id),
    created,
    sourceRefName: source,
    targetRefName: target,
    buildValidation,
    lines,
  };
}

/** The enabled Build policy evaluations (type 0609b952-…), with the build that runs for each, if any. */
function buildEvaluations(list: unknown[]): BuildEvaluation[] {
  const out: BuildEvaluation[] = [];
  for (const e of list) {
    if (!isObject(e)) continue;
    const cfg = own(e, "configuration");
    if (!isObject(cfg) || own(cfg, "isEnabled") === false) continue;
    const type = own(cfg, "type");
    if (!isObject(type) || String(own(type, "id")).toLowerCase() !== POLICY_TYPE.build) continue;
    const id = own(e, "evaluationId");
    if (typeof id !== "string" || !GUID_RE.test(id)) continue;
    const settings = own(cfg, "settings");
    const display = isObject(settings) ? own(settings, "displayName") : undefined;
    const context = own(e, "context");
    const buildId = isObject(context) ? own(context, "buildId") : undefined;
    out.push({
      id,
      name: typeof display === "string" && display ? display.slice(0, 80) : "Build",
      status: typeof own(e, "status") === "string" ? (own(e, "status") as string) : "",
      buildId: typeof buildId === "number" ? buildId : null,
    });
  }
  return out;
}
