import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { githubApp, githubAppKey } from "./names.js";

/**
 * `platform github apps create` (ADR-0081 section 10): an instance's two GitHub Apps from manifests, with
 * their private keys straight into Key Vault.
 *
 * GitHub has no API that registers an App without a person: the manifest flow needs one click on GitHub's
 * page per App, and installing an App needs the organisation owner on GitHub's install page. Everything
 * else is done here:
 *
 * - the manifests (name, permissions, no webhook) come from GITHUB_APP_PERMISSIONS, so every instance gets the
 *   same, reviewed permission set;
 * - a loopback page (127.0.0.1 only, Host checked, a one-time `state` per App) posts each manifest to GitHub,
 *   and GitHub redirects back with a code;
 * - the code is exchanged (`POST /app-manifests/{code}/conversions`, no authentication); the private key in
 *   the answer is converted to a JWK in memory and imported into Key Vault as a non-exportable RSA key that
 *   may only sign. It is never written to a file or printed; the client secret and the webhook secret in the
 *   same answer are dropped;
 * - the App's ID, client ID, slug, host and organisation go into the key's tags, so a re-run resumes:
 *   an App whose key exists is not created again;
 * - every App's JWT is signed by Key Vault (`sign`, RS256), proving the import (GH-6), and the installation
 *   is awaited (`GET /orgs/{org}/installation`); its repositories are read with a short-lived installation
 *   token that is revoked at once.
 */

export type AppRole = "automation" | "portal";
export const APP_ROLES: readonly AppRole[] = ["automation", "portal"];

type Access = "read" | "write";

/**
 * The permissions of the instance's two Apps (ADR-0081 section 6). Least privilege (hard rule 4): widening
 * one is an ADR change. Organisation permissions sit in the same map (`members`).
 */
export const GITHUB_APP_PERMISSIONS: Readonly<Record<AppRole, Readonly<Record<string, Access>>>> = {
  automation: {
    // creates the app repositories and their repository rulesets (GH-13)
    administration: "write",
    // seeds the starter
    contents: "write",
    // the caller file .github/workflows/saf-delivery.yml (section 5)
    workflows: "write",
    // environments, their reviewers and variables
    environments: "write",
    // the provisioning plan reads runs
    actions: "read",
    metadata: "read",
    // the instance's teams (organisation permission)
    members: "write",
    // saf-instance on each repository it creates, through PATCH /orgs/{org}/properties/values: only organisation
    // actors may set it, and write covers values, not the property's definition (ADR-0081 open question 8, GH-15)
    organization_custom_properties: "write",
  },
  portal: {
    // request branches in platform-config
    contents: "write",
    // requests as pull requests
    pull_requests: "write",
    // workflow_dispatch on app repositories; runs, jobs, artifacts and pending deployments
    actions: "write",
    // a run's deployments and their statuses, an environment's last use (ADR-0083 section 3; read-only)
    deployments: "read",
    metadata: "read",
  },
};

/** The Key Vault key of each App (naming.bicep githubAppKey); the vault is the instance's, so the names are fixed. */
export const appKeyName = (role: AppRole): string => githubAppKey(role);

/**
 * The name the manifest proposes for the App (naming.bicep githubApp: {prefix}-{org}-{role}, at most 34 characters).
 * GitHub's page lets the owner change it, for one taken already; the slug GitHub answers is the one kept.
 */
export const appName = (org: string, prefix: string, role: AppRole): string => githubApp(org, prefix, role);

const PREFIX_RE = /^[a-z][a-z0-9]{1,7}$/;
const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GHE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;
const VAULT_RE = /^[a-z0-9-]{3,24}\.vault\.[a-z0-9.-]+$/i;
const KV_API = "7.4";
const GITHUB_API_VERSION = "2022-11-28";
const MAX_RESPONSE = 1024 * 1024;
const TIMEOUT_MS = 30_000;

export interface GithubHost {
  /** As instance.yaml scm.github.host spells it (github.com or <subdomain>.ghe.com). */
  host: string;
  /** https://github.com or https://<subdomain>.ghe.com */
  web: string;
  /** https://api.github.com or https://api.<subdomain>.ghe.com */
  api: string;
}

const isLoopback = (u: URL): boolean => u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);

/**
 * github.com or a GHE.com subdomain (TODO(verify) GH-14: the API base of GHE.com). A loopback http origin is
 * accepted for tests only: the fake serves the web pages at its root and the API under /api.
 */
export function parseGithubHost(raw: string): GithubHost {
  if (raw === "github.com") return { host: raw, web: "https://github.com", api: "https://api.github.com" };
  if (GHE_RE.test(raw)) return { host: raw, web: `https://${raw}`, api: `https://api.${raw}` };
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    u = undefined;
  }
  if (u && isLoopback(u) && u.pathname === "/" && !u.search && !u.hash && !u.username) {
    return { host: u.host, web: u.origin, api: `${u.origin}/api` };
  }
  throw new CheckFailed(["--host must be github.com or <subdomain>.ghe.com."]);
}

/** https://<vault>.vault.<cloud suffix>/ (a loopback http origin in tests). */
export function parseVaultUri(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CheckFailed(["--vault-uri is not a URL."]);
  }
  const bare = u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password;
  if (bare && isLoopback(u)) return u.origin;
  if (!bare || u.protocol !== "https:" || u.port || !VAULT_RE.test(u.hostname)) {
    throw new CheckFailed(["--vault-uri must be the vault's URI, https://<name>.vault.azure.net/ (az keyvault show --query properties.vaultUri)."]);
  }
  return u.origin;
}

export function checkNames(org: string, prefix: string): void {
  const problems: string[] = [];
  if (!ORG_RE.test(org)) problems.push("--organization must be a GitHub organisation login.");
  if (!PREFIX_RE.test(prefix)) problems.push("--prefix must be the instance prefix: 2-8 lowercase letters and digits.");
  if (problems.length) throw new CheckFailed(problems);
}

export interface Manifest {
  name: string;
  url: string;
  description: string;
  public: false;
  hook_attributes: { url: string; active: false };
  redirect_url: string;
  default_permissions: Record<string, Access>;
  default_events: string[];
}

/** The manifest GitHub registers the App from. No webhook, private to the organisation, no events. */
export function appManifest(gh: GithubHost, org: string, prefix: string, role: AppRole, redirectUrl: string): Manifest {
  const home = `${gh.web}/${org}`;
  return {
    name: appName(org, prefix, role),
    url: home,
    description: `Simple Apps Foundry, instance ${prefix}: the ${role} App (ADR-0081).`,
    public: false,
    // GitHub marks hook_attributes.url required; with active false nothing is ever sent there
    hook_attributes: { url: home, active: false },
    redirect_url: redirectUrl,
    default_permissions: { ...GITHUB_APP_PERMISSIONS[role] },
    default_events: [],
  };
}

const b64url = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

/** The Key Vault import body: the RSA key as a JWK that may only sign, and the App's identifiers as tags. */
export function keyImportBody(pem: string, tags: Record<string, string>): Record<string, unknown> {
  let jwk: Record<string, unknown>;
  try {
    jwk = createPrivateKey(pem).export({ format: "jwk" }) as Record<string, unknown>;
  } catch {
    throw new CheckFailed(["GitHub's answer did not hold a readable private key."]);
  }
  if (jwk.kty !== "RSA" || typeof jwk.d !== "string") throw new CheckFailed(["GitHub's private key is not an RSA private key."]);
  const { kty, n, e, d, p, q, dp, dq, qi } = jwk;
  return { key: { kty, n, e, d, p, q, dp, dq, qi, key_ops: ["sign"] }, hsm: false, attributes: { enabled: true }, tags };
}

export interface AppRecord {
  role: AppRole;
  id: number;
  clientId: string;
  slug: string;
  /** The Key Vault key ID with its version (signs the App's JWT). */
  kid: string;
  created: boolean;
}

export interface InstallationRecord {
  id: number;
  repositorySelection: string;
  repositories: string[];
  permissions: Record<string, string>;
}

export interface AppsResult {
  host: string;
  organization: string;
  apps: Array<Omit<AppRecord, "created"> & { created: boolean; installation: InstallationRecord | null }>;
}

async function body(res: Response, label: string): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE) throw new CheckFailed([`${label}: response too large.`]);
  const text = res.body ? Buffer.from(await res.arrayBuffer()).toString("utf8") : "";
  if (text.length > MAX_RESPONSE) throw new CheckFailed([`${label}: response too large.`]);
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CheckFailed([`${label} did not return JSON.`]);
  }
}

/** The error message an API put in its answer (`message`, or Key Vault's `error.message`), short. */
function apiMessage(json: unknown): string {
  if (!isObject(json)) return "";
  const err = own(json, "error");
  const m = isObject(err) ? own(err, "message") : own(json, "message");
  return typeof m === "string" && m ? `: "${m.replace(/\s+/g, " ").slice(0, 300)}"` : "";
}

interface Call {
  status: number;
  json: unknown;
}

async function request(url: string, method: string, label: string, opts: { token?: string; github?: boolean; body?: unknown; allow?: number[] } = {}): Promise<Call> {
  const headers: Record<string, string> = { Accept: opts.github ? "application/vnd.github+json" : "application/json", "User-Agent": "saf-platform-cli" };
  if (opts.github) headers["X-GitHub-Api-Version"] = GITHUB_API_VERSION;
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  } catch (e) {
    throw new CheckFailed([`${label} ${(e as Error).name === "TimeoutError" ? "timed out" : "failed (network error or redirect)"}.`]);
  }
  const json = await body(res, label);
  if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, json };
  throw new CheckFailed([`${label} returned HTTP ${res.status}${apiMessage(json)}.`]);
}

const field = (o: unknown, k: string): unknown => (isObject(o) ? own(o, k) : undefined);
const str = (o: unknown, k: string): string => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : "";
};
const num = (o: unknown, k: string): number => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) ? v : 0;
};

export interface AppsOptions {
  gh: GithubHost;
  organization: string;
  prefix: string;
  vault: string;
  vaultToken: string;
  /** Loopback port of the page; 0 picks a free one. */
  port: number;
  /** Stop waiting for both installations after this many milliseconds. */
  timeoutMs: number;
  pollMs: number;
  log: (line: string) => void;
  /** Called with the page's URL once it listens. */
  onListening: (url: string) => void;
  now?: () => number;
}

class Vault {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  async get(name: string): Promise<{ kid: string; tags: Record<string, string> } | undefined> {
    const r = await request(`${this.base}/keys/${encodeURIComponent(name)}?api-version=${KV_API}`, "GET", `Key Vault GET key ${name}`, { token: this.token, allow: [404] });
    if (r.status === 404) return undefined;
    const kid = str(field(r.json, "key"), "kid");
    const tagsRaw = isObject(r.json) ? own(r.json, "tags") : undefined;
    const tags: Record<string, string> = {};
    if (isObject(tagsRaw)) for (const [k, v] of Object.entries(tagsRaw)) if (typeof v === "string") tags[k] = v;
    if (!kid) throw new CheckFailed([`Key Vault key ${name} has no key ID.`]);
    return { kid, tags };
  }

  /** A soft-deleted key of that name blocks the import (409); 403 (no list-deleted right) counts as none. */
  async deleted(name: string): Promise<boolean> {
    const r = await request(`${this.base}/deletedkeys/${encodeURIComponent(name)}?api-version=${KV_API}`, "GET", `Key Vault GET deleted key ${name}`, { token: this.token, allow: [403, 404] });
    return r.status === 200;
  }

  async import(name: string, importBody: Record<string, unknown>): Promise<string> {
    const r = await request(`${this.base}/keys/${encodeURIComponent(name)}?api-version=${KV_API}`, "PUT", `Key Vault import key ${name}`, { token: this.token, body: importBody });
    const kid = str(field(r.json, "key"), "kid");
    if (!kid) throw new CheckFailed([`Key Vault import of ${name} returned no key ID.`]);
    return kid;
  }

  /** RS256 over the JWT's signing input; the key's private part never leaves the vault. */
  async signJwt(kid: string, iss: string, nowSec: number): Promise<string> {
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss }));
    const digest = createHash("sha256").update(`${head}.${claims}`).digest();
    const url = new URL(kid);
    const signUrl = `${this.base}${url.pathname.replace(/\/$/, "")}/sign?api-version=${KV_API}`;
    const r = await request(signUrl, "POST", "Key Vault sign", { token: this.token, body: { alg: "RS256", value: b64url(digest) } });
    const sig = str(r.json, "value");
    if (!sig) throw new CheckFailed(["Key Vault sign returned no signature."]);
    return `${head}.${claims}.${sig}`;
  }
}

const TAG = { id: "github-app-id", clientId: "github-client-id", slug: "github-app-slug", host: "github-host", organization: "github-org" } as const;

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/**
 * Runs the flow: resumes from Key Vault, serves the loopback page while an App is missing, then waits for every
 * installation (the page shows the install links meanwhile). Resolves with what an instance needs (no secret).
 */
export async function createApps(o: AppsOptions): Promise<AppsResult> {
  const vault = new Vault(o.vault, o.vaultToken);
  const now = o.now ?? Date.now;
  const records = new Map<AppRole, AppRecord>();

  for (const role of APP_ROLES) {
    const name = appKeyName(role);
    const existing = await vault.get(name);
    if (!existing) {
      if (await vault.deleted(name)) {
        throw new CheckFailed([`Key Vault key ${name} is deleted but recoverable: recover it (az keyvault key recover) to resume, or purge it, before creating its App.`]);
      }
      continue;
    }
    const t = existing.tags;
    const id = Number(t[TAG.id]);
    if (!Number.isSafeInteger(id) || id <= 0 || !t[TAG.clientId] || !t[TAG.slug]) {
      throw new CheckFailed([`Key Vault key ${name} exists without the App's tags: this command did not import it. Remove it (and its App) first.`]);
    }
    if (t[TAG.host] !== o.gh.host || t[TAG.organization] !== o.organization) {
      throw new CheckFailed([`Key Vault key ${name} belongs to an App of ${t[TAG.host] ?? "?"}/${t[TAG.organization] ?? "?"}, not ${o.gh.host}/${o.organization}.`]);
    }
    records.set(role, { role, id, clientId: t[TAG.clientId] as string, slug: t[TAG.slug] as string, kid: existing.kid, created: false });
    o.log(`${role}: App ${t[TAG.slug]} (ID ${id}) exists and its key is in Key Vault: not created again.`);
  }

  const installs = new Map<AppRole, InstallationRecord>();
  const missing = APP_ROLES.some((r) => !records.has(r));
  const site = missing ? await LocalPage.start(o, vault, records, installs) : undefined;
  try {
    if (site) await site.allCreated;
    await awaitInstallations(o, vault, records, installs, now);
  } finally {
    await site?.stop();
  }
  return {
    host: o.gh.host,
    organization: o.organization,
    apps: APP_ROLES.map((role) => ({ ...(records.get(role) as AppRecord), installation: installs.get(role) ?? null })),
  };
}

async function exchange(o: AppsOptions, vault: Vault, role: AppRole, code: string): Promise<AppRecord> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new CheckFailed(["GitHub's code has an unexpected form."]);
  const r = await request(`${o.gh.api}/app-manifests/${code}/conversions`, "POST", "GitHub app-manifests conversion", { github: true });
  const j = r.json;
  const id = num(j, "id");
  const clientId = str(j, "client_id");
  const slug = str(j, "slug");
  const pem = str(j, "pem");
  if (!id || !clientId || !slug || !pem) throw new CheckFailed(["GitHub's conversion answer lacks id, client_id, slug or pem."]);
  const orphan = ` App ${slug} exists on GitHub without its key in Key Vault: delete it (${o.gh.web}/organizations/${o.organization}/settings/apps/${slug}/advanced) and run the command again.`;
  const ownerLogin = str(field(j, "owner"), "login");
  if (ownerLogin.toLowerCase() !== o.organization.toLowerCase()) {
    throw new CheckFailed([`GitHub created App ${slug} for "${ownerLogin}", not the organisation ${o.organization}: delete it on GitHub and run again as an owner of ${o.organization}.`]);
  }
  const tags = { [TAG.id]: String(id), [TAG.clientId]: clientId, [TAG.slug]: slug, [TAG.host]: o.gh.host, [TAG.organization]: o.organization };
  let kid: string;
  try {
    kid = await vault.import(appKeyName(role), keyImportBody(pem, tags));
  } catch (e) {
    if (e instanceof CheckFailed) throw new CheckFailed(e.problems.map((p) => p + orphan));
    throw e;
  }
  // the JWT must verify against GitHub: the imported key is the App's
  const jwt = await vault.signJwt(kid, clientId, Math.floor((o.now ?? Date.now)() / 1000));
  const me = await request(`${o.gh.api}/app`, "GET", "GitHub GET /app", { github: true, token: jwt });
  if (num(me.json, "id") !== id) throw new CheckFailed([`GitHub's /app answered another App than ${slug}.`]);
  return { role, id, clientId, slug, kid, created: true };
}

const installUrl = (o: AppsOptions, slug: string): string => `${o.gh.web}/apps/${encodeURIComponent(slug)}/installations/new`;

/** The loopback page: one form per missing App (posting its manifest to GitHub), the callback, the install links. */
class LocalPage {
  /** One state per App for the whole run, used once. */
  private readonly states = new Map<string, AppRole>();
  private note = "";
  private busy = false;
  private origin = "";
  private resolveCreated: () => void = () => undefined;
  private rejectCreated: (e: unknown) => void = () => undefined;
  readonly allCreated: Promise<void>;
  private timer: NodeJS.Timeout | undefined;

  private constructor(
    private readonly o: AppsOptions,
    private readonly vault: Vault,
    private readonly records: Map<AppRole, AppRecord>,
    private readonly installs: Map<AppRole, InstallationRecord>,
    private readonly server: Server,
  ) {
    for (const role of APP_ROLES) if (!records.has(role)) this.states.set(randomBytes(24).toString("hex"), role);
    this.allCreated = new Promise<void>((resolve, reject) => {
      this.resolveCreated = resolve;
      this.rejectCreated = reject;
    });
    this.timer = setTimeout(() => this.rejectCreated(new CheckFailed(["not every App was created within the time limit: run the command again (it resumes)."])), o.timeoutMs);
  }

  static async start(o: AppsOptions, vault: Vault, records: Map<AppRole, AppRecord>, installs: Map<AppRole, InstallationRecord>): Promise<LocalPage> {
    const server = createServer();
    const site = new LocalPage(o, vault, records, installs, server);
    server.on("request", (req: IncomingMessage, res: ServerResponse) => site.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", (e) => reject(new CheckFailed([`the local page could not start: ${e.message}`])));
      server.listen(o.port, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    site.origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : o.port}`;
    o.onListening(`${site.origin}/`);
    return site;
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private send(res: ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; form-action ${this.o.gh.web}; frame-ancestors 'none'`,
    });
    res.end(html);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const port = new URL(this.origin).port;
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return this.send(res, 421, "Wrong host.");
    if (req.method !== "GET") return this.send(res, 405, "Method not allowed.");
    const url = new URL(req.url ?? "/", this.origin);
    if (url.pathname === "/") return this.send(res, 200, this.page());
    if (url.pathname !== "/callback") return this.send(res, 404, "Not found.");
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const role = this.states.get(state);
    if (!role || !code) return this.send(res, 400, "Unknown or used state: open the start page again.");
    if (this.busy) return this.send(res, 409, "Another App is being finished: go back to the start page in a moment.");
    this.states.delete(state);
    this.busy = true;
    exchange(this.o, this.vault, role, code)
      .then((rec) => {
        this.records.set(role, rec);
        this.note = "";
        this.o.log(`${role}: App ${rec.slug} (ID ${rec.id}) created; its key is in Key Vault and signed a JWT that GitHub accepted.`);
        this.o.log(`${role}: install it on ${this.o.organization}: ${installUrl(this.o, rec.slug)}`);
      })
      .catch((e: unknown) => {
        this.note = `${role}: ${e instanceof CheckFailed ? e.problems.join(" ") : (e as Error).message}`;
        this.o.log(this.note);
        // offered again with a new state, once the person has dealt with the cause
        this.states.set(randomBytes(24).toString("hex"), role);
      })
      .finally(() => {
        this.busy = false;
        res.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
        res.end();
        if (APP_ROLES.every((r) => this.records.has(r))) {
          clearTimeout(this.timer);
          this.resolveCreated();
        }
      });
  }

  private page(): string {
    const o = this.o;
    const rows: string[] = [];
    let offered = false;
    for (const role of APP_ROLES) {
      const rec = this.records.get(role);
      if (rec) {
        const inst = this.installs.get(role);
        rows.push(
          inst
            ? `<li><strong>${esc(rec.slug)}</strong>: created and installed.</li>`
            : `<li><strong>${esc(rec.slug)}</strong>: created, its key is in Key Vault. <a href="${esc(installUrl(o, rec.slug))}" target="_blank" rel="noopener">Install it on ${esc(o.organization)}</a>.</li>`,
        );
        continue;
      }
      const state = [...this.states].find(([, r]) => r === role)?.[0];
      if (offered || !state) {
        rows.push(`<li>${esc(appName(o.organization, o.prefix, role))}: next.</li>`);
        continue;
      }
      offered = true;
      const action = `${o.gh.web}/organizations/${encodeURIComponent(o.organization)}/settings/apps/new?state=${state}`;
      const manifest = JSON.stringify(appManifest(o.gh, o.organization, o.prefix, role, `${this.origin}/callback`));
      rows.push(
        `<li><form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(manifest)}">` +
          `<button type="submit">Create ${esc(appName(o.organization, o.prefix, role))} on GitHub</button></form></li>`,
      );
    }
    const tail = offered ? "" : "<p>Both Apps exist. Install each one; the command notices the installations, then finishes.</p>";
    const note = this.note ? `<p role="alert">${esc(this.note)}</p>` : "";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>GitHub Apps</title></head><body><main><h1>GitHub Apps of instance ${esc(o.prefix)}</h1>${note}<ol>${rows.join("")}</ol>${tail}</main></body></html>`;
  }
}

async function awaitInstallations(o: AppsOptions, vault: Vault, records: Map<AppRole, AppRecord>, installs: Map<AppRole, InstallationRecord>, now: () => number): Promise<void> {
  const until = now() + o.timeoutMs;
  const jwts = new Map<AppRole, { jwt: string; at: number }>();
  const jwtOf = async (rec: AppRecord): Promise<string> => {
    const c = jwts.get(rec.role);
    if (c && now() - c.at < 300_000) return c.jwt;
    const jwt = await vault.signJwt(rec.kid, rec.clientId, Math.floor(now() / 1000));
    jwts.set(rec.role, { jwt, at: now() });
    return jwt;
  };
  let announced = false;
  for (;;) {
    for (const role of APP_ROLES) {
      if (installs.has(role)) continue;
      const rec = records.get(role) as AppRecord;
      const jwt = await jwtOf(rec);
      const r = await request(`${o.gh.api}/orgs/${encodeURIComponent(o.organization)}/installation`, "GET", `GitHub GET installation of ${rec.slug}`, { github: true, token: jwt, allow: [404] });
      if (r.status === 404) continue;
      const id = num(r.json, "id");
      if (!id) throw new CheckFailed([`GitHub's installation of ${rec.slug} has no ID.`]);
      const inst = await readInstallation(o, jwt, id, r.json, rec.slug);
      installs.set(role, inst);
      o.log(`${role}: installed on ${o.organization} (installation ${id}, ${inst.repositorySelection === "all" ? "all repositories" : `repositories: ${inst.repositories.join(", ") || "none"}`}).`);
    }
    if (installs.size === APP_ROLES.length) return;
    if (!announced) {
      for (const role of APP_ROLES) if (!installs.has(role)) o.log(`${role}: waiting for its installation: ${installUrl(o, (records.get(role) as AppRecord).slug)}`);
      announced = true;
    }
    if (now() >= until) {
      o.log("not every App is installed yet: install it, then run the command again (it resumes).");
      return;
    }
    await new Promise((r) => setTimeout(r, o.pollMs));
  }
}

async function readInstallation(o: AppsOptions, jwt: string, id: number, inst: unknown, slug: string): Promise<InstallationRecord> {
  const permissions: Record<string, string> = {};
  const p = isObject(inst) ? own(inst, "permissions") : undefined;
  if (isObject(p)) for (const [k, v] of Object.entries(p)) if (typeof v === "string") permissions[k] = v;
  const repositorySelection = str(inst, "repository_selection");
  // a token that may only read metadata, revoked once the list is read
  const t = await request(`${o.gh.api}/app/installations/${id}/access_tokens`, "POST", `GitHub token of ${slug}`, { github: true, token: jwt, body: { permissions: { metadata: "read" } } });
  const token = str(t.json, "token");
  if (!token) throw new CheckFailed([`GitHub gave ${slug} no installation token.`]);
  const repositories: string[] = [];
  try {
    for (let pageNo = 1; pageNo <= 10; pageNo++) {
      const r = await request(`${o.gh.api}/installation/repositories?per_page=100&page=${pageNo}`, "GET", `GitHub repositories of ${slug}`, { github: true, token });
      const list = isObject(r.json) ? own(r.json, "repositories") : undefined;
      if (!Array.isArray(list)) break;
      for (const repo of list) if (str(repo, "name")) repositories.push(str(repo, "name"));
      if (list.length < 100) break;
    }
  } finally {
    await request(`${o.gh.api}/installation/token`, "DELETE", `GitHub revoke token of ${slug}`, { github: true, token }).catch(() => undefined);
  }
  return { id, repositorySelection, repositories: repositories.sort(), permissions };
}
