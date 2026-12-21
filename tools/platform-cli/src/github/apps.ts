import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { CheckFailed, KiB, MiB, isObject, own } from "../pipeline/common.js";
import { automationReach } from "./app-reach.js";
import type { ReachVerdict } from "./app-reach.js";
import { githubApp, githubAppKey, githubCoreRepository, githubPlatformConfigRepository } from "./names.js";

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
 * - every App's JWT is signed by Key Vault (`sign`, RS256), proving the import (GH-6), and the portal App's
 *   installation is awaited (`GET /orgs/{org}/installation`); its repositories are read with a short-lived
 *   installation token that is revoked at once;
 * - the automation App is not installed during onboarding (ADR-0086): nothing calls it before the provisioning
 *   workflow, and it is installed later on the app repositories only. An installation found anyway is read the same
 *   way, and one that reaches {prefix}-platform-config, {prefix}-core or all repositories is reported as blocked
 *   (`automationReach`, src/github/app-reach.ts; the command then exits 1).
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
    // the repository variable SAF_PLATFORM, delivery's platform data (ADR-0090 section 8, GH-39)
    actions_variables: "write",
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
  /** Where an organisation owner changes the installation's repositories on GitHub. */
  settingsUrl: string;
}

export interface AppsResult {
  host: string;
  organization: string;
  apps: Array<Omit<AppRecord, "created"> & { created: boolean; installation: InstallationRecord | null }>;
  /** The automation App's installation judged by ADR-0086: blocked when it reaches platform-config, core or all repositories. */
  automationReach: ReachVerdict;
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

/** A refusal with the HTTP status the server answered (the Key Vault retry reads it). */
class HttpFailure extends CheckFailed {
  constructor(
    problem: string,
    readonly status: number,
  ) {
    super([problem]);
  }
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
  throw new HttpFailure(`${label} returned HTTP ${res.status}${apiMessage(json)}.`, res.status);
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
  /**
   * The Key Vault token, asked for before every request: the command waits up to an hour for a person's clicks
   * on GitHub, longer than a token from `az` lives (vaultTokenSource). A token that can be renewed (az) is
   * renewed, and the request sent once more, when Key Vault answers 401.
   */
  vaultToken: VaultToken;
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

/** The Key Vault token for the next request. */
export interface VaultToken {
  /** The token for the next request: the cached one while it has time left, else a new one. `renew`: a new one now (after a 401). */
  get(renew?: boolean): Promise<string>;
  /** Whether a new token can differ from the one in use: a token from `az` can, the token of a variable can't (its 401 is final). */
  readonly renewable: boolean;
}

/** What `az account get-access-token` answered: the token, and when it runs out (epoch milliseconds) if az said. */
export interface TokenGrant {
  token: string;
  expiresAt?: number;
}

/** Asks for a token. A refusal is a CheckFailed that holds no token. */
export type TokenFetcher = () => Promise<TokenGrant>;

/**
 * A token is fetched again when it has less than this left (TODO(verify): the margin rests on az, through MSAL, handing out
 * a new token once its cached one has under five minutes left); a token of unknown expiry is kept for a minute. A token
 * that az hands back with less than the margin left is kept until half a minute before it ends, not asked for again on
 * every call.
 */
const TOKEN_MARGIN_MS = 5 * 60_000;
const SHORT_TOKEN_GUARD_MS = 30_000;
const UNKNOWN_EXPIRY_KEEP_MS = 60_000;
const AZ_TIMEOUT_MS = 60_000;
const AZ_ARGS = ["account", "get-access-token", "--resource", "https://vault.azure.net", "--output", "json"] as const;

const usableToken = (token: string, where: string): string => {
  if (!token || /\s/.test(token)) throw new CheckFailed([`${where} is not a usable Key Vault token (empty, or with whitespace in it).`]);
  return token;
};

/** A token that never changes (AZURE_KEYVAULT_TOKEN: a pipeline, a test): Key Vault's 401 for it is final. */
export function staticVaultToken(token: string): VaultToken {
  const t = usableToken(token, "AZURE_KEYVAULT_TOKEN");
  return { get: () => Promise.resolve(t), renewable: false };
}

/**
 * A token from `fetch`, kept in memory and fetched again once it has less than five minutes left (a token of unknown
 * expiry is kept for a minute; one that came with less than five minutes left, until half a minute before it ends). A
 * request after a 401 gets a new one whatever the cache says. Requests that need a token at the same time share one
 * fetch.
 */
export function cachedVaultToken(fetch: TokenFetcher, now: () => number = Date.now): VaultToken {
  let cached: { token: string; staleAt: number } | undefined;
  let inflight: Promise<string> | undefined;
  const staleAt = (expiresAt: number | undefined, got: number): number => {
    if (expiresAt === undefined) return got + UNKNOWN_EXPIRY_KEEP_MS;
    return expiresAt - TOKEN_MARGIN_MS > got ? expiresAt - TOKEN_MARGIN_MS : expiresAt - SHORT_TOKEN_GUARD_MS;
  };
  const fresh = (): Promise<string> => {
    if (!inflight) {
      // The promise is stored before anything can clear it: a fetcher that throws at once settles it later, never first.
      const p: Promise<string> = (async () => {
        const grant = await fetch();
        const token = usableToken(grant.token, "the token from az");
        cached = { token, staleAt: staleAt(grant.expiresAt, now()) };
        return token;
      })().finally(() => {
        if (inflight === p) inflight = undefined;
      });
      inflight = p;
    }
    return inflight;
  };
  return {
    get: (renew = false) => (!renew && cached && now() < cached.staleAt ? Promise.resolve(cached.token) : fresh()),
    renewable: true,
  };
}

/** What running az came to: its output, or why there is none. */
type AzRun = { ok: true; stdout: string } | { ok: false; why: "missing" | "timeout" | "failed"; stderr: string };

/**
 * Runs az with the constant argument list, no stdin. Linux and macOS: no shell, and a process group of its own, which a
 * timeout ends as a whole (/usr/bin/az is a shell wrapper around python, and ending the wrapper alone leaves python
 * running; execFile has no `detached` option, so spawn). Windows: Node refuses to start `az.cmd` without a shell, so the
 * same constant command line goes through cmd.exe. The working directory is a safe one: cmd.exe looks for a program in
 * the current directory before the PATH, and so does an empty PATH entry, so an az in the directory the command was
 * started in (a checkout) must never run as the person.
 */
function runAz(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<AzRun> {
  const win = process.platform === "win32";
  const missing: AzRun = { ok: false, why: "missing", stderr: "" };
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = "";
    let stderr = "";
    const options: SpawnOptions = { env, cwd: win ? (env.SystemRoot ?? "C:\\Windows") : "/", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
    const child: ChildProcess = win ? spawn(`az ${AZ_ARGS.join(" ")}`, { ...options, shell: true }) : spawn("az", [...AZ_ARGS], { ...options, detached: true });
    const stop = (): void => {
      try {
        if (!win && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill();
      } catch {
        child.kill();
      }
    };
    const settle = (r: AzRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // a grandchild that outlives az must not keep the pipes, and the command, open
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(r);
    };
    child.stdout?.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
      if (stdout.length > MiB) {
        stop();
        settle({ ok: false, why: "failed", stderr: "az printed too much." });
      }
    });
    child.stderr?.setEncoding("utf8").on("data", (c: string) => {
      if (stderr.length < 4 * KiB) stderr += c;
    });
    child.on("error", (e: NodeJS.ErrnoException) => settle(e.code === "ENOENT" ? missing : { ok: false, why: "failed", stderr: e.message }));
    child.on("close", (code) => {
      if (code === 0) return settle({ ok: true, stdout });
      // Windows: cmd.exe answers with its own text, exit 1, for a program it can't find (TODO(verify): the English text only)
      settle(win && /is not recognized as an internal or external command/i.test(stderr) ? missing : { ok: false, why: "failed", stderr });
    });
    timer = setTimeout(() => {
      stop();
      settle({ ok: false, why: "timeout", stderr: "" });
    }, timeoutMs);
  });
}

/**
 * `az account get-access-token --resource https://vault.azure.net --output json`, run when a token is needed: the
 * credential of a person who ran `az login`, as the Azure SDKs' AzureCliCredential asks for it (runAz: no shell on
 * Linux and macOS, a working directory that holds no az, a timeout that ends the whole process group; TODO(verify): not
 * run on Windows yet). The child inherits `env` (AZURE_CONFIG_DIR keeps working). A refusal names the way out and holds
 * az's stderr, cut; what az printed on stdout, where the token is, never goes into a message.
 */
export function azCliTokenFetcher(env: NodeJS.ProcessEnv = process.env, timeoutMs: number = AZ_TIMEOUT_MS): TokenFetcher {
  const way = "Run az login (as a person with Key Vault Crypto Officer on the vault).";
  return async () => {
    const r = await runAz(env, timeoutMs);
    if (!r.ok) {
      if (r.why === "missing") throw new CheckFailed(["no Key Vault token: az is not installed or not on the PATH. Install the Azure CLI and run az login."]);
      if (r.why === "timeout") throw new CheckFailed([`no Key Vault token: az did not answer within ${Math.round(timeoutMs / 1000)} s. ${way}`]);
      const why = r.stderr.replace(/\s+/g, " ").trim().slice(0, 300);
      throw new CheckFailed([`no Key Vault token: az account get-access-token failed${why ? ` (${why})` : ""}. ${way}`]);
    }
    let json: unknown;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      // not the parser's message: it quotes the text it could not read
      throw new CheckFailed(["no Key Vault token: az account get-access-token did not print JSON."]);
    }
    const token = str(json, "accessToken");
    if (!token || /\s/.test(token)) throw new CheckFailed(["no Key Vault token: az account get-access-token printed no usable accessToken."]);
    // current az: expires_on, epoch seconds (a number, or a numeric string); expiresOn is local time without a zone, no use
    const raw = isObject(json) ? own(json, "expires_on") : undefined;
    const seconds = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isFinite(seconds) && seconds > 0 ? { token, expiresAt: seconds * 1000 } : { token };
  };
}

/**
 * Where the Key Vault token comes from: AZURE_KEYVAULT_TOKEN if set (a pipeline or a test: that token, never
 * renewed), else `az` (azCliTokenFetcher), asked when the cached token has under five minutes left and once more
 * after a 401. The pipeline commands take their tokens from the environment; this human-run command asks for its own,
 * as `platform login`, `deploy status` and `app roles` do through MSAL (ADR-0075): a person's `az login` is the
 * credential, and a token from az lives shorter than the hour the command waits.
 */
export function vaultTokenSource(env: NodeJS.ProcessEnv, fetcher: TokenFetcher = azCliTokenFetcher(env)): VaultToken {
  return env.AZURE_KEYVAULT_TOKEN ? staticVaultToken(env.AZURE_KEYVAULT_TOKEN) : cachedVaultToken(fetcher);
}

class Vault {
  constructor(
    private readonly base: string,
    private readonly token: VaultToken,
  ) {}

  /**
   * A Key Vault request with the current token. When Key Vault answers 401 and the token can be renewed (az), a new
   * token is asked for and the request sent once more: a 401 means Key Vault did nothing, an import included, so a
   * second try can't write twice. Any other answer, a second 401 and a token that can't change are final.
   */
  private async call(url: string, method: string, label: string, opts: { body?: unknown; allow?: number[] } = {}): Promise<Call> {
    try {
      return await request(url, method, label, { ...opts, token: await this.token.get() });
    } catch (e) {
      if (!(this.token.renewable && e instanceof HttpFailure && e.status === 401)) throw e;
    }
    return request(url, method, label, { ...opts, token: await this.token.get(true) });
  }

  async get(name: string): Promise<{ kid: string; tags: Record<string, string> } | undefined> {
    const r = await this.call(`${this.base}/keys/${encodeURIComponent(name)}?api-version=${KV_API}`, "GET", `Key Vault GET key ${name}`, { allow: [404] });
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
    const r = await this.call(`${this.base}/deletedkeys/${encodeURIComponent(name)}?api-version=${KV_API}`, "GET", `Key Vault GET deleted key ${name}`, { allow: [403, 404] });
    return r.status === 200;
  }

  async import(name: string, importBody: Record<string, unknown>): Promise<string> {
    const r = await this.call(`${this.base}/keys/${encodeURIComponent(name)}?api-version=${KV_API}`, "PUT", `Key Vault import key ${name}`, { body: importBody });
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
    const r = await this.call(signUrl, "POST", "Key Vault sign", { body: { alg: "RS256", value: b64url(digest) } });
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
  const auto = installs.get("automation");
  const reach = automationReach(o.prefix, o.organization, auto ? { selection: auto.repositorySelection, repositories: auto.repositories, settingsUrl: auto.settingsUrl } : null);
  if (reach.status !== "ok") o.log(`automation: ${reach.status}: ${reach.detail}`);
  return {
    host: o.gh.host,
    organization: o.organization,
    apps: APP_ROLES.map((role) => ({ ...(records.get(role) as AppRecord), installation: installs.get(role) ?? null })),
    automationReach: reach,
  };
}

/**
 * The exit code of `platform github apps create`: 0 once the portal App is installed and the automation App isn't
 * installed where it may never be; 1 otherwise (ADR-0086). instance.yaml gets both Apps' IDs either way.
 */
export function appsExitCode(result: AppsResult): number {
  const portal = result.apps.find((a) => a.role === "portal");
  return portal?.installation && result.automationReach.status !== "blocked" ? 0 : 1;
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
        const config = githubPlatformConfigRepository(o.prefix);
        const core = githubCoreRepository(o.prefix);
        const link = `<a href="${esc(installUrl(o, rec.slug))}" target="_blank" rel="noopener">`;
        // ADR-0086: the portal App on platform-config now; the automation App later, on the app repositories only.
        rows.push(
          inst
            ? `<li><strong>${esc(rec.slug)}</strong>: created and installed.</li>`
            : role === "portal"
              ? `<li><strong>${esc(rec.slug)}</strong>: created, its key is in Key Vault. ${link}Install it on ${esc(o.organization)}</a>: Only select repositories, ${esc(config)}.</li>`
              : `<li><strong>${esc(rec.slug)}</strong>: created, its key is in Key Vault. Don't install it now: nothing uses it before the provisioning workflow. ${link}Its install page</a> is for later: the app repositories only, never ${esc(config)} or ${esc(core)}.</li>`,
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
    const tail = offered ? "" : "<p>Both Apps exist. Install the portal App; the command notices its installation, then finishes.</p>";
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
    // Only the portal App's installation is awaited (ADR-0086): the automation App is installed later, on the app
    // repositories only; one installed already was read above and is judged once the wait ends.
    if (installs.has("portal")) return;
    if (!announced) {
      o.log(`portal: waiting for its installation on ${githubPlatformConfigRepository(o.prefix)}: ${installUrl(o, (records.get("portal") as AppRecord).slug)}`);
      announced = true;
    }
    if (now() >= until) {
      o.log("the portal App is not installed yet: install it, then run the command again (it resumes).");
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
  // GitHub's answer names the installation's settings page (html_url); one on another host is never linked.
  const html = str(inst, "html_url");
  const settingsUrl = html.startsWith(`${o.gh.web}/`) ? html : `${o.gh.web}/organizations/${encodeURIComponent(o.organization)}/settings/installations/${id}`;
  return { id, repositorySelection, repositories: repositories.sort(), permissions, settingsUrl };
}
