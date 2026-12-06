import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { parseGithubHost } from "../src/github/apps.js";
import { GithubClient, githubToken } from "../src/github/client.js";
import { openGithubPullRequest } from "../src/github/pull-request.js";
import { CheckFailed } from "../src/pipeline/common.js";
import type { Instance } from "../src/provisioning/model.js";
import type { PullRequestOptions } from "../src/scm/pull-request.js";

const ORG = "contoso";
const REPO = "contoso-platform-config";
const TOKEN = "gho_fake-token-of-a-person";
const COMMIT = "a".repeat(40);

type J = Record<string, unknown>;

/** platform-config in a fake GitHub (API under /api on a loopback port): the repository, refs, pulls and check runs. */
class Fake {
  server!: Server;
  origin = "";
  calls: { method: string; path: string; query: URLSearchParams; auth: string; body?: J }[] = [];
  defaultBranch = "main";
  refs = new Map<string, string>();
  pulls: J[] = [];
  checkRuns: J[] = [];
  /** Check runs appear after this many reads. */
  checksAfter = 0;
  reads = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const addr = this.server.address();
    this.origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }

  reset(): void {
    this.calls = [];
    this.defaultBranch = "main";
    this.refs = new Map([["refs/heads/saf/core-v1.2.3", COMMIT]]);
    this.pulls = [];
    this.checkRuns = [{ name: "validate", status: "completed", conclusion: "success" }];
    this.checksAfter = 0;
    this.reads = 0;
  }

  private send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as J) : undefined;
    this.calls.push({ method: req.method ?? "", path: url.pathname, query: url.searchParams, auth: req.headers.authorization ?? "", ...(body ? { body } : {}) });
    const base = `/api/repos/${ORG}/${REPO}`;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return this.send(res, 401, { message: "Bad credentials" });
    if (url.pathname === base && req.method === "GET") return this.send(res, 200, { id: 1, name: REPO, default_branch: this.defaultBranch });
    if (url.pathname.startsWith(`${base}/git/ref/heads/`)) {
      const name = `refs/heads/${decodeURIComponent(url.pathname.slice(`${base}/git/ref/heads/`.length))}`;
      const sha = this.refs.get(name);
      return sha ? this.send(res, 200, { ref: name, object: { sha } }) : this.send(res, 404, { message: "Not Found" });
    }
    if (url.pathname === `${base}/pulls` && req.method === "GET") {
      const head = url.searchParams.get("head");
      const list = this.pulls.filter((p) => p.state === "open" && `${ORG}:${(p.head as J).ref as string}` === head && (p.base as J).ref === url.searchParams.get("base"));
      return this.send(res, 200, list);
    }
    if (url.pathname === `${base}/pulls` && req.method === "POST") {
      const pr = { number: 40 + this.pulls.length, state: "open", title: body!.title, head: { ref: body!.head }, base: { ref: body!.base }, body: body!.body };
      this.pulls.push(pr);
      return this.send(res, 201, pr);
    }
    if (url.pathname === `${base}/commits/${COMMIT}/check-runs`) {
      this.reads += 1;
      return this.send(res, 200, { total_count: this.reads > this.checksAfter ? this.checkRuns.length : 0, check_runs: this.reads > this.checksAfter ? this.checkRuns : [] });
    }
    return this.send(res, 404, { message: `fake: no route ${req.method ?? ""} ${url.pathname}` });
  }
}

const fake = new Fake();
const inst = (over: Partial<Instance["scm"]["github"]> = {}): Instance =>
  ({ coreVersion: "v1.2.3", defaultRegion: "westeurope", naming: { prefix: "contoso" }, scm: { provider: "github", github: { organization: ORG, ...over } }, environments: [] }) as unknown as Instance;
const opts = (over: Partial<PullRequestOptions> = {}): PullRequestOptions => {
  let t = 0;
  return { source: "saf/core-v1.2.3", commit: COMMIT, title: "Core v1.2.3", description: "Upgrade core.", buildWait: 30, sleep: () => Promise.resolve(), now: () => (t += 5000), ...over };
};
const client = () => new GithubClient(parseGithubHost(fake.origin + "/"), TOKEN);

describe("platform github pull-request", () => {
  before(() => fake.start());
  after(() => fake.server.close());
  beforeEach(() => fake.reset());

  it("opens the pull request of the pushed branch into the default branch, and reads the validation's check", async () => {
    const r = await openGithubPullRequest(client(), inst(), opts());
    assert.equal(r.pullRequestId, 40);
    assert.equal(r.created, true);
    assert.equal(r.url, `${fake.origin}/${ORG}/${REPO}/pull/40`);
    assert.equal(r.sourceRefName, "refs/heads/saf/core-v1.2.3");
    assert.equal(r.targetRefName, "refs/heads/main");
    assert.equal(r.buildValidation, "built");
    assert.deepEqual(fake.calls.find((c) => c.method === "POST")?.body, { title: "Core v1.2.3", head: "saf/core-v1.2.3", base: "main", body: "Upgrade core." });
    assert.ok(r.lines.some((l) => l.startsWith("create  pull request        40")));
    assert.ok(r.lines.some((l) => l === 'ok      build validation    "validate": success'));
    assert.ok(fake.calls.every((c) => c.auth === `Bearer ${TOKEN}` && c.path.startsWith("/api/")));
  });

  it("reuses an open pull request of the branch (a second run)", async () => {
    await openGithubPullRequest(client(), inst(), opts());
    const r = await openGithubPullRequest(client(), inst(), opts());
    assert.equal(r.created, false);
    assert.equal(r.pullRequestId, 40);
    assert.equal(fake.calls.filter((c) => c.method === "POST").length, 1);
  });

  it("waits for the validation's check run, and says so when none comes", async () => {
    fake.checksAfter = 2;
    assert.equal((await openGithubPullRequest(client(), inst(), opts())).buildValidation, "built");
    fake.reset();
    fake.checksAfter = 1000;
    const r = await openGithubPullRequest(client(), inst(), opts({ buildWait: 10 }));
    assert.equal(r.buildValidation, "none");
    assert.ok(r.lines.some((l) => l.startsWith("warn    build validation    pull request 40 has no check run after 10 s")));
  });

  it("refuses a branch that isn't at the pushed commit, a missing branch, another default branch", async () => {
    fake.refs.set("refs/heads/saf/core-v1.2.3", "b".repeat(40));
    await assert.rejects(openGithubPullRequest(client(), inst(), opts()), (e: unknown) => e instanceof CheckFailed && /is at b{40}, not at a{40}/.test(e.problems[0]!));
    fake.refs.set("refs/heads/saf/core-v1.2.3", COMMIT);
    await assert.rejects(openGithubPullRequest(client(), inst(), opts({ source: "saf/other" })), /has no branch saf\/other: push it first/);
    fake.defaultBranch = "release/config";
    await assert.rejects(openGithubPullRequest(client(), inst(), opts()), /default branch is release\/config, but instance.yaml says main/);
    assert.equal((await openGithubPullRequest(client(), inst({ platformConfigDefaultBranch: "release/config" }), opts())).targetRefName, "refs/heads/release/config");
    assert.equal(fake.calls.filter((c) => c.method === "POST").length, 1);
  });

  it("refuses options a person can't have meant and an instance on Azure DevOps", async () => {
    await assert.rejects(openGithubPullRequest(client(), inst(), opts({ source: "main" })), /is the default branch/);
    await assert.rejects(openGithubPullRequest(client(), inst(), opts({ commit: "abc" })), /full commit ID/);
    await assert.rejects(openGithubPullRequest(client(), inst(), opts({ description: "x".repeat(4001) })), /this command takes at most 4000/);
    const ado = { ...inst(), scm: { provider: "azureDevOps" } } as unknown as Instance;
    await assert.rejects(openGithubPullRequest(client(), ado, opts()), /scm.provider must be github/);
  });

  it("a refused call names the call, the status and GitHub's message, never sends the token elsewhere", async () => {
    await assert.rejects(openGithubPullRequest(new GithubClient(parseGithubHost(fake.origin + "/"), "wrong"), inst(), opts()), (e: unknown) => {
      assert.ok(e instanceof CheckFailed);
      assert.equal(e.problems[0], `GET /repos/${ORG}/${REPO} returned HTTP 401 (the token lacks a permission on this repository). GitHub: "Bad credentials"`);
      return true;
    });
    assert.throws(() => githubToken({}), /set GITHUB_TOKEN/);
    assert.equal(githubToken({ GH_TOKEN: "t" }), "t");
    assert.throws(() => githubToken({ GITHUB_TOKEN: "a b" }), /whitespace/);
  });
});
