import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { parseGithubHost } from "../src/github/apps.js";
import { GithubBootstrap, ORGANIZATION_ADMIN_BYPASS, coreTagCreationRuleset, coreTagsRuleset, holds, platformConfigReviewRuleset, platformConfigRuleset } from "../src/github/bootstrap.js";
import type { GithubBootstrapPhase } from "../src/github/bootstrap.js";
import { GithubClient } from "../src/github/client.js";
import { parseBootstrapOutputs } from "../src/ado/bootstrap.js";
import type { BootstrapOutputs } from "../src/ado/bootstrap.js";
import { renderGenerated, renderGithubCodeOwners } from "../src/provisioning/generate.js";
import { loadInstanceFile } from "../src/provisioning/model.js";
import { exitCode, formatItems } from "../src/scm/items.js";
import { FIXTURES, REPO_ROOT } from "./helpers.js";

const ORG = "contoso";
const TOKEN = "gho_fake-token-of-an-owner";
const ME = "owner-one";
const ACTIONS_APP = 15368;
const EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.github.example.yaml");

type J = Record<string, unknown>;

interface FakeRepo {
  id: number;
  name: string;
  visibility: string;
  default_branch: string;
  archived: boolean;
  props: Map<string, string>;
  branches: Set<string>;
  files: Map<string, Buffer>;
  accessLevel: string;
  rulesets: J[];
  environments: Map<string, J>;
  policies: Map<string, J[]>;
  variables: Map<string, Map<string, string>>;
  oidcUseDefault: boolean;
  allowAutoMerge: boolean;
  /** After each ruleset write: what the branch's rulesets add up to (see snapshot). */
  trail: Snapshot[];
  tags: Set<string>;
  /** The commits of each branch, newest last (the seed's: instance.yaml, then the generated files). */
  commits: Map<string, string[]>;
}

interface FakeTeam {
  id: number;
  slug: string;
  description: string;
  privacy: string;
  members: string[];
  repos: Map<number, string>;
}

/** What the branch's active rulesets add up to for a person who bypasses none of them. */
interface Snapshot {
  /** The approving reviews a pull request needs: the largest count of any ruleset (GitHub applies the most restrictive). */
  reviews: number;
  /** Each of a pull request, the check validation, no deletion and no force push is held by a ruleset nobody bypasses. */
  held: boolean;
}

function snapshot(r: FakeRepo): Snapshot {
  const active = r.rulesets.filter((x) => x.enforcement === "active");
  const counts = active.flatMap((x) => (x.rules as J[]).filter((y) => y.type === "pull_request").map((y) => Number((y.parameters as J).required_approving_review_count)));
  const nobody = active.filter((x) => !Array.isArray(x.bypass_actors) || x.bypass_actors.length === 0);
  const held = ["pull_request", "required_status_checks", "deletion", "non_fast_forward"].every((t) => nobody.some((x) => (x.rules as J[]).some((y) => y.type === t)));
  return { reviews: counts.length ? Math.max(...counts) : -1, held };
}

/** An organisation in a fake GitHub (the API under /api on a loopback port), with what the bootstrap reads and writes. */
class Fake {
  server!: Server;
  origin = "";
  calls: { method: string; path: string; body?: J }[] = [];
  scopes: string | null = "repo, admin:org, workflow";
  role = "admin";
  actions: J = { enabled_repositories: "all", allowed_actions: "all" };
  retention: J | null = { days: 90, maximum_allowed_days: 90 };
  oidcOrg: string[] | null = null;
  schema = new Map<string, J>();
  repos = new Map<string, FakeRepo>();
  teams = new Map<string, FakeTeam>();
  /** The organisation's default branch name for new repositories. */
  newBranch = "main";
  adminsBypass = true;
  /** Refuses to create (or to update) the ruleset whose name ends with -review: a failed write in the middle of a convergence. */
  failReview: "create" | "update" | null = null;
  /** The same for the ruleset whose name ends with -core-tag-creation: a failed write before the tag is pushed. */
  failCreation: "create" | "update" | null = null;
  /** The same for the ruleset whose name ends with -core-tags. */
  failTags: "create" | "update" | null = null;
  /** What GitHub stores (and answers) instead of a ruleset's body: a rule or a condition dropped, say. Null: the body as sent. */
  storeAs: ((body: J) => J) | null = null;
  /** The organisation's base permission as GET /orgs/{org} answers it: a value, null, or undefined for a field that isn't returned. */
  basePermission: string | null | undefined = "read";
  private next = 100;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const addr = this.server.address();
    this.origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }

  reset(): void {
    this.calls = [];
    this.scopes = "repo, admin:org, workflow";
    this.role = "admin";
    this.actions = { enabled_repositories: "all", allowed_actions: "all" };
    this.retention = { days: 90, maximum_allowed_days: 90 };
    this.oidcOrg = null;
    this.schema = new Map();
    this.repos = new Map();
    this.teams = new Map();
    this.newBranch = "main";
    this.adminsBypass = true;
    this.failReview = null;
    this.failCreation = null;
    this.failTags = null;
    this.storeAs = null;
    this.basePermission = "read";
  }

  writes(): { method: string; path: string; body?: J }[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  addRepo(name: string, over: Partial<FakeRepo> = {}): FakeRepo {
    const r: FakeRepo = {
      id: this.next++,
      name,
      visibility: "private",
      default_branch: this.newBranch,
      archived: false,
      props: new Map(),
      branches: new Set(),
      files: new Map(),
      accessLevel: "none",
      rulesets: [],
      environments: new Map(),
      policies: new Map(),
      oidcUseDefault: false,
      allowAutoMerge: false,
      trail: [],
      tags: new Set(),
      variables: new Map(),
      commits: new Map(),
      ...over,
    };
    this.repos.set(name, r);
    return r;
  }

  addTeam(slug: string, description: string): FakeTeam {
    const t: FakeTeam = { id: this.next++, slug, description, privacy: "closed", members: [ME], repos: new Map() };
    this.teams.set(slug, t);
    return t;
  }

  private send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }

  /** A ruleset as GitHub answers it: the stored body with GitHub's own extra fields. */
  private rulesetOut(r: J): J {
    const rules = (r.rules as J[]).map((x) =>
      x.type === "update"
        ? { ...x, parameters: { update_allows_fetch_and_merge: false } }
        : x.type === "pull_request"
          ? { ...x, parameters: { ...(x.parameters as J), allowed_merge_methods: ["merge", "squash", "rebase"] } }
          : x,
    );
    return { ...r, rules, source_type: "Repository", node_id: "RRS_x", _links: {} };
  }

  private envOut(name: string, e: J): J {
    return { id: 1, name, can_admins_bypass: this.adminsBypass, ...e };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as J) : undefined;
    const method = req.method ?? "";
    const path = decodeURIComponent(url.pathname.replace(/^\/api/, ""));
    this.calls.push({ method, path, ...(body ? { body } : {}) });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return this.send(res, 401, { message: "Bad credentials" });
    const no = (): void => this.send(res, 404, { message: "Not Found" });
    let m: RegExpExecArray | null;

    if (path === "/user") return this.send(res, 200, { login: ME }, this.scopes === null ? {} : { "x-oauth-scopes": this.scopes });
    if (path === "/apps/github-actions") return this.send(res, 200, { id: ACTIONS_APP, slug: "github-actions" });
    if (path === `/orgs/${ORG}/memberships/${ME}`) return this.send(res, 200, { state: "active", role: this.role });
    if (path === `/orgs/${ORG}`) return this.send(res, 200, { login: ORG, id: 100000001, ...(this.basePermission === undefined ? {} : { default_repository_permission: this.basePermission }) });
    if (path === `/orgs/${ORG}/actions/permissions`) return this.send(res, 200, this.actions);
    if (path === `/orgs/${ORG}/actions/permissions/artifact-and-log-retention`) return this.retention ? this.send(res, 200, this.retention) : no();
    if (path === `/orgs/${ORG}/actions/oidc/customization/sub`) return this.send(res, 200, { include_claim_keys: this.oidcOrg ?? [] });
    if ((m = new RegExp(`^/orgs/${ORG}/properties/schema/([^/]+)$`).exec(path))) {
      if (method === "PUT") {
        this.schema.set(m[1]!, { property_name: m[1], ...body });
        return this.send(res, 200, this.schema.get(m[1]!));
      }
      return this.schema.has(m[1]!) ? this.send(res, 200, this.schema.get(m[1]!)) : no();
    }
    if (path === `/orgs/${ORG}/properties/values` && method === "PATCH") {
      for (const n of body!.repository_names as string[]) {
        const r = this.repos.get(n);
        if (!r) return this.send(res, 422, { message: "Repository not found" });
        for (const p of body!.properties as J[]) {
          if (!this.schema.has(p.property_name as string)) return this.send(res, 422, { message: "Property not defined" });
          r.props.set(p.property_name as string, p.value as string);
        }
      }
      return this.send(res, 204);
    }
    if (path === `/orgs/${ORG}/teams` && method === "POST") {
      const t = this.addTeam(body!.name as string, body!.description as string);
      t.privacy = body!.privacy as string;
      return this.send(res, 201, { id: t.id, slug: t.slug, name: t.slug, description: t.description });
    }
    if ((m = new RegExp(`^/orgs/${ORG}/teams/([^/]+)(/.*)?$`).exec(path))) {
      const t = this.teams.get(m[1]!);
      if (!t) return no();
      const rest = m[2] ?? "";
      if (rest === "") return this.send(res, 200, { id: t.id, slug: t.slug, name: t.slug, description: t.description, privacy: t.privacy });
      if (rest === "/members") return this.send(res, 200, t.members.map((login) => ({ login })));
      if (rest === "/repos") return this.send(res, 200, [...t.repos].map(([id, role_name]) => ({ id, name: [...this.repos.values()].find((r) => r.id === id)?.name, role_name })));
      const rm = new RegExp(`^/repos/${ORG}/([^/]+)$`).exec(rest);
      if (rm && method === "PUT") {
        const r = this.repos.get(rm[1]!);
        if (!r) return no();
        t.repos.set(r.id, body!.permission === "pull" ? "read" : body!.permission === "push" ? "write" : String(body!.permission));
        return this.send(res, 204);
      }
      return no();
    }
    if (path === `/orgs/${ORG}/repos` && method === "POST") {
      if (this.repos.has(body!.name as string)) return this.send(res, 422, { message: "name already exists on this account" });
      const r = this.addRepo(body!.name as string, { visibility: body!.visibility as string });
      return this.send(res, 201, { id: r.id, name: r.name });
    }
    if ((m = new RegExp(`^/repos/${ORG}/([^/]+)(/.*)?$`).exec(path))) {
      const r = this.repos.get(m[1]!);
      if (!r) return no();
      const rest = m[2] ?? "";
      if (rest === "" && method === "PATCH") {
        if (typeof body!.allow_auto_merge === "boolean") r.allowAutoMerge = body!.allow_auto_merge;
        return this.send(res, 200, { id: r.id, name: r.name });
      }
      if (rest === "") return this.send(res, 200, { id: r.id, name: r.name, visibility: r.visibility, default_branch: r.default_branch, archived: r.archived, allow_auto_merge: r.allowAutoMerge });
      if (rest === "/properties/values") return this.send(res, 200, [...r.props].map(([property_name, value]) => ({ property_name, value })));
      if (rest === "/actions/permissions/access") {
        if (method === "PUT") r.accessLevel = body!.access_level as string;
        return method === "PUT" ? this.send(res, 204) : this.send(res, 200, { access_level: r.accessLevel });
      }
      if (rest === "/actions/oidc/customization/sub") {
        if (method === "PUT") r.oidcUseDefault = body!.use_default === true;
        return method === "PUT" ? this.send(res, 201, {}) : this.send(res, 200, { use_default: r.oidcUseDefault });
      }
      if ((m = /^\/git\/ref\/tags\/(.+)$/.exec(rest))) {
        if (!r.branches.size && !r.tags.size) return this.send(res, 409, { message: "Git Repository is empty." });
        return r.tags.has(m[1]!) ? this.send(res, 200, { ref: `refs/tags/${m[1]!}`, object: { sha: "c".repeat(40) } }) : no();
      }
      if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
        const list = r.commits.get(m[1]!);
        return list?.length ? this.send(res, 200, { ref: `refs/heads/${m[1]!}`, object: { sha: list.at(-1) } }) : no();
      }
      if ((m = /^\/git\/commits\/([0-9a-z-]+)$/.exec(rest)) && method === "GET") return this.send(res, 200, { sha: m[1], tree: { sha: `tree-${m[1]!}` } });
      if (rest === "/git/trees" && method === "POST") {
        for (const t of body!.tree as J[]) r.files.set(t.path as string, Buffer.from(t.content as string));
        return this.send(res, 201, { sha: `tree-${this.next++}` });
      }
      if (rest === "/git/commits" && method === "POST") return this.send(res, 201, { sha: `commit-${this.next++}` });
      if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "PATCH") {
        const list = r.commits.get(m[1]!) ?? [];
        list.push(body!.sha as string);
        r.commits.set(m[1]!, list);
        return this.send(res, 200, { ref: `refs/heads/${m[1]!}`, object: { sha: body!.sha } });
      }
      if (rest === "/branches") return this.send(res, 200, [...r.branches].map((name) => ({ name })));
      if (rest === "/rulesets") {
        if (method === "POST") {
          if (this.failReview === "create" && String(body!.name).endsWith("-review")) return this.send(res, 422, { message: "Validation Failed" });
          if (this.failCreation === "create" && String(body!.name).endsWith("-core-tag-creation")) return this.send(res, 422, { message: "Validation Failed" });
          if (this.failTags === "create" && String(body!.name).endsWith("-core-tags")) return this.send(res, 422, { message: "Validation Failed" });
          const rs = { id: this.next++, ...(this.storeAs ? this.storeAs(body!) : body) };
          r.rulesets.push(rs);
          r.trail.push(snapshot(r));
          return this.send(res, 201, this.rulesetOut(rs));
        }
        return this.send(res, 200, r.rulesets.map((x) => ({ id: x.id, name: x.name, target: x.target, source_type: "Repository", enforcement: x.enforcement })));
      }
      if ((m = /^\/rulesets\/(\d+)$/.exec(rest))) {
        const i = r.rulesets.findIndex((x) => x.id === Number(m![1]));
        if (i < 0) return no();
        if (method === "PUT") {
          if (this.failReview === "update" && String(r.rulesets[i]!.name).endsWith("-review")) return this.send(res, 422, { message: "Validation Failed" });
          if (this.failCreation === "update" && String(r.rulesets[i]!.name).endsWith("-core-tag-creation")) return this.send(res, 422, { message: "Validation Failed" });
          if (this.failTags === "update" && String(r.rulesets[i]!.name).endsWith("-core-tags")) return this.send(res, 422, { message: "Validation Failed" });
          r.rulesets[i] = { id: r.rulesets[i]!.id, ...(this.storeAs ? this.storeAs(body!) : body) };
          r.trail.push(snapshot(r));
        }
        return this.send(res, 200, this.rulesetOut(r.rulesets[i]!));
      }
      if ((m = /^\/contents\/(.+)$/.exec(rest))) {
        const file = m[1]!;
        if (method === "PUT") {
          const branch = (body!.branch as string | undefined) ?? r.default_branch;
          if (r.branches.size && !r.branches.has(branch)) return this.send(res, 404, { message: `Branch ${branch} not found` });
          if (!r.branches.size && body!.branch !== undefined && body!.branch !== r.default_branch) return this.send(res, 404, { message: `Branch ${branch} not found` });
          r.branches.add(branch);
          r.commits.set(branch, [...(r.commits.get(branch) ?? []), `commit-${this.next++}`]);
          r.files.set(file, Buffer.from(body!.content as string, "base64"));
          return this.send(res, 201, { content: { path: file } });
        }
        const f = r.files.get(file);
        if (!f || !r.branches.has(url.searchParams.get("ref") ?? r.default_branch)) return no();
        // GitHub wraps base64 at 60 characters.
        return this.send(res, 200, { encoding: "base64", content: (f.toString("base64").match(/.{1,60}/g) ?? []).join("\n") });
      }
      if ((m = /^\/environments\/([^/]+)\/variables(?:\/([A-Z_]+))?$/.exec(rest))) {
        if (!r.environments.has(m[1]!)) return no();
        const vars = r.variables.get(m[1]!) ?? new Map<string, string>();
        r.variables.set(m[1]!, vars);
        if (method === "POST") {
          if (vars.has(body!.name as string)) return this.send(res, 409, { message: "Already exists" });
          vars.set(body!.name as string, body!.value as string);
          return this.send(res, 201, {});
        }
        if (method === "PATCH" && m[2] && vars.has(m[2])) {
          vars.set(m[2], body!.value as string);
          return this.send(res, 204);
        }
        if (m[2]) return vars.has(m[2]) ? this.send(res, 200, { name: m[2], value: vars.get(m[2]) }) : no();
        return no();
      }
      if ((m = /^\/environments\/([^/]+)(\/deployment-branch-policies(?:\/(\d+))?)?$/.exec(rest))) {
        const name = m[1]!;
        if (!m[2] && method === "DELETE") {
          r.environments.delete(name);
          return this.send(res, 204);
        }
        if (!m[2]) {
          if (method === "PUT") {
            const reviewers = (body!.reviewers as J[]).map((x) => ({ type: x.type, reviewer: { id: x.id } }));
            r.environments.set(name, {
              protection_rules: reviewers.length ? [{ id: 1, type: "required_reviewers", prevent_self_review: body!.prevent_self_review, reviewers }] : [],
              deployment_branch_policy: body!.deployment_branch_policy,
            });
            if (!r.policies.has(name)) r.policies.set(name, []);
          }
          const e = r.environments.get(name);
          return e ? this.send(res, 200, this.envOut(name, e)) : no();
        }
        if (!r.environments.has(name)) return no();
        const list = r.policies.get(name) ?? [];
        if (m[3] && method === "DELETE") {
          r.policies.set(name, list.filter((p) => p.id !== Number(m![3])));
          return this.send(res, 204);
        }
        if (method === "POST") {
          const p = { id: this.next++, name: body!.name, type: body!.type };
          list.push(p);
          r.policies.set(name, list);
          return this.send(res, 200, p);
        }
        return this.send(res, 200, { total_count: list.length, branch_policies: list });
      }
      return no();
    }
    return this.send(res, 404, { message: `fake: no route ${method} ${path}` });
  }
}

const fake = new Fake();
const dir = mkdtempSync(join(tmpdir(), "pc-gh-boot-"));

/** The GitHub example instance, changed by `edit`, as a file (the config phase seeds it byte for byte). */
function instanceFile(edit: (doc: J) => void = () => undefined): string {
  const doc = parse(readFileSync(EXAMPLE, "utf8")) as J;
  edit(doc);
  const file = join(dir, `instance-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, stringify(doc));
  return file;
}

/** The bootstrap outputs of both environments (the instance fixtures), as instance.sh passes them (--identities). */
const IDENTITIES: Record<string, BootstrapOutputs> = Object.fromEntries(
  ["prod", "nonprod"].map((e) => [e, parseBootstrapOutputs(JSON.parse(readFileSync(join(FIXTURES, "instance", `bootstrap-${e}.outputs.json`), "utf8")), e)]),
);

async function run(phase: GithubBootstrapPhase, apply: boolean, file = instanceFile(), identities = IDENTITIES): Promise<GithubBootstrap> {
  const client = new GithubClient(parseGithubHost(fake.origin + "/"), TOKEN, !apply);
  const b = new GithubBootstrap(client, loadInstanceFile(file), apply, file, identities);
  await b.run(phase);
  return b;
}

const PHASES: GithubBootstrapPhase[] = ["organization", "teams", "core", "config", "environments"];
async function applyAll(file = instanceFile()): Promise<void> {
  for (const p of PHASES) {
    const b = await run(p, true, file);
    const failed = b.items.filter((i) => i.status === "blocked" || (i.result !== undefined && i.result !== "done"));
    assert.deepEqual(failed, [], `${p}: ${formatItems(b.items, true)}`);
  }
}
const row = (b: GithubBootstrap, kind: string) => b.items.find((i) => i.kind === kind);
/** A repository's ruleset by name. */
const ruleset = (repo: FakeRepo, name: string): J => {
  const r = repo.rulesets.find((x) => x.name === name);
  assert.ok(r, `no ruleset ${name}`);
  return r;
};
/** The pull_request rule's required_approving_review_count of a stored ruleset. */
const reviews = (r: J): number => Number(((r.rules as J[]).find((x) => x.type === "pull_request")!.parameters as J).required_approving_review_count);

describe("platform github bootstrap (ADR-0081 section 10)", () => {
  before(() => fake.start());
  after(() => fake.server.close());
  beforeEach(() => fake.reset());

  it("plans every phase on an empty organisation, reads only, and names the organisation-level change on its own", async () => {
    const file = instanceFile();
    const org = await run("organization", false, file);
    assert.deepEqual(
      org.items.map((i) => `${i.status} ${i.kind}`),
      ["ok owner", "ok actions", "ok retention", "ok oidc", "ok base-permission", "create property"],
    );
    const text = formatItems(org.items, false);
    assert.match(text, /^Organisation-level changes \(1\): they change the organisation itself/m);
    assert.match(text, /^ {2}create property contoso: saf-instance {2}\(a string, not required, values editable by organisation actors only/m);
    assert.deepEqual(
      (await run("core", false, file)).items.map((i) => `${i.status} ${i.kind}`),
      ["ok owner", "create repository", "create actions-access", "blocked team-access", "create ruleset", "create ruleset"],
    );
    for (const p of PHASES) await run(p, false, file);
    assert.deepEqual(fake.writes(), []);
  });

  it("applies the five phases: the property, the team, core and platform-config marked, their rulesets, the environments", async () => {
    const file = instanceFile();
    await applyAll(file);
    assert.deepEqual(fake.schema.get("saf-instance"), {
      property_name: "saf-instance",
      value_type: "string",
      required: false,
      description: "The SAF instance (its naming prefix) that owns this repository. Set only by the instance's onboarding and automation (ADR-0081).",
      values_editable_by: "org_actors",
    });
    const team = fake.teams.get("contoso-platform")!;
    assert.equal(team.privacy, "closed");
    assert.match(team.description, /\[saf-instance=contoso\]$/);
    const core = fake.repos.get("contoso-core")!;
    const config = fake.repos.get("contoso-platform-config")!;
    for (const r of [core, config]) {
      assert.equal(r.visibility, "private");
      assert.equal(r.props.get("saf-instance"), "contoso");
    }
    // Marked in the call right after the one that created it.
    const created = fake.calls.findIndex((c) => c.method === "POST" && c.path === `/orgs/${ORG}/repos` && c.body?.name === "contoso-core");
    assert.equal(fake.calls[created + 1]?.path, `/orgs/${ORG}/properties/values`);
    assert.equal(core.accessLevel, "organization");
    assert.equal(team.repos.get(core.id), "read");
    assert.equal(team.repos.get(config.id), "write");
    // core's release tags have two rulesets, the immutability's first (ADR-0081, amended 2026-12-05).
    assert.deepEqual(core.rulesets.map((r) => r.name), ["contoso-core-tags", "contoso-core-tag-creation"]);
    const { id: _a, ...coreRules } = core.rulesets[0]!;
    assert.deepEqual(coreRules, coreTagsRuleset("contoso"));
    assert.deepEqual(coreTagsRuleset("contoso").conditions.ref_name.include, ["~ALL"]);
    const { id: _c, ...creationRules } = core.rulesets[1]!;
    assert.deepEqual(creationRules, coreTagCreationRuleset("contoso"));
    // platform-config's default branch has two rulesets, the review's first (ADR-0081, amended 2026-12-05).
    assert.deepEqual(config.rulesets.map((r) => r.name), ["contoso-platform-config-review", "contoso-platform-config"]);
    const { id: _r, ...reviewRules } = config.rulesets[0]!;
    assert.deepEqual(reviewRules, platformConfigReviewRuleset("contoso"));
    const { id: _b, ...configRules } = config.rulesets[1]!;
    assert.deepEqual(configRules, platformConfigRuleset("contoso", ACTIONS_APP, true));
    assert.deepEqual(
      (configRules.rules as J[]).find((r) => r.type === "required_status_checks"),
      { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "validation", integration_id: ACTIONS_APP }] } },
    );
    // The seed: instance.yaml byte for byte, then what platform generate writes (US16.09), two commits on main.
    const inst = loadInstanceFile(file);
    assert.deepEqual(config.files.get("instance.yaml"), readFileSync(file));
    for (const [path, text] of renderGenerated(inst, [])) assert.equal(config.files.get(path)?.toString(), text, path);
    assert.ok(config.files.has(".github/workflows/validation.yml"));
    assert.equal(renderGithubCodeOwners(inst).trimEnd().split("\n").at(-1), "* @contoso/contoso-platform");
    assert.deepEqual([...config.branches], ["main"]);
    // Auto-merge is platform-config's own repository setting, and core's stays off (GH-27).
    assert.equal(config.allowAutoMerge, true);
    assert.equal(core.allowAutoMerge, false);
    assert.deepEqual(fake.writes().filter((c) => c.method === "PATCH" && c.path === `/repos/${ORG}/contoso-platform-config`).map((c) => c.body), [{ allow_auto_merge: true }]);
    assert.equal(config.commits.get("main")?.length, 2);
    const commit = fake.calls.find((c) => c.method === "POST" && c.path.endsWith("/git/commits"));
    assert.match(String(commit?.body?.message), /^The files of platform generate \(core v/);
    assert.equal(fake.calls.find((c) => c.method === "PATCH" && c.path.includes("/git/refs/heads/"))?.body?.force, false);
    // The environments: a plan and a deploy environment per environment; the team reviews the deploy, no self-review;
    // main only; both with the variables of that environment's provisioning identity.
    assert.deepEqual([...config.environments.keys()], ["platform-nonprod-plan", "platform-nonprod", "platform-prod-plan", "platform-prod"]);
    for (const [name, e] of config.environments) {
      const plan = name.endsWith("-plan");
      assert.deepEqual(e.protection_rules, plan ? [] : [{ id: 1, type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "Team", reviewer: { id: team.id } }] }]);
      assert.deepEqual(e.deployment_branch_policy, { protected_branches: false, custom_branch_policies: true });
      assert.deepEqual(config.policies.get(name)?.map((p) => `${String(p.type)} ${String(p.name)}`), ["branch main"]);
      const env = name.replace(/^platform-/, "").replace(/-plan$/, "");
      const id = IDENTITIES[env]!;
      assert.deepEqual(Object.fromEntries(config.variables.get(name) ?? []), {
        AZURE_CLIENT_ID: id.provisioningIdentity.clientId,
        AZURE_TENANT_ID: id.tenantId,
        AZURE_SUBSCRIPTION_ID: id.subscriptionId,
      });
    }
    // Nothing outside the instance: every write is the property, the instance's team or repositories.
    for (const c of fake.writes()) {
      assert.ok(
        c.path === `/orgs/${ORG}/properties/schema/saf-instance` ||
          c.path === `/orgs/${ORG}/properties/values` ||
          c.path === `/orgs/${ORG}/repos` ||
          c.path === `/orgs/${ORG}/teams` ||
          c.path.startsWith(`/orgs/${ORG}/teams/contoso-platform/`) ||
          c.path.startsWith(`/repos/${ORG}/contoso-core/`) ||
          c.path === `/repos/${ORG}/contoso-platform-config` ||
          c.path.startsWith(`/repos/${ORG}/contoso-platform-config/`),
        `${c.method} ${c.path}`,
      );
    }
    for (const c of fake.calls.filter((x) => x.path === `/orgs/${ORG}/properties/values`)) {
      assert.deepEqual((c.body!.properties as J[]).map((p) => `${String(p.property_name)}=${String(p.value)}`), ["saf-instance=contoso"]);
    }
  });

  it("a second run changes nothing: every row ok but the warnings a person resolves", async () => {
    const file = instanceFile();
    await applyAll(file);
    fake.calls = [];
    const rows: string[] = [];
    for (const p of PHASES) for (const i of (await run(p, false, file)).items) rows.push(`${i.status} ${i.kind}`);
    assert.deepEqual(rows.filter((r) => !r.startsWith("ok ")), [
      "warn members", // one member: a change needs a reviewer other than its author
      "warn environment", // administrators may bypass: a person turns it off on GitHub
      "warn environment",
    ]);
    assert.deepEqual(fake.writes(), []);
    fake.teams.get("contoso-platform")!.members.push("reviewer-two");
    fake.adminsBypass = false;
    const again: string[] = [];
    for (const p of PHASES) for (const i of (await run(p, false, file)).items) again.push(i.status);
    assert.ok(again.every((s) => s === "ok"), again.join(","));
  });

  it("stops on a repository or team of the instance's names that isn't marked as the instance's, and writes nothing (GH-15)", async () => {
    fake.schema.set("saf-instance", { property_name: "saf-instance", value_type: "string", required: false, values_editable_by: "org_actors" });
    fake.addRepo("contoso-core");
    const plain = await run("core", true);
    assert.equal(row(plain, "repository")?.status, "blocked");
    assert.match(row(plain, "repository")?.detail ?? "", /exists with no saf-instance, not saf-instance=contoso: it isn't this instance's, and the instance never takes over a repository/);
    fake.repos.get("contoso-core")!.props.set("saf-instance", "fabrikam");
    assert.match(row(await run("core", true), "repository")?.detail ?? "", /exists with saf-instance=fabrikam, not saf-instance=contoso/);
    fake.addTeam("contoso-platform", "Someone else's team");
    const t = await run("teams", true);
    assert.equal(row(t, "team")?.status, "blocked");
    assert.match(row(t, "team")?.detail ?? "", /exists without the instance's mark \[saf-instance=contoso\]/);
    assert.deepEqual(fake.writes(), []);
  });

  it("needs an owner, and a token with repo, workflow and admin:org; a fine-grained token lists no scopes", async () => {
    fake.role = "member";
    const m = await run("organization", false);
    assert.deepEqual(m.items.map((i) => `${i.status} ${i.kind}`), ["blocked owner"]);
    assert.match(m.items[0]!.detail!, /owner-one is a member of contoso, not an owner/);
    fake.role = "admin";
    fake.scopes = "repo, read:org";
    assert.match((await run("organization", false)).items[0]!.detail!, /lacks the scopes workflow, admin:org: gh auth refresh -h 127\.0\.0\.1:\d+ -s workflow,admin:org/);
    fake.scopes = null;
    assert.equal((await run("organization", false)).items[0]!.status, "ok");
  });

  it("reads the organisation's settings and changes none of them", async () => {
    fake.actions = { enabled_repositories: "none", allowed_actions: "all" };
    fake.retention = { days: 7, maximum_allowed_days: 90 };
    fake.oidcOrg = ["repo", "job_workflow_ref"];
    const b = await run("organization", true);
    assert.equal(row(b, "actions")?.status, "blocked");
    assert.match(row(b, "retention")?.detail ?? "", /^7 days, less than the 30 days a run may wait for its reviewers .*up to 90$/);
    assert.match(row(b, "oidc")?.detail ?? "", /includes repo, job_workflow_ref: the instance's repositories use GitHub's default instead/);
    fake.actions = { enabled_repositories: "selected", allowed_actions: "selected" };
    fake.retention = null;
    const s = await run("organization", true);
    assert.equal(row(s, "actions")?.status, "warn");
    assert.equal(row(s, "retention")?.status, "warn");
    // The one write of both runs: the property's definition, the first time.
    assert.deepEqual(fake.writes().map((c) => `${c.method} ${c.path}`), [`PUT /orgs/${ORG}/properties/schema/saf-instance`]);
  });

  it("refuses a property someone else defined differently; never changes its definition", async () => {
    fake.schema.set("saf-instance", { property_name: "saf-instance", value_type: "string", required: false, values_editable_by: "org_and_repo_actors" });
    const b = await run("organization", true);
    assert.equal(row(b, "property")?.status, "blocked");
    assert.match(row(b, "property")?.detail ?? "", /editable by org_and_repo_actors: only organisation actors may set them/);
    fake.schema.set("saf-instance", { property_name: "saf-instance", value_type: "single_select", values_editable_by: "org_actors" });
    assert.match(row(await run("organization", true), "property")?.detail ?? "", /exists as single_select, not as a string/);
    assert.deepEqual(fake.writes(), []);
  });

  it("puts back what drifted: a bypass on a ruleset, Actions access, a team's role, an extra deployment branch", async () => {
    const file = instanceFile();
    await applyAll(file);
    const core = fake.repos.get("contoso-core")!;
    const config = fake.repos.get("contoso-platform-config")!;
    core.rulesets[0]!.bypass_actors = [{ actor_id: 1, actor_type: "OrganizationAdmin", bypass_mode: "always" }];
    const pullRequestRules = ruleset(config, "contoso-platform-config");
    pullRequestRules.rules = (pullRequestRules.rules as J[]).filter((r) => r.type !== "required_status_checks");
    core.accessLevel = "none";
    fake.teams.get("contoso-platform")!.repos.set(config.id, "admin");
    config.policies.get("platform-prod")!.push({ id: 999, name: "feature/*", type: "branch" });
    const planCore = await run("core", false, file);
    assert.deepEqual(planCore.items.filter((i) => i.status !== "ok").map((i) => `${i.status} ${i.kind} ${i.detail?.split(":")[0] ?? ""}`), ["update actions-access none -> organization", "update ruleset bypass_actors differ"]);
    assert.match(row(await run("config", false, file), "team-access")?.detail ?? "", /^admin -> write/);
    const env = await run("environments", false, file);
    assert.match(env.items.find((i) => i.kind === "branch-policy" && i.name.includes(": platform-prod: "))?.detail ?? "", /^remove branch feature\/\*: deployments from main only$/);
    await applyAll(file);
    assert.deepEqual(core.rulesets[0]!.bypass_actors, []);
    assert.equal((ruleset(config, "contoso-platform-config").rules as J[]).length, 4);
    assert.equal(core.accessLevel, "organization");
    assert.equal(fake.teams.get("contoso-platform")!.repos.get(config.id), "write");
    assert.deepEqual(config.policies.get("platform-prod")?.map((p) => p.name), ["main"]);
  });

  it("with approvals.entraChanges separate, platform-entra-{env} too; allowSelfApproval lets the requester approve, with a warning", async () => {
    const file = instanceFile((d) => {
      d.approvals = { ...(d.approvals as J), entraChanges: "separate", allowSelfApproval: true };
    });
    await applyAll(file);
    const config = fake.repos.get("contoso-platform-config")!;
    assert.deepEqual([...config.environments.keys()], ["platform-nonprod-plan", "platform-nonprod", "platform-entra-nonprod", "platform-prod-plan", "platform-prod", "platform-entra-prod"]);
    for (const [name, e] of config.environments) if (!name.endsWith("-plan")) assert.equal((e.protection_rules as J[])[0]!.prevent_self_review, false);
    const plan = await run("environments", false, file);
    assert.equal(plan.items.find((i) => i.kind === "approvals")?.status, "warn");
  });

  it("the platform environment (ADR-0084 section 7) has the environments platform-plan and platform, and no Entra environment even with separate", async () => {
    const file = instanceFile((d) => {
      d.approvals = { ...(d.approvals as J), entraChanges: "separate" };
      // The portal-only host: no network mode, the role convention, the name platform; the app environments keep platform-{env}.
      (d.environments as J[]).unshift({ name: "platform", kind: "prod", subscriptionId: "00000000-0000-0000-0000-00000000a000", networkModes: {}, azureNames: { convention: "role", token: "prod" } });
      (d.portal as J).hostEnvironment = "platform";
    });
    for (const phase of ["organization", "teams", "core", "config"] as const) await run(phase, true, file);
    const identities = { ...IDENTITIES, platform: IDENTITIES.prod! };
    const applied = await run("environments", true, file, identities);
    assert.deepEqual(applied.items.filter((i) => i.status === "blocked" || (i.result !== undefined && i.result !== "done")), [], formatItems(applied.items, true));
    const config = fake.repos.get("contoso-platform-config")!;
    assert.deepEqual([...config.environments.keys()], ["platform-plan", "platform", "platform-nonprod-plan", "platform-nonprod", "platform-entra-nonprod", "platform-prod-plan", "platform-prod", "platform-entra-prod"]);
    // Its federated credential subjects are `environment:platform` and `environment:platform-plan`: the variables of the identity are set on them.
    assert.ok(config.variables.get("platform")!.has("AZURE_CLIENT_ID") && config.variables.get("platform-plan")!.has("AZURE_CLIENT_ID"));
    assert.equal(config.environments.has("platform-entra-platform"), false);
    // A second run changes nothing.
    const again = await run("environments", false, file, identities);
    assert.deepEqual(again.items.filter((i) => i.status === "create" || i.status === "update" || i.status === "extra"), []);
  });

  it("with approvals.entraChanges pullRequest a platform-entra environment left from separate goes, once the ruleset asks for the review (ADR-0051)", async () => {
    const separate = instanceFile((d) => {
      d.approvals = { ...(d.approvals as J), entraChanges: "separate" };
    });
    await applyAll(separate);
    const config = fake.repos.get("contoso-platform-config")!;
    assert.ok(config.environments.has("platform-entra-prod"));
    const pullRequest = instanceFile();
    // Without the ruleset's review: blocked, nothing removed.
    const review = ruleset(config, "contoso-platform-config-review");
    const saved = review.rules;
    review.rules = (saved as J[]).filter((r) => r.type !== "pull_request");
    const blocked = await run("environments", true, pullRequest);
    assert.deepEqual(blocked.items.filter((i) => i.name.includes("platform-entra")).map((i) => i.status), ["blocked", "blocked"]);
    assert.ok(config.environments.has("platform-entra-prod"));
    assert.match(blocked.items.find((i) => i.name.includes("platform-entra"))?.detail ?? "", /^platform-entra-nonprod is left from approvals\.entraChanges separate, and contoso-platform-config-review doesn't require the platform team's review yet/);
    review.rules = saved;
    // An actor that may bypass it where nobody should (the full comparison, not only the pull request rule): blocked too.
    review.bypass_actors = [{ actor_type: "Team", actor_id: 4242, bypass_mode: "pull_request" }];
    assert.deepEqual((await run("environments", false, pullRequest)).items.filter((i) => i.name.includes("platform-entra")).map((i) => i.status), ["blocked", "blocked"]);
    review.bypass_actors = [];
    const plan = await run("environments", false, pullRequest);
    assert.deepEqual(plan.items.filter((i) => i.name.includes("platform-entra")).map((i) => `${i.status} ${i.detail ?? ""}`.split(":")[0]), ["extra remove", "extra remove"]);
    await run("environments", true, pullRequest);
    assert.deepEqual([...config.environments.keys()], ["platform-nonprod-plan", "platform-nonprod", "platform-prod-plan", "platform-prod"]);
  });

  describe("platform-config's two rulesets and approvals.allowSelfApproval (ADR-0081, amended 2026-12-05)", () => {
    const selfOn = (): string =>
      instanceFile((d) => {
        d.approvals = { ...(d.approvals as J), allowSelfApproval: true };
      });
    const configPlan = async (file: string): Promise<string[]> => (await run("config", false, file)).items.filter((i) => i.kind === "ruleset" && i.status !== "ok").map((i) => `${i.status} ${i.name.split(": ")[1]} ${i.detail?.split(":")[0] ?? ""}`);
    const platformTeamId = (): number => fake.teams.get("contoso-platform")!.id;
    const teamBypass = (): J[] => [{ actor_type: "Team", actor_id: platformTeamId(), bypass_mode: "pull_request" }];
    /** What an earlier release made: one ruleset with the review in it and no bypass. */
    const oldShape = (config: FakeRepo): void => {
      config.rulesets = [{ id: 7, ...platformConfigRuleset("contoso", ACTIONS_APP, false) }];
      config.trail = [];
    };
    const protectedAlways = (config: FakeRepo): void => {
      assert.ok(config.trail.length > 0);
      assert.deepEqual(config.trail.filter((t) => t.reviews < 1 || !t.held), [], JSON.stringify(config.trail));
    };

    it("without allowSelfApproval nobody bypasses: the review ruleset holds the review, the other one the pull request, the check and the branch", async () => {
      const file = instanceFile();
      await applyAll(file);
      const config = fake.repos.get("contoso-platform-config")!;
      const review = ruleset(config, "contoso-platform-config-review");
      const main = ruleset(config, "contoso-platform-config");
      assert.deepEqual(review.bypass_actors, []);
      assert.deepEqual(main.bypass_actors, []);
      assert.equal(reviews(review), 1);
      assert.equal(reviews(main), 0);
      assert.deepEqual((review.rules as J[]).map((r) => r.type), ["pull_request"]);
      assert.deepEqual((review.rules as J[])[0], {
        type: "pull_request",
        parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: true, require_last_push_approval: true, required_review_thread_resolution: false },
      });
      assert.deepEqual((main.rules as J[]).map((r) => r.type), ["deletion", "non_fast_forward", "pull_request", "required_status_checks"]);
      assert.deepEqual(review.conditions, main.conditions);
      assert.deepEqual((review.conditions as J).ref_name, { include: ["~DEFAULT_BRANCH"], exclude: [] });
      assert.equal((await run("config", false, file)).items.find((i) => i.kind === "approvals"), undefined);
      assert.deepEqual(snapshot(config), { reviews: 1, held: true });
    });

    it("with allowSelfApproval the platform team may skip the review for pull requests, and only that, with a warn row", async () => {
      const file = selfOn();
      await applyAll(file);
      const config = fake.repos.get("contoso-platform-config")!;
      const review = ruleset(config, "contoso-platform-config-review");
      const main = ruleset(config, "contoso-platform-config");
      // The team's own ID, for pull requests only: a Team actor, never the organisation's owners.
      assert.deepEqual(review.bypass_actors, [{ actor_type: "Team", actor_id: platformTeamId(), bypass_mode: "pull_request" }]);
      assert.deepEqual({ ...review, id: undefined }, { ...platformConfigReviewRuleset("contoso", platformTeamId()), id: undefined });
      assert.ok(!JSON.stringify(review.bypass_actors).includes("OrganizationAdmin"));
      // The pull request, the check and the branch's protection sit in the ruleset with no bypass list at all.
      assert.deepEqual(main.bypass_actors, []);
      assert.equal(reviews(main), 0);
      for (const t of ["pull_request", "required_status_checks", "deletion", "non_fast_forward"]) assert.ok((main.rules as J[]).some((r) => r.type === t), t);
      assert.deepEqual((review.rules as J[]).map((r) => r.type), ["pull_request"]);
      // A second run changes nothing, and says so in a warn row.
      fake.calls = [];
      const again = await run("config", false, file);
      assert.deepEqual(fake.writes(), []);
      const warn = again.items.find((i) => i.kind === "approvals");
      assert.equal(warn?.status, "warn");
      assert.equal(warn?.detail, "members of the platform team may merge any pull request into contoso-platform-config's default branch without a review: their own, another person's or the portal's, but only as a pull request (Verify in sandbox: GH-32): only for an instance one person runs alone");
      assert.deepEqual(again.items.filter((i) => i.kind === "ruleset").map((i) => i.status), ["ok", "ok"]);
    });

    it("turning allowSelfApproval on and off changes the review ruleset's bypass list and nothing else", async () => {
      const off = instanceFile();
      const on = selfOn();
      await applyAll(off);
      const config = fake.repos.get("contoso-platform-config")!;
      config.trail = []; // a new repository has no protection before its first ruleset; from here on there is always some
      assert.deepEqual(await configPlan(on), ["update contoso-platform-config-review bypass_actors differ"]);
      fake.calls = [];
      await run("config", true, on);
      assert.deepEqual(fake.writes().map((c) => `${c.method} ${c.path.replace(/\d+$/, "{id}")}`).filter((w) => w.includes("rulesets")), [`PUT /repos/${ORG}/contoso-platform-config/rulesets/{id}`]);
      assert.deepEqual(ruleset(config, "contoso-platform-config-review").bypass_actors, teamBypass());
      assert.deepEqual(await configPlan(on), []);
      // And off again: the bypass goes, so nobody merges without a review.
      assert.deepEqual(await configPlan(off), ["update contoso-platform-config-review bypass_actors differ"]);
      await run("config", true, off);
      assert.deepEqual(ruleset(config, "contoso-platform-config-review").bypass_actors, []);
      assert.deepEqual(await configPlan(off), []);
      protectedAlways(config);
    });

    it("drift of a bypass list is found and put back: the team's ID, a wider mode, another actor, an owners' bypass, a bypass on the other ruleset", async () => {
      const on = selfOn();
      await applyAll(on);
      const config = fake.repos.get("contoso-platform-config")!;
      const stale = ["update contoso-platform-config-review bypass_actors differ"];
      const review = (): J => ruleset(config, "contoso-platform-config-review");
      // The team's ID matters now: a bypass for another team (or the team made again, with a new ID) is drift.
      review().bypass_actors = [{ actor_type: "Team", actor_id: 4242, bypass_mode: "pull_request" }];
      assert.deepEqual(await configPlan(on), stale);
      // A wider mode would let a member push straight to the branch; an absent mode is GitHub's default, always.
      review().bypass_actors = [{ actor_type: "Team", actor_id: platformTeamId(), bypass_mode: "always" }];
      assert.deepEqual(await configPlan(on), stale);
      review().bypass_actors = [{ actor_type: "Team", actor_id: platformTeamId() }];
      assert.deepEqual(await configPlan(on), stale);
      // Another actor next to the team's, and the organisation's owners (the first design) instead of the team.
      review().bypass_actors = [...teamBypass(), { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" }];
      assert.deepEqual(await configPlan(on), stale);
      review().bypass_actors = [{ actor_type: "OrganizationAdmin", actor_id: 1, bypass_mode: "pull_request" }];
      assert.deepEqual(await configPlan(on), stale);
      // A bypass on the ruleset that must have none (the pull request, the check, the branch's protection).
      review().bypass_actors = teamBypass();
      ruleset(config, "contoso-platform-config").bypass_actors = teamBypass();
      assert.deepEqual(await configPlan(on), ["update contoso-platform-config bypass_actors differ"]);
      config.trail = [];
      await run("config", true, on);
      assert.deepEqual(ruleset(config, "contoso-platform-config").bypass_actors, []);
      assert.deepEqual(review().bypass_actors, teamBypass());
      assert.deepEqual(await configPlan(on), []);
      // The review itself drifting (a lower count, no code owners) is put back too.
      review().rules = [{ type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: true, required_review_thread_resolution: false } }];
      assert.deepEqual(await configPlan(on), ["update contoso-platform-config-review rules differ"]);
    });

    it("an absent bypass list is unknown, never none: a warn row, and the old ruleset keeps the review itself", async () => {
      const off = instanceFile();
      await applyAll(off);
      const config = fake.repos.get("contoso-platform-config")!;
      // GitHub's REST documentation: the property is returned only to a reader with write access to the ruleset.
      delete ruleset(config, "contoso-platform-config-review").bypass_actors;
      const plan = await run("config", false, off);
      const rows = plan.items.filter((i) => i.kind === "ruleset");
      assert.equal(rows[0]!.status, "warn");
      assert.match(rows[0]!.detail ?? "", /^its bypass list wasn't returned \(GitHub returns it only to a reader with write access to the ruleset\), so whether anyone may bypass it is unknown; Verify in sandbox: GH-32: /);
      // Not "in place and matching": until it can be read, the pull request ruleset asks for the review too.
      assert.equal(rows[1]!.status, "update");
      assert.match(rows[1]!.detail ?? "", /asks for the review itself until contoso-platform-config-review is in place/);
      // The same for the core tags' ruleset, and no `ok` row for either.
      delete ruleset(fake.repos.get("contoso-core")!, "contoso-core-tags").bypass_actors;
      const core = await run("core", false, off);
      assert.equal(core.items.find((i) => i.kind === "ruleset")?.status, "warn");
      // With a differing rule too, it is an update that says the list is unknown as well.
      ruleset(fake.repos.get("contoso-core")!, "contoso-core-tags").rules = [{ type: "deletion" }];
      assert.match((await run("core", false, off)).items.find((i) => i.kind === "ruleset")?.detail ?? "", /^rules differ: .*; its bypass list wasn't returned/);
    });

    it("an instance made with one ruleset converges by create then update, and the default branch never loses its review", async () => {
      const file = selfOn();
      await applyAll(file);
      const config = fake.repos.get("contoso-platform-config")!;
      oldShape(config);
      assert.equal(snapshot(config).reviews, 1);
      fake.calls = [];
      // The plan shows both steps, the new ruleset first.
      assert.deepEqual(await configPlan(file), ["create contoso-platform-config-review the default branch", "update contoso-platform-config rules differ"]);
      assert.deepEqual(fake.writes(), []);
      const b = await run("config", true, file);
      assert.deepEqual(b.items.filter((i) => i.kind === "ruleset").map((i) => `${i.status} ${i.result}`), ["create done", "update done"]);
      assert.deepEqual(
        fake.writes().filter((c) => c.path.includes("/rulesets")).map((c) => `${c.method} ${c.path.replace(/\d+$/, "{id}")}`),
        [`POST /repos/${ORG}/contoso-platform-config/rulesets`, `PUT /repos/${ORG}/contoso-platform-config/rulesets/{id}`],
      );
      // After each of the two writes the branch asks for a review, and a no-bypass ruleset holds the rest.
      assert.deepEqual(config.trail, [{ reviews: 1, held: true }, { reviews: 1, held: true }]);
      assert.deepEqual(config.rulesets.map((r) => r.name), ["contoso-platform-config", "contoso-platform-config-review"]);
      assert.equal(reviews(ruleset(config, "contoso-platform-config")), 0);
      assert.deepEqual(ruleset(config, "contoso-platform-config-review").bypass_actors, teamBypass());
      assert.deepEqual(await configPlan(file), []);
    });

    describe("fails closed: the old ruleset keeps the review until the review ruleset is in place", () => {
      it("a new repository whose review ruleset can't be created ends with one ruleset nobody bypasses: pull request with a review, check, no deletion, no force push", async () => {
        const file = selfOn();
        for (const p of ["organization", "teams"] as const) await run(p, true, file);
        fake.failReview = "create";
        const b = await run("config", true, file);
        const rows = b.items.filter((i) => i.kind === "ruleset");
        assert.match(rows[0]!.result ?? "", /HTTP 422/);
        assert.equal(rows[1]!.status, "create");
        assert.equal(rows[1]!.result, "done");
        assert.match(rows[1]!.detail ?? "", /asks for the review itself until contoso-platform-config-review is in place/);
        const config = fake.repos.get("contoso-platform-config")!;
        assert.deepEqual(config.rulesets.map((r) => r.name), ["contoso-platform-config"]);
        const { id: _i, ...main } = config.rulesets[0]!;
        assert.deepEqual(main, platformConfigRuleset("contoso", ACTIONS_APP, false));
        assert.deepEqual(main.bypass_actors, []);
        assert.equal(reviews(main), 1);
        assert.deepEqual(snapshot(config), { reviews: 1, held: true });
        // And once the review ruleset can be made, the next run makes it and only then lowers the old one's count.
        fake.failReview = null;
        config.trail = [];
        await run("config", true, file);
        assert.deepEqual(config.rulesets.map((r) => r.name), ["contoso-platform-config", "contoso-platform-config-review"]);
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 0);
        assert.deepEqual(config.trail, [{ reviews: 1, held: true }, { reviews: 1, held: true }]);
      });

      it("an old one-ruleset instance whose review ruleset can't be created is left as it is", async () => {
        const file = instanceFile();
        await applyAll(file);
        const config = fake.repos.get("contoso-platform-config")!;
        oldShape(config);
        fake.failReview = "create";
        fake.calls = [];
        const b = await run("config", true, file);
        const rows = b.items.filter((i) => i.kind === "ruleset");
        assert.match(rows[0]!.result ?? "", /HTTP 422/);
        assert.equal(rows[1]!.status, "ok");
        assert.deepEqual(fake.writes().filter((c) => c.path.includes("/rulesets")).map((c) => c.method), ["POST"]);
        assert.equal(reviews(config.rulesets[0]!), 1);
        assert.deepEqual(config.trail, []);
        assert.deepEqual(snapshot(config), { reviews: 1, held: true });
      });

      it("a review ruleset whose update fails while the old shape is in place leaves the old ruleset alone", async () => {
        const file = selfOn();
        await applyAll(file);
        const config = fake.repos.get("contoso-platform-config")!;
        oldShape(config);
        // A review ruleset from an earlier run, without the bypass the setting now asks for.
        config.rulesets.push({ id: 8, ...platformConfigReviewRuleset("contoso") });
        fake.failReview = "update";
        fake.calls = [];
        const b = await run("config", true, file);
        const rows = b.items.filter((i) => i.kind === "ruleset");
        assert.equal(rows[0]!.status, "update");
        assert.match(rows[0]!.result ?? "", /HTTP 422/);
        assert.equal(rows[1]!.status, "ok");
        assert.deepEqual(fake.writes().filter((c) => c.path.includes("/rulesets")).map((c) => c.method), ["PUT"]);
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 1);
        assert.deepEqual(config.trail, []);
        assert.deepEqual(snapshot(config), { reviews: 1, held: true });
      });

      it("a review ruleset deleted later that can't be recreated puts the review back into the old ruleset, and a later run heals both", async () => {
        const file = instanceFile();
        await applyAll(file);
        const config = fake.repos.get("contoso-platform-config")!;
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 0);
        config.rulesets = config.rulesets.filter((r) => r.name !== "contoso-platform-config-review");
        config.trail = [];
        // The plan assumes the review ruleset gets made: nothing to change in the old one.
        assert.deepEqual(await configPlan(file), ["create contoso-platform-config-review the default branch"]);
        fake.failReview = "create";
        const failed = await run("config", true, file);
        const rows = failed.items.filter((i) => i.kind === "ruleset");
        assert.match(rows[0]!.result ?? "", /HTTP 422/);
        assert.equal(rows[1]!.status, "update");
        assert.equal(rows[1]!.result, "done");
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 1);
        protectedAlways(config);
        // The review ruleset can be made again: create, then the old one's count goes to 0.
        fake.failReview = null;
        config.trail = [];
        await run("config", true, file);
        assert.deepEqual(config.rulesets.map((r) => r.name), ["contoso-platform-config", "contoso-platform-config-review"]);
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 0);
        assert.deepEqual(config.trail, [{ reviews: 1, held: true }, { reviews: 1, held: true }]);
        assert.deepEqual(await configPlan(file), []);
      });

      it("a review ruleset that exists but no longer matches (its review gone) puts the review back into the old ruleset when it can't be put right", async () => {
        const file = instanceFile();
        await applyAll(file);
        const config = fake.repos.get("contoso-platform-config")!;
        ruleset(config, "contoso-platform-config-review").rules = [{ type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: true, require_last_push_approval: true, required_review_thread_resolution: false } }];
        config.trail = [];
        fake.failReview = "update";
        await run("config", true, file);
        assert.equal(reviews(ruleset(config, "contoso-platform-config")), 1);
        protectedAlways(config);
      });
    });

    it("with allowSelfApproval before the team exists, the review ruleset has no bypass and a warn row says to run the teams phase", async () => {
      const file = selfOn();
      await run("organization", true, file);
      const first = await run("config", true, file);
      const config = fake.repos.get("contoso-platform-config")!;
      assert.deepEqual(ruleset(config, "contoso-platform-config-review").bypass_actors, []);
      assert.equal(reviews(ruleset(config, "contoso-platform-config-review")), 1);
      const warn = first.items.find((i) => i.kind === "approvals");
      assert.equal(warn?.status, "warn");
      assert.equal(warn?.detail, "the team contoso-platform doesn't exist yet: run the phase teams first; until then contoso-platform-config-review has no bypass and the review is required of everyone");
      assert.ok(first.items.filter((i) => i.kind === "ruleset").every((i) => i.status === "create" && i.result === "done"));
      assert.deepEqual(snapshot(config), { reviews: 1, held: true });
      // Once the team exists, the next run puts its ID in.
      await run("teams", true, file);
      assert.deepEqual(await configPlan(file), ["update contoso-platform-config-review bypass_actors differ"]);
      await run("config", true, file);
      assert.deepEqual(ruleset(config, "contoso-platform-config-review").bypass_actors, teamBypass());
    });

    it("the platform team needs one member with allowSelfApproval, two without", async () => {
      const one = await run("teams", true, selfOn());
      assert.equal(row(one, "members")?.status, "ok");
      assert.match(row(one, "members")?.detail ?? "", /^1 member, kept on GitHub; one is enough with approvals\.allowSelfApproval, because the team's members may merge pull requests without a review \(/);
      fake.teams.get("contoso-platform")!.members = [];
      assert.match(row(await run("teams", false, selfOn()), "members")?.detail ?? "", /^0 members: the team's members may merge without a review \(approvals\.allowSelfApproval\), so add yourself or the platform team's people/);
      fake.teams.get("contoso-platform")!.members = [ME];
      assert.match(row(await run("teams", false), "members")?.detail ?? "", /^1 member: a change needs a reviewer other than its author/);
      fake.teams.get("contoso-platform")!.members = [ME, "reviewer-two"];
      assert.match(row(await run("teams", false, selfOn()), "members")?.detail ?? "", /^2 members, kept on GitHub \(/);
    });
  });

  describe("core's two tag rulesets (ADR-0081, amended 2026-12-05)", () => {
    const CORE = "contoso-core";
    const TAGS = "contoso-core-tags";
    const CREATION = "contoso-core-tag-creation";
    const core = (): FakeRepo => fake.repos.get(CORE)!;
    /** The rows of the phase core that are rulesets, as `status name-after-the-colon`. */
    const rulesetRows = (b: GithubBootstrap): string[] => b.items.filter((i) => i.kind === "ruleset").map((i) => `${i.status} ${i.name.split(": ")[1]}`);
    const rulesetWrites = (): string[] => fake.writes().filter((c) => c.path.includes("/rulesets")).map((c) => `${c.method} ${c.path.replace(/\d+$/, "{id}")}`);
    /** The stored rulesets without their IDs, by name. */
    const stored = (r: FakeRepo): Record<string, J> => Object.fromEntries(r.rulesets.map(({ id: _i, ...x }) => [String(x.name), x]));
    const ready = async (file = instanceFile()): Promise<string> => {
      for (const p of ["organization", "teams", "core"] as const) await run(p, true, file);
      return file;
    };

    it("the rulesets as built: the tags' has no bypass and no creation rule, the creation one's bypass is the organisation's owners, always", () => {
      assert.deepEqual(coreTagsRuleset("contoso"), {
        name: TAGS,
        target: "tag",
        enforcement: "active",
        conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
        bypass_actors: [],
        rules: [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "update" }],
      });
      assert.deepEqual(coreTagCreationRuleset("contoso"), {
        name: CREATION,
        target: "tag",
        enforcement: "active",
        conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
        bypass_actors: [{ actor_type: "OrganizationAdmin", actor_id: 1, bypass_mode: "always" }],
        rules: [{ type: "creation" }],
      });
      // GitHub's REST documentation: pull_request is only for branch rulesets; always keeps the bypass audit entry (exempt doesn't).
      assert.equal(ORGANIZATION_ADMIN_BYPASS.bypass_mode, "always");
      // Every tag, not refs/tags/v*: GitHub's fnmatch has `*` stop at a slash (`qa/*` doesn't match `qa/foo/bar`), so v* leaves
      // v0/x out. Core holds release tags only, so no tag needs to stay outside either ruleset.
      for (const r of [coreTagsRuleset("contoso"), coreTagCreationRuleset("contoso")]) assert.deepEqual(r.conditions.ref_name, { include: ["~ALL"], exclude: [] });
      // Creation lives only in the ruleset with a bypass, and the one with none holds no creation rule.
      assert.ok(!coreTagsRuleset("contoso").rules.some((r) => r.type === "creation"));
      assert.deepEqual(coreTagCreationRuleset("contoso").rules.map((r) => r.type), ["creation"]);
    });

    it("an initial setup makes both rulesets after the repository and writes no tag, no ref and no git object", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams"] as const) await run(p, true, file);
      fake.calls = [];
      const b = await run("core", true, file);
      assert.deepEqual(rulesetRows(b), [`create ${TAGS}`, `create ${CREATION}`]);
      assert.ok(b.items.filter((i) => i.kind === "ruleset").every((i) => i.result === "done"));
      assert.equal(exitCode(b.items), 0);
      assert.deepEqual(Object.keys(stored(core())), [TAGS, CREATION]);
      assert.deepEqual(stored(core())[TAGS], coreTagsRuleset("contoso"));
      assert.deepEqual(stored(core())[CREATION], coreTagCreationRuleset("contoso"));
      // The repository first, then the two rulesets, the immutability's first; nothing writes a tag or a ref (instance.sh core pushes).
      const writes = fake.writes().map((c) => `${c.method} ${c.path.replace(/\d+$/, "{id}")}`);
      assert.ok(writes.indexOf(`POST /orgs/${ORG}/repos`) < writes.indexOf(`POST /repos/${ORG}/${CORE}/rulesets`));
      assert.deepEqual(rulesetWrites(), [`POST /repos/${ORG}/${CORE}/rulesets`, `POST /repos/${ORG}/${CORE}/rulesets`]);
      assert.deepEqual(fake.writes().filter((c) => c.method === "POST" && c.path.endsWith("/rulesets")).map((c) => c.body?.name), [TAGS, CREATION]);
      assert.ok(fake.writes().every((c) => !c.path.includes("/git/") && !c.path.includes("/tags") && !c.path.includes("/releases")));
      assert.deepEqual(b.result.core?.tags, []);
    });

    it("an instance with only core-tags converges with one create and no other write; core-tags is not touched", async () => {
      const file = await ready();
      const before = structuredClone(stored(core())[TAGS]);
      core().rulesets = core().rulesets.filter((r) => r.name === TAGS); // what the earlier release made
      fake.calls = [];
      const plan = await run("core", false, file);
      assert.deepEqual(plan.items.filter((i) => i.status !== "ok").map((i) => `${i.status} ${i.kind} ${i.name.split(": ")[1]}`), [`create ruleset ${CREATION}`]);
      assert.deepEqual(fake.writes().filter((c) => c.path.includes("/rulesets")), []);
      fake.calls = [];
      const b = await run("core", true, file);
      assert.deepEqual(rulesetRows(b), [`ok ${TAGS}`, `create ${CREATION}`]);
      assert.equal(exitCode(b.items), 0);
      assert.deepEqual(fake.writes().map((c) => `${c.method} ${c.path}`), [`POST /repos/${ORG}/${CORE}/rulesets`]);
      assert.equal(fake.writes()[0]!.body?.name, CREATION);
      assert.deepEqual(stored(core())[TAGS], before);
      assert.deepEqual(stored(core())[CREATION], coreTagCreationRuleset("contoso"));
    });

    it("an instance made before 2026-12-05 (core-tags on refs/tags/v*) converges with an update that widens it to every tag, one create, and nothing else", async () => {
      const file = await ready();
      const old = { id: 7, ...coreTagsRuleset("contoso"), conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } } };
      core().rulesets = [old];
      fake.calls = [];
      const plan = await run("core", false, file);
      assert.deepEqual(plan.items.filter((i) => i.status !== "ok").map((i) => `${i.status} ${i.kind} ${i.name.split(": ")[1]} ${i.detail?.split(":")[0] ?? ""}`), [`update ruleset ${TAGS} conditions differ`, `create ruleset ${CREATION} every tag`]);
      assert.deepEqual(fake.writes(), []);
      const b = await run("core", true, file);
      assert.equal(exitCode(b.items), 0);
      assert.deepEqual(rulesetWrites(), [`PUT /repos/${ORG}/${CORE}/rulesets/{id}`, `POST /repos/${ORG}/${CORE}/rulesets`]);
      assert.deepEqual(stored(core())[TAGS], coreTagsRuleset("contoso"));
      assert.deepEqual(stored(core())[CREATION], coreTagCreationRuleset("contoso"));
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`ok ${TAGS}`, `ok ${CREATION}`]);
    });

    it("a repeated apply writes nothing", async () => {
      const file = instanceFile();
      await applyAll(file);
      fake.calls = [];
      const again = await run("core", true, file);
      assert.deepEqual(rulesetRows(again), [`ok ${TAGS}`, `ok ${CREATION}`]);
      assert.deepEqual(fake.writes(), []);
      assert.equal(exitCode(again.items), 0);
    });

    it("a failed write of the creation ruleset leaves core-tags as it is, reports the failure and fails the phase, so instance.sh pushes no tag", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams"] as const) await run(p, true, file);
      fake.failCreation = "create";
      const b = await run("core", true, file);
      const [tags, creation] = b.items.filter((i) => i.kind === "ruleset");
      assert.equal(tags!.result, "done");
      assert.equal(creation!.status, "create");
      assert.match(creation!.result ?? "", /HTTP 422/);
      // instance.sh core pushes only when this exit code is 0 (its tests: a failed phase core pushes nothing).
      assert.equal(exitCode(b.items), 1);
      assert.deepEqual(Object.keys(stored(core())), [TAGS]);
      assert.deepEqual(stored(core())[TAGS], coreTagsRuleset("contoso"));
      assert.ok(fake.writes().every((c) => !c.path.includes("/git/") && !c.path.includes("/tags")));
      // The next run, with the write working, makes only the creation ruleset, and the phase is clean.
      fake.failCreation = null;
      fake.calls = [];
      const next = await run("core", true, file);
      assert.deepEqual(rulesetRows(next), [`ok ${TAGS}`, `create ${CREATION}`]);
      assert.equal(exitCode(next.items), 0);
      assert.deepEqual(rulesetWrites(), [`POST /repos/${ORG}/${CORE}/rulesets`]);
    });

    it("a failed write of core-tags while the creation ruleset's works: the failure is reported, nothing is pushed, the next run makes the other", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams"] as const) await run(p, true, file);
      fake.failTags = "create";
      const b = await run("core", true, file);
      const [tags, creation] = b.items.filter((i) => i.kind === "ruleset");
      assert.match(tags!.result ?? "", /HTTP 422/);
      assert.equal(creation!.result, "done");
      assert.equal(exitCode(b.items), 1); // instance.sh core pushes only on 0
      assert.deepEqual(Object.keys(stored(core())), [CREATION]);
      assert.ok(fake.writes().every((c) => !c.path.includes("/git/") && !c.path.includes("/tags")));
      fake.failTags = null;
      fake.calls = [];
      const next = await run("core", true, file);
      assert.deepEqual(rulesetRows(next), [`create ${TAGS}`, `ok ${CREATION}`]);
      assert.equal(exitCode(next.items), 0);
      assert.deepEqual(rulesetWrites(), [`POST /repos/${ORG}/${CORE}/rulesets`]);
      // And an update of an old core-tags that fails leaves it as it was, narrower but whole.
      core().rulesets = [{ id: 7, ...coreTagsRuleset("contoso"), conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } } }, ...core().rulesets.filter((r) => r.name === CREATION)];
      fake.failTags = "update";
      const failed = await run("core", true, file);
      assert.match(failed.items.find((i) => i.name.endsWith(TAGS))!.result ?? "", /HTTP 422/);
      assert.equal(exitCode(failed.items), 1);
      assert.deepEqual((ruleset(core(), TAGS).conditions as J).ref_name, { include: ["refs/tags/v*"], exclude: [] });
    });

    it("fails closed on what GitHub stored: a dropped creation rule, a narrowed condition, a dropped bypass: a failed row, exit 1, not in place", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams"] as const) await run(p, true, file);
      // The creation rule dropped from what GitHub stores (and answers).
      fake.storeAs = (body) => (String(body.name).endsWith("-core-tag-creation") ? { ...body, rules: [] } : body);
      const dropped = await run("core", true, file);
      const creation = dropped.items.find((i) => i.name.endsWith(CREATION))!;
      assert.equal(creation.status, "create");
      assert.match(creation.result ?? "", /^GitHub stored contoso-core-tag-creation differently from what was sent \(rules differ in its answer\): treat it as not in place/);
      assert.equal(dropped.items.find((i) => i.name.endsWith(TAGS))!.result, "done");
      assert.equal(exitCode(dropped.items), 1);
      // The next run sees the stored ruleset without its rule, and a PUT that GitHub narrows again fails too (a condition).
      fake.storeAs = (body) => (String(body.name).endsWith("-core-tag-creation") ? { ...body, conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } } } : body);
      const narrowed = await run("core", true, file);
      const again = narrowed.items.find((i) => i.name.endsWith(CREATION))!;
      assert.equal(again.status, "update");
      assert.match(again.result ?? "", /\(conditions differ in its answer\)/);
      assert.equal(exitCode(narrowed.items), 1);
      // A bypass actor dropped from the answer: the answer holds a list, and it differs.
      fake.storeAs = (body) => (String(body.name).endsWith("-core-tag-creation") ? { ...body, bypass_actors: [] } : body);
      const noBypass = await run("core", true, file);
      assert.match(noBypass.items.find((i) => i.name.endsWith(CREATION))!.result ?? "", /\(bypass_actors differ in its answer\)/);
      assert.equal(exitCode(noBypass.items), 1);
      // What GitHub stores as sent is a clean run again.
      fake.storeAs = null;
      const ok = await run("core", true, file);
      assert.equal(exitCode(ok.items), 0);
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`ok ${TAGS}`, `ok ${CREATION}`]);
    });

    it("the same check holds for platform-config's rulesets: a review GitHub doesn't store fails the row, and the other ruleset keeps the review itself", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams"] as const) await run(p, true, file);
      fake.storeAs = (body) => (String(body.name).endsWith("-review") ? { ...body, rules: [] } : body);
      const b = await run("config", true, file);
      const [review, main] = b.items.filter((i) => i.kind === "ruleset");
      assert.match(review!.result ?? "", /^GitHub stored contoso-platform-config-review differently from what was sent \(rules differ in its answer\)/);
      // The review ruleset isn't taken as placed, so the pull request ruleset asks for the review itself (fail closed, #137).
      assert.match(main!.detail ?? "", /asks for the review itself until contoso-platform-config-review is in place/);
      assert.equal(main!.result, "done");
      assert.equal(exitCode(b.items), 1);
      const config = fake.repos.get("contoso-platform-config")!;
      assert.equal(reviews(ruleset(config, "contoso-platform-config")), 1);
    });

    it("a creation ruleset that exists but can't be put right (disabled, then an update that fails) fails the phase too", async () => {
      const file = instanceFile();
      await applyAll(file);
      const tagsBefore = structuredClone(stored(core())[TAGS]);
      ruleset(core(), CREATION).enforcement = "disabled";
      fake.failCreation = "update";
      const b = await run("core", true, file);
      const creation = b.items.find((i) => i.kind === "ruleset" && i.name.endsWith(CREATION))!;
      assert.equal(creation.status, "update");
      assert.match(creation.detail ?? "", /^enforcement differ/);
      assert.match(creation.result ?? "", /HTTP 422/);
      assert.equal(exitCode(b.items), 1);
      assert.deepEqual(stored(core())[TAGS], tagsBefore);
      fake.failCreation = null;
      assert.equal(exitCode((await run("core", true, file)).items), 0);
      assert.equal(ruleset(core(), CREATION).enforcement, "active");
    });

    it("drift of the creation ruleset's bypass list: an extra actor, a wrong mode, another type, an empty list; put back by one update", async () => {
      const file = instanceFile();
      await applyAll(file);
      const owners = { ...ORGANIZATION_ADMIN_BYPASS };
      const creation = (): J => ruleset(core(), CREATION);
      const rows = async (): Promise<string[]> => rulesetRows(await run("core", false, file));
      const stale = [`ok ${TAGS}`, `update ${CREATION}`];
      for (const list of [
        [owners, { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }], // an extra actor
        [owners, { actor_type: "Team", actor_id: 4242, bypass_mode: "always" }],
        [{ ...owners, bypass_mode: "exempt" }], // no rules run for the actor, no audit entry
        [{ ...owners, bypass_mode: "pull_request" }], // a branch ruleset's mode
        [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }], // another type instead of the owners
        [], // nobody may bypass: the owner's own tag push would be refused
      ]) {
        creation().bypass_actors = list;
        assert.deepEqual(await rows(), stale, JSON.stringify(list));
        assert.match((await run("core", false, file)).items.find((i) => i.name.endsWith(CREATION))?.detail ?? "", /^bypass_actors differ/);
      }
      // An absent mode is GitHub's default, always: the same as the desired one.
      creation().bypass_actors = [{ actor_type: "OrganizationAdmin", actor_id: 1 }];
      assert.deepEqual(await rows(), [`ok ${TAGS}`, `ok ${CREATION}`]);
      // actor_id is ignored for OrganizationAdmin (GitHub's documentation): whatever the answer holds there is no drift.
      for (const id of [null, 0, 5, undefined]) {
        creation().bypass_actors = [{ actor_type: "OrganizationAdmin", ...(id === undefined ? {} : { actor_id: id }), bypass_mode: "always" }];
        assert.deepEqual(await rows(), [`ok ${TAGS}`, `ok ${CREATION}`], String(id));
      }
      creation().bypass_actors = [owners, { actor_type: "Integration", actor_id: 9, bypass_mode: "always" }];
      fake.calls = [];
      const fixed = await run("core", true, file);
      assert.equal(exitCode(fixed.items), 0);
      assert.deepEqual(rulesetWrites(), [`PUT /repos/${ORG}/${CORE}/rulesets/{id}`]);
      assert.deepEqual(creation().bypass_actors, [owners]);
      assert.deepEqual(await rows(), [`ok ${TAGS}`, `ok ${CREATION}`]);
    });

    it("an absent bypass list of the creation ruleset is unknown, never ok: a warn row that names GH-33, and no write", async () => {
      const file = instanceFile();
      await applyAll(file);
      // GitHub's REST documentation: bypass_actors is returned only to a reader with write access to the ruleset.
      delete ruleset(core(), CREATION).bypass_actors;
      fake.calls = [];
      const b = await run("core", true, file);
      const row = b.items.find((i) => i.name.endsWith(CREATION))!;
      assert.equal(row.status, "warn");
      assert.match(row.detail ?? "", /^its bypass list wasn't returned \(GitHub returns it only to a reader with write access to the ruleset\), so whether anyone may bypass it is unknown; Verify in sandbox: GH-33: /);
      assert.deepEqual(fake.writes(), []);
      assert.equal(exitCode(b.items), 0);
      // With a rule that differs too, it is an update, and says the list is unknown as well.
      ruleset(core(), CREATION).rules = [];
      const upd = (await run("core", false, file)).items.find((i) => i.name.endsWith(CREATION))!;
      assert.equal(upd.status, "update");
      assert.match(upd.detail ?? "", /^rules differ: .*; its bypass list wasn't returned/);
    });

    it("drift of the other parts is found: disabled, another ref pattern, no creation rule; and a bypass on core-tags still is too", async () => {
      const file = instanceFile();
      await applyAll(file);
      const detail = async (): Promise<string> => (await run("core", false, file)).items.find((i) => i.name.endsWith(CREATION))?.detail ?? "";
      ruleset(core(), CREATION).enforcement = "evaluate";
      assert.match(await detail(), /^enforcement differ/);
      ruleset(core(), CREATION).enforcement = "active";
      ruleset(core(), CREATION).conditions = { ref_name: { include: ["refs/tags/release-*"], exclude: [] } };
      assert.match(await detail(), /^conditions differ/);
      // The old pattern leaves a tag with a slash out: drift; an exclude is drift as well.
      ruleset(core(), CREATION).conditions = { ref_name: { include: ["refs/tags/v*"], exclude: [] } };
      assert.match(await detail(), /^conditions differ/);
      ruleset(core(), CREATION).conditions = { ref_name: { include: ["~ALL"], exclude: ["refs/tags/v0/*"] } };
      assert.match(await detail(), /^conditions differ/);
      ruleset(core(), CREATION).conditions = coreTagCreationRuleset("contoso").conditions;
      ruleset(core(), CREATION).rules = [{ type: "deletion" }];
      assert.match(await detail(), /^rules differ/);
      ruleset(core(), CREATION).rules = [{ type: "creation" }];
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`ok ${TAGS}`, `ok ${CREATION}`]);
      // The owners' bypass is allowed on the creation ruleset only: on core-tags it is drift, so an owner can't update or delete a tag.
      ruleset(core(), TAGS).bypass_actors = [{ ...ORGANIZATION_ADMIN_BYPASS }];
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`update ${TAGS}`, `ok ${CREATION}`]);
      await run("core", true, file);
      assert.deepEqual(ruleset(core(), TAGS).bypass_actors, []);
      // core-tags on the old pattern, or with an exclude, leaves tags out of the immutability: drift too.
      ruleset(core(), TAGS).conditions = { ref_name: { include: ["refs/tags/v*", "refs/tags/v*/**/*"], exclude: [] } };
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`update ${TAGS}`, `ok ${CREATION}`]);
      ruleset(core(), TAGS).conditions = { ref_name: { include: ["~ALL"], exclude: ["refs/tags/v0/*"] } };
      assert.deepEqual(rulesetRows(await run("core", false, file)), [`update ${TAGS}`, `ok ${CREATION}`]);
    });

    it("a core repository without the instance's mark blocks both rulesets and writes nothing", async () => {
      const file = instanceFile();
      await applyAll(file);
      core().props.delete("saf-instance");
      fake.calls = [];
      const blocked = await run("core", true, file);
      assert.ok(blocked.items.filter((i) => i.kind === "ruleset").every((i) => i.status === "blocked"));
      assert.equal(exitCode(blocked.items), 1);
      assert.deepEqual(fake.writes(), []);
    });
  });

  describe("the organisation's base permission (ADR-0081 section 10, amended 2026-12-05)", () => {
    const permissionRow = async (apply: boolean): Promise<{ status: string; detail: string; exit: number }> => {
      const b = await run("organization", apply);
      const r = row(b, "base-permission")!;
      return { status: r.status, detail: r.detail ?? "", exit: exitCode(b.items) };
    };
    const noOrgWrite = (): void => assert.deepEqual(fake.writes().filter((c) => c.path === `/orgs/${ORG}`), []);

    it("read and none are ok: nobody gets write from them", async () => {
      fake.basePermission = "read";
      const read = await permissionRow(false);
      assert.deepEqual([read.status, read.exit], ["ok", 0]);
      assert.match(read.detail, /^read: members may read the instance's repositories, and nobody gets write from it$/);
      fake.basePermission = "none";
      const none = await permissionRow(false);
      assert.deepEqual([none.status, none.exit], ["ok", 0]);
      assert.match(none.detail, /^none: /);
    });

    it("write is a warn row, not blocked: says what every member gets, what still holds and what an owner can do", async () => {
      fake.basePermission = "write";
      const w = await permissionRow(true);
      assert.deepEqual([w.status, w.exit], ["warn", 0]);
      assert.match(w.detail, /^write: every member of contoso may push to every repository of the organisation, contoso-core and contoso-platform-config among them\./);
      assert.match(w.detail, /A new release tag in contoso-core is still created only by an owner \(the ruleset contoso-core-tag-creation, made by the phase core\), and platform-config's default branch changes only through its pull request, its check and its review \(its rulesets\), so this is not blocked;/);
      assert.match(w.detail, /an owner may lower it to read or none \(the organisation's Settings, Member privileges, Base permissions\) and give the platform team and the app teams their access through teams; the instance never changes it \(GH-33\)$/);
      // The phase never writes to the organisation's settings, with --apply either (its one write is the property).
      assert.deepEqual(fake.writes().map((c) => `${c.method} ${c.path}`), [`PUT /orgs/${ORG}/properties/schema/saf-instance`]);
      noOrgWrite();
    });

    it("admin is a blocked row that says why and what an owner does: every member could change the rulesets and the environments, and reach the identity's token", async () => {
      fake.basePermission = "admin";
      const a = await permissionRow(true);
      assert.deepEqual([a.status, a.exit], ["blocked", 1]);
      assert.match(a.detail, /^admin: every member of contoso has the admin role on every repository of the organisation, contoso-core and contoso-platform-config among them\./);
      assert.match(a.detail, /A member may then delete or replace their rulesets and change contoso-platform-config's environments \(GitHub: configuring an environment needs admin\): remove the reviewers of platform-\{env\}, widen its deployment branches, run core's workflow there from their own branch and so get the provisioning identity's Azure token\./);
      assert.match(a.detail, /That is a takeover by any member, so the phases organization and environments stop until an owner lowers the base permission to read \(or none\) on GitHub/);
      assert.match(a.detail, /the instance never changes it \(GH-33\)$/);
      // Blocked changes no organisation setting; the phase's other rows go on (its one write is the property).
      assert.deepEqual(fake.writes().map((c) => `${c.method} ${c.path}`), [`PUT /orgs/${ORG}/properties/schema/saf-instance`]);
      noOrgWrite();
    });

    it("admin stops the environments phase before any write: no environment, no variable, one blocked row; lowered, it goes on", async () => {
      const file = instanceFile();
      for (const p of ["organization", "teams", "core", "config"] as const) await run(p, true, file);
      fake.basePermission = "admin";
      fake.calls = [];
      const b = await run("environments", true, file);
      assert.deepEqual(b.items.map((i) => `${i.status} ${i.kind}`), ["ok owner", "blocked base-permission"]);
      assert.match(b.items[1]!.detail ?? "", /^admin: every member of contoso has the admin role/);
      assert.equal(exitCode(b.items), 1);
      assert.deepEqual(fake.writes(), []);
      const config = fake.repos.get("contoso-platform-config")!;
      assert.equal(config.environments.size, 0);
      assert.equal(config.variables.size, 0);
      fake.basePermission = "write";
      const go = await run("environments", true, file);
      assert.equal(exitCode(go.items), 0);
      assert.equal(config.environments.size, 4);
      assert.equal(go.items.some((i) => i.kind === "base-permission"), false);
    });

    it("write blocks neither the environments phase nor the core phase: they go on, only the organization phase warns", async () => {
      fake.basePermission = "write";
      const file = instanceFile();
      for (const p of ["organization", "teams", "core", "config"] as const) await run(p, true, file);
      assert.equal(exitCode((await run("environments", true, file)).items), 0);
      assert.equal(exitCode((await run("core", false, file)).items), 0);
    });

    it("a value this check doesn't know (maintain) is a warn row, treated as write or more", async () => {
      fake.basePermission = "maintain";
      const m = await permissionRow(true);
      assert.deepEqual([m.status, m.exit], ["warn", 0]);
      assert.match(m.detail, /^maintain: not a value this check knows \(read, none, write, admin\): treat it as write or more for contoso-core;/);
      noOrgWrite();
    });

    it("an answer without the field, or null, is unknown, never ok", async () => {
      for (const absent of [undefined, null]) {
        fake.basePermission = absent;
        const u = await permissionRow(true);
        assert.deepEqual([u.status, u.exit], ["warn", 0], String(absent));
        assert.match(u.detail, /^unknown: GitHub's answer for contoso holds no default_repository_permission \(it is returned to an owner's token\): look at it by hand,/);
        assert.match(u.detail, /the instance never changes it \(GH-33\)$/);
      }
      noOrgWrite();
    });

    it("is no organisation-level change, and no other phase reads it", async () => {
      fake.basePermission = "write";
      const b = await run("organization", false);
      assert.equal(row(b, "base-permission")!.organizationLevel, undefined);
      assert.doesNotMatch(formatItems(b.items, false).split("Organisation-level changes")[1] ?? "", /base-permission/);
      assert.equal((await run("teams", false)).items.some((i) => i.kind === "base-permission"), false);
    });
  });

  it("never pushes to a platform-config with commits: compares instance.yaml and CODEOWNERS", async () => {
    const file = instanceFile();
    await applyAll(file);
    fake.calls = [];
    const changed = instanceFile((d) => {
      d.coreVersion = "v9.9.9";
    });
    const b = await run("config", true, changed);
    assert.match(row(b, "seed")?.detail ?? "", /^instance\.yaml on main differs from instance-.*\.yaml: change it through a pull request \(this phase never pushes to a repository with commits\)$/);
    fake.repos.get("contoso-platform-config")!.files.set(".github/CODEOWNERS", Buffer.from("* @contoso/someone\n"));
    assert.match(row(await run("config", true, file), "seed")?.detail ?? "", /CODEOWNERS on main isn't what platform generate writes \("\* @contoso\/contoso-platform"\)/);
    assert.ok(fake.writes().every((c) => !c.path.includes("/contents/")));
  });

  it("seeds only on the branch instance.yaml names: a new repository on another default branch fails the seed", async () => {
    fake.newBranch = "master";
    const file = instanceFile();
    for (const p of ["organization", "teams"] as const) await run(p, true, file);
    const b = await run("config", true, file);
    assert.match(row(b, "seed")?.result ?? "", /a new repository's first branch is master .* set scm\.github\.platformConfigDefaultBranch to master/);
    assert.equal(fake.repos.get("contoso-platform-config")!.files.size, 0);
  });

  it("core's output names coreVersion's tag once instance.sh core pushed it (platform instance status reads it)", async () => {
    const file = instanceFile();
    await applyAll(file);
    const core = fake.repos.get("contoso-core")!;
    const version = (parse(readFileSync(file, "utf8")) as { coreVersion: string }).coreVersion;
    assert.deepEqual((await run("core", false, file)).result.core?.tags, []);
    core.tags.add(version);
    assert.deepEqual((await run("core", false, file)).result.core?.tags, [version]);
  });

  it("the environments' variables: from each environment's bootstrap outputs, blocked without them, put back when changed", async () => {
    const file = instanceFile();
    await applyAll(file);
    const config = fake.repos.get("contoso-platform-config")!;
    config.variables.get("platform-prod")!.set("AZURE_CLIENT_ID", "00000000-0000-0000-0000-000000000bad");
    const plan = await run("environments", false, file);
    assert.match(plan.items.find((i) => i.kind === "variables" && i.name.includes(": platform-prod:"))?.detail ?? "", /^AZURE_CLIENT_ID: id-contoso-provisioning-prod in subscription /);
    await run("environments", true, file);
    assert.equal(config.variables.get("platform-prod")!.get("AZURE_CLIENT_ID"), IDENTITIES.prod!.provisioningIdentity.clientId);
    const none = await run("environments", false, file, { prod: IDENTITIES.prod! });
    assert.deepEqual(none.items.filter((i) => i.kind === "variables" && i.status === "blocked").map((i) => i.name.split(": ")[1]), ["platform-nonprod-plan", "platform-nonprod"]);
    assert.match(none.items.find((i) => i.status === "blocked")!.detail!, /no bootstrap outputs of nonprod \(--identities nonprod=<file>\): run instance\.sh bootstrap nonprod --apply first/);
  });

  it("with an organisation template, platform-config uses GitHub's default OIDC subject", async () => {
    fake.oidcOrg = ["repo", "context", "job_workflow_ref"];
    const file = instanceFile();
    await applyAll(file);
    assert.equal(fake.repos.get("contoso-platform-config")!.oidcUseDefault, true);
    assert.equal(row(await run("config", false, file), "oidc")?.status, "ok");
  });

  it("in emu and teamSync a person links the platform team to its Entra group", async () => {
    const file = instanceFile((d) => {
      (d.scm as { github: J }).github.people = "teamSync";
    });
    const b = await run("teams", false, file);
    assert.equal(row(b, "members")?.status, "warn");
    assert.match(row(b, "members")?.detail ?? "", /link the team to the Entra group sg-platform-team 00000000-0000-0000-0000-00000000c002 .*team synchronization/);
  });

  it("holds compares what the platform owns, and ignores what GitHub adds", () => {
    assert.ok(holds({ a: 1, b: [{ c: 2 }] }, { a: 1, b: [{ c: 2, d: 3 }], e: 4 }));
    assert.ok(!holds({ a: 1, b: [{ c: 2 }] }, { a: 1, b: [{ c: 2 }, { c: 3 }] }));
    assert.ok(!holds([], undefined));
    assert.ok(!holds({ a: { b: 1 } }, { a: { b: 2 } }));
  });

  it("the command: the plan's rows, --output with core's address, exit 1 on a blocked row", async () => {
    const file = instanceFile();
    const out = join(dir, "core.json");
    const cli = join(REPO_ROOT, "tools", "platform-cli", "dist", "src", "cli.js");
    const exec = (args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }, (err, stdout, stderr) => {
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
        });
      });
    const ok = await exec(["github", "bootstrap", "plan", "--instance", file, "--phase", "core", "--host", fake.origin + "/", "--output", out], { GITHUB_TOKEN: TOKEN });
    assert.equal(ok.code, 1, ok.stderr); // the platform team doesn't exist yet: its read on core is blocked
    assert.match(ok.stdout, /^platform github bootstrap plan --phase core \(http:\/\/127\.0\.0\.1:\d+\/contoso\)$/m);
    assert.match(ok.stdout, /^create {2}repository {10}contoso\/contoso-core {2}\(private, marked saf-instance=contoso at once/m);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).core, { repository: null, cloneUrl: `${fake.origin}/contoso/contoso-core.git`, tags: [] });
    assert.deepEqual(fake.writes(), []);
    const usage = await exec(["github", "bootstrap", "plan", "--instance", file, "--phase", "everything"], { GITHUB_TOKEN: TOKEN });
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--phase must be one of organization, teams, core, config, environments/);
    const ado = await exec(["github", "bootstrap", "plan", "--instance", join(REPO_ROOT, "config", "examples", "instance.example.yaml"), "--phase", "core"], { GITHUB_TOKEN: TOKEN });
    assert.equal(ado.code, 1);
    assert.match(ado.stderr, /scm\.provider must be github/);
    const help = await exec(["help"], {});
    assert.match(help.stdout, /platform github bootstrap plan\|apply \.\.\./);
  });
});
