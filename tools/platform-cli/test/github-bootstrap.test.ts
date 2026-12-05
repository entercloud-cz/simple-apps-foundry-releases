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
import { GithubBootstrap, coreTagsRuleset, holds, platformConfigRuleset } from "../src/github/bootstrap.js";
import type { GithubBootstrapPhase } from "../src/github/bootstrap.js";
import { GithubClient } from "../src/github/client.js";
import { parseBootstrapOutputs } from "../src/ado/bootstrap.js";
import type { BootstrapOutputs } from "../src/ado/bootstrap.js";
import { renderGenerated, renderGithubCodeOwners } from "../src/provisioning/generate.js";
import { loadInstanceFile } from "../src/provisioning/model.js";
import { formatItems } from "../src/scm/items.js";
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
    if (path === `/orgs/${ORG}`) return this.send(res, 200, { login: ORG, id: 100000001 });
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
          const rs = { id: this.next++, ...body };
          r.rulesets.push(rs);
          return this.send(res, 201, this.rulesetOut(rs));
        }
        return this.send(res, 200, r.rulesets.map((x) => ({ id: x.id, name: x.name, target: x.target, source_type: "Repository", enforcement: x.enforcement })));
      }
      if ((m = /^\/rulesets\/(\d+)$/.exec(rest))) {
        const i = r.rulesets.findIndex((x) => x.id === Number(m![1]));
        if (i < 0) return no();
        if (method === "PUT") r.rulesets[i] = { id: r.rulesets[i]!.id, ...body };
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

describe("platform github bootstrap (ADR-0081 section 10)", () => {
  before(() => fake.start());
  after(() => fake.server.close());
  beforeEach(() => fake.reset());

  it("plans every phase on an empty organisation, reads only, and names the organisation-level change on its own", async () => {
    const file = instanceFile();
    const org = await run("organization", false, file);
    assert.deepEqual(
      org.items.map((i) => `${i.status} ${i.kind}`),
      ["ok owner", "ok actions", "ok retention", "ok oidc", "create property"],
    );
    const text = formatItems(org.items, false);
    assert.match(text, /^Organisation-level changes \(1\): they change the organisation itself/m);
    assert.match(text, /^ {2}create property contoso: saf-instance {2}\(a string, not required, values editable by organisation actors only/m);
    assert.deepEqual(
      (await run("core", false, file)).items.map((i) => `${i.status} ${i.kind}`),
      ["ok owner", "create repository", "create actions-access", "blocked team-access", "create ruleset"],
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
    const { id: _a, ...coreRules } = core.rulesets[0]!;
    assert.deepEqual(coreRules, coreTagsRuleset("contoso"));
    assert.deepEqual(coreTagsRuleset("contoso").conditions.ref_name.include, ["refs/tags/v*"]);
    const { id: _b, ...configRules } = config.rulesets[0]!;
    assert.deepEqual(configRules, platformConfigRuleset("contoso", ACTIONS_APP));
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
    config.rulesets[0]!.rules = (config.rulesets[0]!.rules as J[]).filter((r) => r.type !== "required_status_checks");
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
    assert.equal((config.rulesets[0]!.rules as J[]).length, 4);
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

  it("with approvals.entraChanges pullRequest a platform-entra environment left from separate goes, once the ruleset asks for the review (ADR-0051)", async () => {
    const separate = instanceFile((d) => {
      d.approvals = { ...(d.approvals as J), entraChanges: "separate" };
    });
    await applyAll(separate);
    const config = fake.repos.get("contoso-platform-config")!;
    assert.ok(config.environments.has("platform-entra-prod"));
    const pullRequest = instanceFile();
    // Without the ruleset's review: blocked, nothing removed.
    const saved = config.rulesets[0]!.rules;
    config.rulesets[0]!.rules = (saved as J[]).filter((r) => r.type !== "pull_request");
    const blocked = await run("environments", true, pullRequest);
    assert.deepEqual(blocked.items.filter((i) => i.name.includes("platform-entra")).map((i) => i.status), ["blocked", "blocked"]);
    assert.ok(config.environments.has("platform-entra-prod"));
    config.rulesets[0]!.rules = saved;
    const plan = await run("environments", false, pullRequest);
    assert.deepEqual(plan.items.filter((i) => i.name.includes("platform-entra")).map((i) => `${i.status} ${i.detail ?? ""}`.split(":")[0]), ["extra remove", "extra remove"]);
    await run("environments", true, pullRequest);
    assert.deepEqual([...config.environments.keys()], ["platform-nonprod-plan", "platform-nonprod", "platform-prod-plan", "platform-prod"]);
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
