import { createHash } from "node:crypto";

/**
 * A GitHub App's JWT, signed by Key Vault with a key that never leaves it (ADR-0081 section 6): the one implementation
 * for both of an instance's Apps. The portal signs its App's JWT as its managed identity
 * (portal/api/src/github/app-token.ts, exported to it as `@simple-apps-foundry/platform-cli/github-app-jwt`), and
 * `platform github app` signs the automation App's as id-{prefix}-github-automation, through az (ADR-0090 section 5).
 *
 * The JWT is RS256: header {"alg":"RS256","typ":"JWT"}, claims iat = now - 60 (clock drift), exp = now + 540 (GitHub
 * takes at most 10 minutes) and iss = the App's client ID. Key Vault signs the SHA-256 digest of the signing input
 * (`POST {vault}/keys/{name}/{version}/sign?api-version=7.4`, RS256), as an identity that holds the custom role GitHub
 * App Key Signer on that one key (keys/read and keys/sign/action, nothing else). The key's version is its `kid`, read
 * with `GET {vault}/keys/{name}` (cached for an hour, and read again after a failed signature or a JWT GitHub refused:
 * a new key after a rotation, also while the old version still signs). A JWT is used for 5 minutes.
 *
 * Errors are the caller's own type (`error`: the portal's ScmError, the CLI's CheckFailed). They name the call and the
 * status, and Key Vault's error code when it is a plain identifier, never a body, a JWT or a token.
 *
 * Sources (read 2026-12-03): docs.github.com "Generating a JSON Web Token (JWT) for a GitHub App"; learn.microsoft.com
 * Key Vault REST 7.4 "Get Key" and "Sign". GH-6 and GH-22 tested the calls.
 */

export const KEY_VAULT_API_VERSION = "7.4";
const MAX_ANSWER_BYTES = 256 * 1024;
/** How long one JWT is used (it is valid for 9 minutes from its signature). */
export const JWT_REUSE_MS = 5 * 60_000;
/** How long the key's version is used before it is read again. */
const KID_TTL_MS = 60 * 60_000;

/** A GitHub App's client ID (Iv…), the JWT's issuer (instance.schema.json scm.github.apps). */
export const GITHUB_APP_CLIENT_ID_RE = /^Iv[0-9A-Za-z._-]{6,40}$/;
const KEY_NAME_RE = /^[A-Za-z0-9-]{1,127}$/;
const KEY_VERSION_RE = /^[A-Za-z0-9]{1,64}$/;
const SIGNATURE_RE = /^[A-Za-z0-9_-]{16,2048}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const b64url = (v: Buffer | string): string => Buffer.from(v).toString("base64url");

/** fetch as the signer calls it (a fake in tests). */
export type AppJwtFetch = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual" | "error" | "follow" }) => Promise<Response>;

/** Makes the caller's error for a refusal: the message, and the HTTP status when an answer had one. */
export type AppJwtError = (message: string, status?: number) => Error;

/** Signs a GitHub App's JWT. */
export interface AppJwtSigner {
  jwt(clientId: string): Promise<string>;
  /** Forget the JWT in use and the key's version it was signed with (GitHub refused it). */
  invalidate(): void;
}

export interface KeyVaultAppJwtOptions {
  /** The vault's origin, https://{vault}.vault.azure.net, as the caller checked it (the CLI's tests: a loopback origin). */
  vault: string;
  /** github-app-portal or github-app-automation (naming.bicep githubAppKey). */
  keyName: string;
  /** A token for https://vault.azure.net; `renew`: a new one, not the cached one (Key Vault answered 401). */
  getToken: (renew?: boolean) => Promise<string>;
  /**
   * Whether getToken(true) can hand out another token (az can, a managed identity's cached getter and a fixed token
   * can't): then a request Key Vault answered 401 is sent once more with a new token. A 401 means Key Vault did
   * nothing, so the second try can't sign twice. Default false: a 401 is final.
   */
  renewable?: boolean;
  /** The caller's error for every refusal. */
  error: AppJwtError;
  fetch?: AppJwtFetch;
  now?: () => number;
  timeoutMs?: number;
}

/** A JSON answer read with a size cap; undefined for an empty body. */
async function readJson(res: Response, what: string, error: AppJwtError): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw error(`${what}: an answer larger than ${MAX_ANSWER_BYTES} bytes`);
  }
  const text = Buffer.from(await res.arrayBuffer()).toString("utf8");
  if (text.length > MAX_ANSWER_BYTES) throw error(`${what}: an answer larger than ${MAX_ANSWER_BYTES} bytes`);
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw error(`${what}: the answer isn't JSON`);
  }
}

/** Key Vault's error code (Forbidden, KeyNotFound, ...), when it is a plain identifier; never its message. */
function keyVaultCode(json: unknown): string {
  const code = isObj(json) && isObj(json.error) ? json.error.code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(code) ? ` ${code}` : "";
}

/** The App's JWT, signed by Key Vault with a key that never leaves it. */
export class KeyVaultAppJwt implements AppJwtSigner {
  private readonly vault: string;
  private readonly doFetch: AppJwtFetch;
  private readonly now: () => number;
  private readonly error: AppJwtError;
  private kid: { path: string; until: number } | undefined;
  private cached: { clientId: string; jwt: string; until: number } | undefined;
  private inFlight: { clientId: string; jwt: Promise<string> } | undefined;
  /** Key Vault calls made (tests). */
  calls = 0;

  constructor(private readonly opts: KeyVaultAppJwtOptions) {
    this.error = opts.error;
    let origin: string | undefined;
    try {
      origin = new URL(opts.vault).origin;
    } catch {
      origin = undefined;
    }
    if (!origin || origin !== opts.vault.replace(/\/$/, "")) throw this.error("Key Vault: the vault must be given as its origin");
    if (!KEY_NAME_RE.test(opts.keyName)) throw this.error("Key Vault: invalid key name");
    this.vault = origin;
    this.doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
  }

  invalidate(): void {
    this.cached = undefined;
    // A rotated key whose old version still signs in the vault: GitHub refuses it, so read the current version too.
    this.kid = undefined;
  }

  jwt(clientId: string): Promise<string> {
    if (!GITHUB_APP_CLIENT_ID_RE.test(clientId)) return Promise.reject(this.error("GitHub App: invalid client ID"));
    const c = this.cached;
    if (c && c.clientId === clientId && c.until > this.now()) return Promise.resolve(c.jwt);
    if (this.inFlight?.clientId === clientId) return this.inFlight.jwt;
    const jwt = this.sign(clientId)
      .then((value) => {
        this.cached = { clientId, jwt: value, until: this.now() + JWT_REUSE_MS };
        return value;
      })
      .finally(() => {
        if (this.inFlight?.jwt === jwt) this.inFlight = undefined;
      });
    this.inFlight = { clientId, jwt };
    return jwt;
  }

  private async send(method: "GET" | "POST", path: string, what: string, body: unknown, renew: boolean): Promise<Response> {
    let token: string;
    try {
      token = await this.opts.getToken(renew);
    } catch (e) {
      throw this.error(`${what}: no token for the vault (${(e as Error).name})`);
    }
    this.calls += 1;
    try {
      return await this.doFetch(`${this.vault}${path}?api-version=${KEY_VAULT_API_VERSION}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw this.error(`${what}: the vault didn't answer (${(e as Error).name})`);
    }
  }

  private async call(method: "GET" | "POST", path: string, what: string, body?: unknown): Promise<unknown> {
    let res = await this.send(method, path, what, body, false);
    if (res.status === 401 && this.opts.renewable) {
      await res.body?.cancel().catch(() => undefined);
      res = await this.send(method, path, what, body, true);
    }
    if (res.status !== 200) {
      const json = await readJson(res, what, this.error).catch(() => undefined);
      throw this.error(`${what}: HTTP ${res.status}${keyVaultCode(json)}`, res.status);
    }
    return readJson(res, what, this.error);
  }

  /** /keys/{name}/{version} of the key's current version, from its kid. */
  private async keyPath(): Promise<string> {
    if (this.kid && this.kid.until > this.now()) return this.kid.path;
    const what = `Key Vault key ${this.opts.keyName}`;
    const body = await this.call("GET", `/keys/${this.opts.keyName}`, what);
    const key = isObj(body) && isObj(body.key) ? body.key : undefined;
    if (isObj(body) && isObj(body.attributes) && body.attributes.enabled === false) throw this.error(`${what}: the key is disabled`);
    let kid: URL | undefined;
    try {
      kid = typeof key?.kid === "string" ? new URL(key.kid) : undefined;
    } catch {
      kid = undefined;
    }
    const parts = kid?.pathname.split("/") ?? [];
    // https://{vault}.vault.azure.net/keys/{name}/{version}: the same vault, the same key, a version.
    if (!kid || kid.origin !== this.vault || parts.length !== 4 || parts[1] !== "keys" || parts[2] !== this.opts.keyName || !KEY_VERSION_RE.test(parts[3] ?? "")) {
      throw this.error(`${what}: no key ID of this vault and key in the answer`);
    }
    if (Array.isArray(key?.key_ops) && !key.key_ops.includes("sign")) throw this.error(`${what}: the key may not sign`);
    const path = `/keys/${this.opts.keyName}/${parts[3]}`;
    this.kid = { path, until: this.now() + KID_TTL_MS };
    return path;
  }

  private async sign(clientId: string): Promise<string> {
    const nowSec = Math.floor(this.now() / 1000);
    const input = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: clientId }))}`;
    const digest = createHash("sha256").update(input).digest();
    const path = await this.keyPath();
    let body: unknown;
    try {
      body = await this.call("POST", `${path}/sign`, "Key Vault sign", { alg: "RS256", value: b64url(digest) });
    } catch (e) {
      // A rotated or deleted key: read its version again next time.
      this.kid = undefined;
      throw e;
    }
    const value = isObj(body) && typeof body.value === "string" ? body.value.replace(/=+$/, "") : "";
    if (!SIGNATURE_RE.test(value)) throw this.error("Key Vault sign: no signature in the answer");
    return `${input}.${value}`;
  }
}
