import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { CLI, FIXTURES, tmp } from "./helpers.js";
import { CONFIG_REPO, FakeAdo, PLATFORM_ID, TOKEN } from "./ado-fake.js";
import { BRANCH_RE } from "../src/ado/pull-request.js";

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// `platform ado pull-request` (instance.sh upgrade) against the fake organization: the branch must be at the commit
// the person pushed, an active pull request of it is reused, and a Build evaluation still queued without a build after
// --build-wait seconds is re-queued once. It never votes, approves or completes.
const fake = new FakeAdo();
const MAIN = "1".repeat(40);
const PUSHED = "2".repeat(40);
const SOURCE = "core/v0.2.0";
const BUILD_POLICY = "0609b952-1397-4640-95ec-e00a01b2c241";
let instance = "";
let description = "";

before(async () => {
  await fake.start();
  const doc = parse(readFileSync(join(FIXTURES, "provisioning", "config", "instance.yaml"), "utf8")) as J;
  doc.scm.azureDevOps.organizationUrl = fake.orgUrl;
  const dir = tmp("pc-adopr-");
  instance = join(dir, "instance.yaml");
  writeFileSync(instance, stringify(doc));
  description = join(dir, "description.md");
  writeFileSync(description, "Core v0.2.0: coreVersion only.\n\n- M instance.yaml\n");
});
after(() => fake.stop());

function run(args: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const merged: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SYSTEM_ACCESSTOKEN|AZURE_DEVOPS_TOKEN)$/.test(k))) as Record<string, string>;
  for (const [k, v] of Object.entries({ AZURE_DEVOPS_TOKEN: TOKEN, NO_COLOR: "1", ...env })) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, "ado", "pull-request", ...args], { env: merged });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function pr(extra: string[] = [], commit = PUSHED) {
  const output = join(tmp(), "pr.json");
  const r = await run(["--instance", instance, "--org-url", fake.orgUrl, "--source", SOURCE, "--commit", commit, "--title", "Core v0.2.0", "--description-file", description, "--build-wait", "0", "--output", output, ...extra]);
  let out: J | undefined;
  try {
    out = JSON.parse(readFileSync(output, "utf8")) as J;
  } catch {
    out = undefined;
  }
  return { ...r, out };
}

/** The Build validation of ADR-0040 as a new pull request gets it: queued, no build (manualQueueOnly). */
function buildPolicy(buildOnRead = 0): J {
  return {
    status: "queued",
    buildOnRead,
    configuration: { isEnabled: true, isBlocking: true, type: { id: BUILD_POLICY, displayName: "Build" }, settings: { buildDefinitionId: 2, displayName: "platform validation", manualQueueOnly: true } },
    context: { buildDefinitionId: 2 },
  };
}
const reviewerPolicy: J = { status: "queued", configuration: { isEnabled: true, isBlocking: true, type: { id: "fd2167ab-b0be-447a-8ec8-39368250530e", displayName: "Required reviewers" }, settings: {} } };

const writes = () => fake.requests.filter((r) => r.method !== "GET");

describe("platform ado pull-request", () => {
  beforeEach(() => {
    fake.reset("configured");
    fake.enforceGitRights = false;
    fake.state.refs[CONFIG_REPO] = [
      { name: "refs/heads/main", objectId: MAIN },
      { name: `refs/heads/${SOURCE}`, objectId: PUSHED },
      // A longer name with the same prefix: the refs filter is a prefix match.
      { name: `refs/heads/${SOURCE}-rc.1`, objectId: "3".repeat(40) },
    ];
    fake.state.prEvaluations = [buildPolicy(), reviewerPolicy];
  });

  it("opens the pull request into main with the title and description, with the person's token; its URL printed and written", async () => {
    const r = await pr();
    assert.equal(r.code, 0, r.stderr);
    const posts = fake.requests.filter((q) => q.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.path, `/contoso/Platform/_apis/git/repositories/${CONFIG_REPO}/pullrequests`);
    assert.deepEqual(posts[0]!.body, { sourceRefName: `refs/heads/${SOURCE}`, targetRefName: "refs/heads/main", title: "Core v0.2.0", description: "Core v0.2.0: coreVersion only.\n\n- M instance.yaml\n" });
    assert.ok(fake.requests.every((q) => q.auth === `Bearer ${TOKEN}`));
    const id = r.out!.pullRequestId as number;
    assert.equal(r.out!.created, true);
    assert.equal(r.out!.url, `${fake.orgUrl}/Platform/_git/platform-config/pullrequest/${id}`);
    assert.match(r.stdout, new RegExp(`^create  pull request        ${id}: Core v0.2.0$`, "m"));
    assert.ok(r.stdout.trimEnd().endsWith(`/Platform/_git/platform-config/pullrequest/${id}`));
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
  });

  it("re-queues a Build evaluation still queued without a build after --build-wait, once; never votes, approves or completes", async () => {
    const r = await pr();
    assert.equal(r.code, 0, r.stderr);
    const id = r.out!.pullRequestId as number;
    const evals = fake.requests.filter((q) => q.path === "/contoso/Platform/_apis/policy/evaluations");
    assert.equal(evals.length, 1);
    assert.equal(evals[0]!.query.get("artifactId"), `vstfs:///CodeReview/CodeReviewId/${PLATFORM_ID}/${id}`);
    assert.equal(evals[0]!.query.get("api-version"), "7.1-preview.1");
    const patch = writes().filter((q) => q.method === "PATCH");
    assert.equal(patch.length, 1);
    assert.match(patch[0]!.path, /^\/contoso\/Platform\/_apis\/policy\/evaluations\/[0-9a-f-]{36}$/);
    assert.deepEqual(patch[0]!.body, {});
    assert.equal(patch[0]!.query.get("api-version"), "7.1-preview.1");
    assert.equal(fake.state.requeued.length, 1);
    assert.equal(r.out!.buildValidation, "requeued");
    assert.match(r.stdout, /^update  build validation    "platform validation": no build after 0 s, re-queued once/m);
    // Only the pull request and the re-queue: no reviewer vote, no PATCH of the pull request (complete, auto-complete).
    assert.deepEqual(writes().map((q) => q.method), ["POST", "PATCH"]);
    assert.ok(!writes().some((q) => /reviewers|pullrequests\/\d+/.test(q.path)));
  });

  it("waits up to --build-wait for the build: one that shows meanwhile is not re-queued", async () => {
    fake.state.prEvaluations = [buildPolicy(2)];
    const r = await pr(["--build-wait", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fake.requests.filter((q) => q.path === "/contoso/Platform/_apis/policy/evaluations").length, 2);
    assert.equal(writes().filter((q) => q.method === "PATCH").length, 0);
    assert.equal(r.out!.buildValidation, "built");
    assert.match(r.stdout, /^ok      build validation    "platform validation": build \d+$/m);
  });

  it("reuses an active pull request of the branch (a second run): nothing created, the build still checked", async () => {
    const first = await pr();
    assert.equal(first.code, 0, first.stderr);
    fake.requests = [];
    const r = await pr();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out!.created, false);
    assert.equal(r.out!.pullRequestId, first.out!.pullRequestId);
    assert.equal(writes().filter((q) => q.method === "POST").length, 0);
    assert.match(r.stdout, new RegExp(`^ok      pull request        ${first.out!.pullRequestId as number} exists already: Core v0.2.0$`, "m"));
    // The first run's re-queue gave it a build.
    assert.equal(r.out!.buildValidation, "built");
  });

  it("a failed re-queue is a warn row: the pull request stays, exit 0", async () => {
    fake.failures.push({ method: "PATCH", path: "/_apis/policy/evaluations/", status: 403, message: "TF401027: You need the Queue builds permission." });
    const r = await pr();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out!.buildValidation, "requeue-failed");
    assert.match(r.stdout, /^warn    build validation    "platform validation": no build after 0 s, and the re-queue failed \(.*TF401027.*\): queue it on the pull request's page$/m);
  });

  it("no Build validation policy: a warn row, nothing re-queued", async () => {
    fake.state.prEvaluations = [reviewerPolicy];
    const r = await pr();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out!.buildValidation, "none");
    assert.match(r.stdout, /^warn    build validation    pull request \d+ has no Build validation policy evaluation after 0 s$/m);
    assert.equal(writes().filter((q) => q.method === "PATCH").length, 0);
  });

  it("refuses a branch that isn't at the pushed commit, or isn't there: exit 1, no pull request", async () => {
    const other = await pr([], "4".repeat(40));
    assert.equal(other.code, 1);
    assert.match(other.stderr, new RegExp(`platform-config's branch ${SOURCE} is at ${PUSHED}, not at 4{40}: the pull request would not be what you pushed`));
    fake.state.refs[CONFIG_REPO] = [{ name: "refs/heads/main", objectId: MAIN }, { name: `refs/heads/${SOURCE}-rc.1`, objectId: PUSHED }];
    const gone = await pr();
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, new RegExp(`platform-config has no branch ${SOURCE}: push it first`));
    assert.equal(writes().length, 0);
  });

  it("refuses a platform-config whose default branch isn't instance.yaml's", async () => {
    fake.state.repos["Platform/platform-config"].defaultBranch = "refs/heads/trunk";
    const r = await pr();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /platform-config's default branch is refs\/heads\/trunk, but instance\.yaml says refs\/heads\/main/);
    assert.equal(writes().length, 0);
  });

  it("usage: missing options, a bad branch, commit, wait or organization: exit 2 or 1, no request", async () => {
    const missing = await run(["--instance", instance, "--org-url", fake.orgUrl]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /missing --source, --commit, --title, --description-file/);
    assert.equal((await pr(["--build-wait", "soon"])).code, 2);
    const branch = await run(["--instance", instance, "--org-url", fake.orgUrl, "--source", "refs/heads/x", "--commit", PUSHED, "--title", "t", "--description-file", description]);
    assert.equal(branch.code, 1);
    assert.match(branch.stderr, /is not a branch name/);
    assert.equal((await pr([], "abc")).code, 1);
    assert.equal((await pr(["--build-wait", "601"])).code, 1);
    const org = await run(["--instance", instance, "--org-url", "https://dev.azure.com/fabrikam", "--source", SOURCE, "--commit", PUSHED, "--title", "t", "--description-file", description]);
    assert.equal(org.code, 1);
    assert.match(org.stderr, /is not this instance's organization/);
    assert.equal(fake.requests.length, 0);
  });

  it("branch names: a plain branch, not a ref, no traversal", () => {
    for (const ok of ["core/v0.2.0", "core/v0.2.0-rc.16", "feature_x"]) assert.ok(BRANCH_RE.test(ok), ok);
    for (const bad of ["refs/heads/x", "a..b", "/x", "x/", "a//b", "-x", "a b", ""]) assert.ok(!BRANCH_RE.test(bad), bad);
  });
});
