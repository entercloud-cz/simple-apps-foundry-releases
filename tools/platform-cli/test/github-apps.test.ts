import assert from "node:assert/strict";
import { constants, createPrivateKey, createPublicKey, generateKeyPairSync, privateEncrypt, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { CheckFailed } from "../src/pipeline/common.js";
import { APP_ROLES, GITHUB_APP_PERMISSIONS, appKeyName, appManifest, checkNames, createApps, keyImportBody, parseGithubHost, parseVaultUri } from "../src/github/apps.js";
import type { AppRole, AppsOptions, AppsResult, Manifest } from "../src/github/apps.js";

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ORG = "contoso";
const KV_TOKEN = "fake-kv-token-" + "k".repeat(20);
const SECRET = "client-secret-" + "s".repeat(20);
const HOOK_SECRET = "webhook-secret-" + "w".repeat(20);
/** DigestInfo of SHA-256 (RFC 8017): Key Vault's RS256 signs the digest it is given. */
const SHA256_PREFIX = Buffer.from("3031300d060960864801650304020105000420", "hex");

interface FakeApp {
  id: number;
  slug: string;
  clientId: string;
  key: KeyObject;
  pem: string;
  manifest: Manifest;
}

/** A fake GitHub (web at the root, API under /api) and a fake Key Vault (/keys, /deletedkeys) on one loopback port. */
class Fake {
  server!: Server;
  origin = "";
  apps = new Map<string, FakeApp>();
  codes = new Map<string, FakeApp>();
  keys = new Map<string, { kid: string; jwk: J; tags: Record<string, string>; key: KeyObject }>();
  deletedKeys = new Set<string>();
  installed = new Set<string>();
  calls: string[] = [];
  owner = ORG;
  private next = 100;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
      req.on("end", () => this.handle(req, res, raw));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address();
    this.origin = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  }

  reset(): void {
    this.apps.clear();
    this.codes.clear();
    this.keys.clear();
    this.deletedKeys.clear();
    this.installed.clear();
    this.calls = [];
    this.owner = ORG;
  }

  /** What GitHub does when the owner confirms the manifest: registers the App and hands out a code. */
  register(manifest: Manifest): string {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const id = this.next++;
    const app: FakeApp = { id, slug: manifest.name, clientId: `Iv23li${id}`, key: privateKey, pem, manifest };
    this.apps.set(app.clientId, app);
    const code = `code${id}`;
    this.codes.set(code, app);
    return code;
  }

  private json(res: ServerResponse, status: number, body?: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }

  /** The App a JWT belongs to, after checking its RS256 signature with the App's public key. */
  private jwtApp(req: IncomingMessage): FakeApp | undefined {
    const m = /^Bearer (.+)\.(.+)\.(.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return undefined;
    const claims = JSON.parse(Buffer.from(m[2] as string, "base64url").toString()) as J;
    const app = this.apps.get(String(claims.iss));
    if (!app) return undefined;
    const ok = verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), createPublicKey(app.key), Buffer.from(m[3] as string, "base64url"));
    return ok && claims.exp > claims.iat ? app : undefined;
  }

  private handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
    const url = new URL(req.url ?? "/", this.origin);
    const p = url.pathname;
    this.calls.push(`${req.method} ${p}`);
    let m: RegExpExecArray | null;
    // Key Vault
    if (p.startsWith("/keys/") || p.startsWith("/deletedkeys/")) {
      if (req.headers.authorization !== `Bearer ${KV_TOKEN}`) return this.json(res, 401, { error: { message: "no token" } });
      if ((m = /^\/deletedkeys\/([^/]+)$/.exec(p))) return this.json(res, this.deletedKeys.has(m[1] as string) ? 200 : 404, {});
      if ((m = /^\/keys\/([^/]+)$/.exec(p)) && req.method === "GET") {
        const k = this.keys.get(m[1] as string);
        return k ? this.json(res, 200, { key: { kid: k.kid, kty: "RSA" }, tags: k.tags }) : this.json(res, 404, { error: { message: "KeyNotFound" } });
      }
      if ((m = /^\/keys\/([^/]+)$/.exec(p)) && req.method === "PUT") {
        const name = m[1] as string;
        if (this.deletedKeys.has(name)) return this.json(res, 409, { error: { message: "Key is currently in a deleted but recoverable state" } });
        const b = JSON.parse(raw) as J;
        const key = createPrivateKey({ key: { ...b.key, key_ops: undefined }, format: "jwk" });
        const kid = `${this.origin}/keys/${name}/v1`;
        this.keys.set(name, { kid, jwk: b.key, tags: b.tags, key });
        return this.json(res, 200, { key: { kid, kty: "RSA", n: b.key.n, e: b.key.e }, tags: b.tags });
      }
      if ((m = /^\/keys\/([^/]+)\/v1\/sign$/.exec(p)) && req.method === "POST") {
        const k = this.keys.get(m[1] as string);
        const b = JSON.parse(raw) as J;
        if (!k || b.alg !== "RS256") return this.json(res, 400, { error: { message: "bad sign" } });
        const sig = privateEncrypt({ key: k.key, padding: constants.RSA_PKCS1_PADDING }, Buffer.concat([SHA256_PREFIX, Buffer.from(b.value, "base64url")]));
        return this.json(res, 200, { kid: k.kid, value: sig.toString("base64url") });
      }
      return this.json(res, 404, {});
    }
    // GitHub API
    if ((m = /^\/api\/app-manifests\/([^/]+)\/conversions$/.exec(p)) && req.method === "POST") {
      if (req.headers.authorization) return this.json(res, 400, { message: "no auth expected" });
      const app = this.codes.get(m[1] as string);
      if (!app) return this.json(res, 404, { message: "Not Found" });
      this.codes.delete(m[1] as string);
      return this.json(res, 201, {
        id: app.id,
        slug: app.slug,
        client_id: app.clientId,
        owner: { login: this.owner },
        pem: app.pem,
        client_secret: SECRET,
        webhook_secret: HOOK_SECRET,
      });
    }
    if (p === "/api/app" && req.method === "GET") {
      const app = this.jwtApp(req);
      return app ? this.json(res, 200, { id: app.id, slug: app.slug }) : this.json(res, 401, { message: "Bad JWT" });
    }
    if (p === `/api/orgs/${ORG}/installation` && req.method === "GET") {
      const app = this.jwtApp(req);
      if (!app) return this.json(res, 401, { message: "Bad JWT" });
      if (!this.installed.has(app.slug)) return this.json(res, 404, { message: "Not Found" });
      return this.json(res, 200, { id: app.id * 10, repository_selection: "selected", permissions: app.manifest.default_permissions });
    }
    if ((m = /^\/api\/app\/installations\/(\d+)\/access_tokens$/.exec(p)) && req.method === "POST") {
      const app = this.jwtApp(req);
      const b = JSON.parse(raw) as J;
      if (!app || Number(m[1]) !== app.id * 10 || b.permissions?.metadata !== "read") return this.json(res, 401, {});
      return this.json(res, 201, { token: `ghs_${app.id}` });
    }
    if (p === "/api/installation/repositories" && req.method === "GET") {
      if (!/^Bearer ghs_\d+$/.test(req.headers.authorization ?? "")) return this.json(res, 401, {});
      return this.json(res, 200, { total_count: 2, repositories: [{ name: "app2" }, { name: "app1" }] });
    }
    if (p === "/api/installation/token" && req.method === "DELETE") return this.json(res, 204);
    return this.json(res, 404, { message: "Not Found" });
  }
}

const unescape = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The local page's form: GitHub's action URL (with the state) and the manifest. */
async function readForm(page: string): Promise<{ action: URL; manifest: Manifest } | undefined> {
  const html = await (await fetch(page)).text();
  const action = /<form method="post" action="([^"]+)">/.exec(html);
  const value = /name="manifest" value="([^"]+)"/.exec(html);
  if (!action || !value) return undefined;
  return { action: new URL(unescape(action[1] as string)), manifest: JSON.parse(unescape(value[1] as string)) as Manifest };
}

describe("platform github apps create", () => {
  const fake = new Fake();
  before(() => fake.start());
  after(() => new Promise<void>((r) => fake.server.close(() => r())));
  beforeEach(() => fake.reset());

  function options(logs: string[], onListening: (url: string) => void): AppsOptions {
    return {
      gh: parseGithubHost(fake.origin + "/"),
      organization: ORG,
      prefix: "contoso",
      vault: parseVaultUri(fake.origin + "/"),
      vaultToken: KV_TOKEN,
      port: 0,
      timeoutMs: 20_000,
      pollMs: 10,
      log: (l) => logs.push(l),
      onListening,
    };
  }

  /** Acts as the owner's browser: confirms each offered manifest on "GitHub", follows the callback. */
  async function clickThrough(page: string, roles: AppRole[]): Promise<Manifest[]> {
    const seen: Manifest[] = [];
    for (const role of roles) {
      const form = await readForm(page);
      assert.ok(form, `a form for ${role}`);
      assert.equal(form.action.pathname, `/organizations/${ORG}/settings/apps/new`);
      assert.equal(form.manifest.name, `contoso-contoso-${role}`);
      const state = form.action.searchParams.get("state") ?? "";
      assert.match(state, /^[0-9a-f]{48}$/);
      seen.push(form.manifest);
      const code = fake.register(form.manifest);
      const cb = new URL(form.manifest.redirect_url);
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", state);
      const res = await fetch(cb, { redirect: "manual" });
      assert.equal(res.status, 303);
    }
    return seen;
  }

  it("creates both Apps, imports their keys to sign only, and waits for the installations", async () => {
    const logs: string[] = [];
    let page = "";
    let listening: () => void = () => undefined;
    const ready = new Promise<void>((r) => (listening = r));
    const run = createApps(
      options(logs, (u) => {
        page = u;
        listening();
      }),
    );
    await ready;
    const manifests = await clickThrough(page, ["automation", "portal"]);
    // the page now links the install pages; installing is the owner's click on GitHub
    const html = await (await fetch(page)).text();
    assert.match(html, /\/apps\/contoso-contoso-automation\/installations\/new/);
    fake.installed.add("contoso-contoso-automation");
    fake.installed.add("contoso-contoso-portal");
    const result: AppsResult = await run;

    for (const [i, role] of APP_ROLES.entries()) {
      const m = manifests[i] as Manifest;
      assert.deepEqual(m.default_permissions, GITHUB_APP_PERMISSIONS[role]);
      assert.equal(m.public, false);
      assert.equal(m.hook_attributes.active, false);
      assert.deepEqual(m.default_events, []);
      assert.match(m.redirect_url, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const k = fake.keys.get(appKeyName(role));
      assert.ok(k, `key ${appKeyName(role)}`);
      assert.deepEqual(k.jwk.key_ops, ["sign"]);
      const app = result.apps[i];
      assert.ok(app);
      assert.equal(app.role, role);
      assert.equal(app.created, true);
      assert.equal(app.slug, `contoso-contoso-${role}`);
      assert.deepEqual(k.tags, { "github-app-id": String(app.id), "github-client-id": app.clientId, "github-app-slug": app.slug, "github-host": new URL(fake.origin).host, "github-org": ORG });
      assert.equal(app.installation?.id, app.id * 10);
      assert.deepEqual(app.installation?.repositories, ["app1", "app2"]);
    }
    const out = JSON.stringify(result) + logs.join("\n");
    assert.doesNotMatch(out, /PRIVATE KEY|client-secret|webhook-secret/);
    assert.ok(fake.calls.filter((c) => c === "DELETE /api/installation/token").length === 2, "every installation token revoked");
  });

  it("resumes: an App whose key is in Key Vault is not offered again", async () => {
    // a first run created the automation App
    const first = fake.register(appManifest(parseGithubHost(fake.origin + "/"), ORG, "contoso", "automation", "http://127.0.0.1:1/callback"));
    const app = fake.codes.get(first) as FakeApp;
    const body = keyImportBody(app.pem, { "github-app-id": String(app.id), "github-client-id": app.clientId, "github-app-slug": app.slug, "github-host": new URL(fake.origin).host, "github-org": ORG });
    await fetch(`${fake.origin}/keys/${appKeyName("automation")}`, { method: "PUT", headers: { Authorization: `Bearer ${KV_TOKEN}` }, body: JSON.stringify(body) });
    const logs: string[] = [];
    let page = "";
    let listening: () => void = () => undefined;
    const ready = new Promise<void>((r) => (listening = r));
    const run = createApps(
      options(logs, (u) => {
        page = u;
        listening();
      }),
    );
    await ready;
    await clickThrough(page, ["portal"]);
    fake.installed.add("contoso-contoso-automation");
    fake.installed.add("contoso-contoso-portal");
    const result = await run;
    assert.equal(result.apps[0]?.created, false);
    assert.equal(result.apps[0]?.id, app.id);
    assert.equal(result.apps[1]?.created, true);
  });

  it("refuses a callback with an unknown state or from another host, and exchanges no code", async () => {
    const logs: string[] = [];
    let page = "";
    let listening: () => void = () => undefined;
    const ready = new Promise<void>((r) => (listening = r));
    const opts = { ...options(logs, (u) => { page = u; listening(); }), timeoutMs: 400 };
    const run = createApps(opts);
    const settled = run.then(() => undefined, (e: unknown) => e);
    await ready;
    const bad = new URL("callback?code=code1&state=" + "0".repeat(48), page);
    assert.equal((await fetch(bad)).status, 400);
    const form = await readForm(page);
    assert.ok(form);
    const cb = new URL(page + "callback");
    cb.searchParams.set("code", "code1");
    cb.searchParams.set("state", form.action.searchParams.get("state") ?? "");
    // DNS rebinding: the right port under another name
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const r = request({ host: "127.0.0.1", port: Number(new URL(page).port), path: cb.pathname + cb.search, headers: { Host: "evil.example:80" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.end();
    });
    assert.equal(status, 421);
    assert.ok(!fake.calls.some((c) => c.includes("app-manifests")), "no conversion");
    const e = await settled;
    assert.ok(e instanceof CheckFailed);
  });

  it("stops before GitHub when a key exists without the App's tags, or is soft-deleted", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    await fetch(`${fake.origin}/keys/${appKeyName("portal")}`, { method: "PUT", headers: { Authorization: `Bearer ${KV_TOKEN}` }, body: JSON.stringify(keyImportBody(pem, {})) });
    await assert.rejects(createApps(options([], () => assert.fail("no page"))), (e: unknown) => e instanceof CheckFailed && /without the App's tags/.test(e.problems.join()));
    fake.reset();
    fake.deletedKeys.add(appKeyName("automation"));
    await assert.rejects(createApps(options([], () => assert.fail("no page"))), (e: unknown) => e instanceof CheckFailed && /deleted but recoverable/.test(e.problems.join()));
  });

  it("names the orphan App when GitHub created it for someone else", async () => {
    fake.owner = "someone";
    const logs: string[] = [];
    let page = "";
    let listening: () => void = () => undefined;
    const ready = new Promise<void>((r) => (listening = r));
    const run = createApps({ ...options(logs, (u) => { page = u; listening(); }), timeoutMs: 1500 });
    const settled = run.then(() => undefined, (e: unknown) => e);
    await ready;
    await clickThrough(page, ["automation"]);
    assert.match(logs.join("\n"), /for "someone", not the organisation contoso/);
    assert.equal(fake.keys.size, 0);
    assert.ok((await settled) instanceof CheckFailed);
  });
});

describe("platform github: inputs", () => {
  it("accepts github.com and GHE.com hosts only", () => {
    assert.deepEqual(parseGithubHost("github.com"), { host: "github.com", web: "https://github.com", api: "https://api.github.com" });
    assert.deepEqual(parseGithubHost("contoso.ghe.com"), { host: "contoso.ghe.com", web: "https://contoso.ghe.com", api: "https://api.contoso.ghe.com" });
    for (const bad of ["example.com", "https://github.com", "example.com/.ghe.com", "a.b.ghe.com", "http://10.0.0.1/", "ghe.com"]) {
      assert.throws(() => parseGithubHost(bad), CheckFailed, bad);
    }
  });

  it("accepts a vault URI only", () => {
    assert.equal(parseVaultUri("https://kv-contoso.vault.azure.net/"), "https://kv-contoso.vault.azure.net");
    for (const bad of ["http://kv.vault.azure.net/", "https://kv.vault.azure.net/keys", "https://example.com/", "https://kv.vault.azure.net:8443/", "not a url"]) {
      assert.throws(() => parseVaultUri(bad), CheckFailed, bad);
    }
  });

  it("checks the organisation and the prefix", () => {
    checkNames("contoso-it", "contoso");
    assert.throws(() => checkNames("-bad", "contoso"), CheckFailed);
    assert.throws(() => checkNames("contoso", "Contoso"), CheckFailed);
    assert.throws(() => checkNames("contoso", "toolongprefix"), CheckFailed);
  });

  it("fits every App name into GitHub's 34 characters", () => {
    for (const role of APP_ROLES) assert.ok(appManifest(parseGithubHost("github.com"), ORG, "abcdefgh", role, "http://127.0.0.1:1/callback").name.length <= 34);
  });

  it("imports a PKCS#1 key as a JWK that may only sign", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const b = keyImportBody(privateKey.export({ type: "pkcs1", format: "pem" }).toString(), { t: "1" }) as J;
    assert.deepEqual(Object.keys(b.key).sort(), ["d", "dp", "dq", "e", "key_ops", "kty", "n", "p", "q", "qi"]);
    assert.deepEqual(b.key.key_ops, ["sign"]);
    assert.equal(b.hsm, false);
    assert.throws(() => keyImportBody("not a key", {}), CheckFailed);
    const { privateKey: ec } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    assert.throws(() => keyImportBody(ec.export({ type: "pkcs8", format: "pem" }).toString(), {}), CheckFailed);
  });

  it("keeps the permissions of ADR-0081 section 6 and ADR-0083 section 3", () => {
    assert.deepEqual(GITHUB_APP_PERMISSIONS, {
      automation: { administration: "write", contents: "write", workflows: "write", environments: "write", actions: "read", metadata: "read", members: "write", organization_custom_properties: "write" },
      portal: { contents: "write", pull_requests: "write", actions: "write", deployments: "read", metadata: "read" },
    });
  });
});
