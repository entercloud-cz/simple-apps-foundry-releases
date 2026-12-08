import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { platformConfigDefaultBranch } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { checkPullRequestOptions } from "../scm/pull-request.js";
import type { BuildValidation, PullRequestOptions, PullRequestResult } from "../scm/pull-request.js";
import type { GithubClient } from "./client.js";
import { githubPlatformConfigRepository } from "./names.js";

/**
 * `platform github pull-request` (`instance.sh upgrade` on GitHub, ADR-0081): the pull request of a branch a person
 * pushed into platform-config's default branch, opened with that person's own token; the GitHub twin of
 * src/ado/pull-request.ts with the same options and result (src/scm/pull-request.ts).
 *
 *   GET  /repos/{org}/{prefix}-platform-config                         its default branch is instance.yaml's
 *   GET  /repos/{org}/{repo}/git/ref/heads/{branch}                    the branch is at --commit (what the person pushed)
 *   GET  /repos/{org}/{repo}/pulls?state=open&head={org}:{branch}&base={default}   an open pull request of it, reused
 *   POST /repos/{org}/{repo}/pulls                                     else a new one (title and description only)
 *   GET  /repos/{org}/{repo}/commits/{sha}/check-runs                  the validation workflow's check (ADR-0081 section 8)
 *
 * GitHub runs platform-config's validation workflow on every pull request by itself, so nothing is re-queued: the
 * command waits up to --build-wait seconds for a check run on the commit (built) and says so when there is none
 * (none, a warn row). It never reviews, approves, merges or enables auto-merge. TODO(verify) GH-16: a person's token
 * with contents read and pull requests write on platform-config may do these calls under its ruleset.
 */

const SHA_RE = /^[0-9a-f]{40}$/;
/** How often the check runs are read while waiting for the validation. */
const POLL_MS = 5000;

const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};

/** The pull request's page: {web}/{org}/{repo}/pull/{n}. */
export function githubPullRequestUrl(web: string, org: string, repo: string, n: number): string {
  return `${web}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${n}`;
}

export async function openGithubPullRequest(client: GithubClient, inst: Instance, o: PullRequestOptions): Promise<PullRequestResult> {
  checkPullRequestOptions(o, "this command");
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const org = gh.organization;
  const repoName = githubPlatformConfigRepository(inst.naming.prefix);
  const target = platformConfigDefaultBranch(inst);
  if (o.source === target) throw new CheckFailed([`--source ${o.source} is the default branch of ${repoName}.`]);
  const repoPath = `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repoName)}`;
  const lines: string[] = [];

  const repo = await client.find(repoPath);
  if (!isObject(repo)) throw new CheckFailed([`repository ${org}/${repoName} not found (or not visible to the token).`]);
  const defaultBranch = str(repo, "default_branch");
  if (defaultBranch !== target) {
    throw new CheckFailed([`${repoName}'s default branch is ${String(defaultBranch)}, but instance.yaml says ${target} (scm.github.platformConfigDefaultBranch).`]);
  }
  const ref = await client.find(`${repoPath}/git/ref/heads/${o.source.split("/").map(encodeURIComponent).join("/")}`);
  const at = isObject(ref) && str(ref, "ref") === `refs/heads/${o.source}` ? str(own(ref, "object"), "sha") : undefined;
  if (at === undefined) throw new CheckFailed([`${repoName} has no branch ${o.source}: push it first.`]);
  if (at !== o.commit) throw new CheckFailed([`${repoName}'s branch ${o.source} is at ${at}, not at ${o.commit}: the pull request would not be what you pushed.`]);
  lines.push(`ok      branch              ${org}/${repoName}: ${o.source} at ${o.commit.slice(0, 12)}`);

  // An open pull request of the branch is reused (a second run after a failure); else a new one.
  const open = (await client.list(`${repoPath}/pulls`, { state: "open", head: `${org}:${o.source}`, base: target })).filter(
    (p) => isObject(p) && typeof own(p, "number") === "number" && str(own(p, "head"), "ref") === o.source && str(own(p, "base"), "ref") === target,
  );
  let n: number;
  let created = false;
  if (open.length > 0) {
    const pr = open[0] as Record<string, unknown>;
    n = own(pr, "number") as number;
    lines.push(`ok      pull request        ${n} exists already: ${String(own(pr, "title") ?? "").slice(0, 120)}`);
  } else {
    const pr = await client.write("POST", `${repoPath}/pulls`, { title: o.title, head: o.source, base: target, body: o.description });
    const newN = isObject(pr) ? own(pr, "number") : undefined;
    if (typeof newN !== "number" || !Number.isSafeInteger(newN) || newN < 1) throw new CheckFailed(["POST pulls: no number in the answer."]);
    n = newN;
    created = true;
    lines.push(`create  pull request        ${n}: ${o.title}`);
  }

  // The validation workflow's check runs on the pushed commit: wait for one, never re-queue.
  if (!SHA_RE.test(o.commit)) throw new CheckFailed(["--commit must be a full commit ID."]);
  const read = async (): Promise<{ name: string; status: string; conclusion: string }[]> => {
    const v = await client.get(`${repoPath}/commits/${o.commit}/check-runs`, { per_page: "100" });
    const runs = isObject(v) && Array.isArray(own(v, "check_runs")) ? (own(v, "check_runs") as unknown[]) : [];
    return runs.filter(isObject).map((r) => ({ name: (str(r, "name") ?? "check").slice(0, 80), status: str(r, "status") ?? "", conclusion: str(r, "conclusion") ?? "" }));
  };
  const deadline = now() + o.buildWait * 1000;
  let checks = await read();
  while (checks.length === 0) {
    const left = deadline - now();
    if (left <= 0) break;
    await sleep(Math.min(POLL_MS, left));
    checks = await read();
  }
  const buildValidation: BuildValidation = checks.length === 0 ? "none" : "built";
  if (checks.length === 0) lines.push(`warn    build validation    pull request ${n} has no check run after ${o.buildWait} s: does platform-config's validation workflow run on pull requests?`);
  for (const c of checks) lines.push(`ok      build validation    "${c.name}": ${c.conclusion || c.status}`);

  return {
    organization: `${client.host.web}/${org}`,
    project: org,
    repository: repoName,
    pullRequestId: n,
    url: githubPullRequestUrl(client.host.web, org, repoName, n),
    created,
    sourceRefName: `refs/heads/${o.source}`,
    targetRefName: `refs/heads/${target}`,
    buildValidation,
    lines,
  };
}
