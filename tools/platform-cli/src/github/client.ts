import { CheckFailed, isObject, own } from "../pipeline/common.js";
import type { GithubHost } from "./apps.js";

/**
 * GitHub REST client of the CLI (version 2022-11-28) for a person's or a job's token, the counterpart of
 * src/ado/client.ts: every URL is built here below the instance's API base (api.github.com or api.{subdomain}.ghe.com;
 * a loopback origin's /api in tests), the token goes only in the Authorization header, no redirect is followed,
 * answers are capped, and a failed call names the call, the status and GitHub's own `message`, never a body.
 *
 * Token: GITHUB_TOKEN or GH_TOKEN (a person: `gh auth token`; a workflow: its job token or an App's installation token).
 */

const API_VERSION = "2022-11-28";
const MAX_RESPONSE = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 50;

export function githubToken(env: NodeJS.ProcessEnv): string {
  const t = env.GITHUB_TOKEN || env.GH_TOKEN || "";
  if (!t) throw new CheckFailed(["no token: set GITHUB_TOKEN (gh auth token) or GH_TOKEN."]);
  if (/\s/.test(t)) throw new CheckFailed(["the token contains whitespace."]);
  return t;
}

export type GithubMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface GithubAnswer {
  status: number;
  json: unknown;
  headers: Headers;
}

/** `message` of GitHub's error answer, printable and short, or "". */
function apiMessage(json: unknown): string {
  const m = isObject(json) ? own(json, "message") : undefined;
  if (typeof m !== "string") return "";
  const clean = m.replace(/[^\x20-\x7E -ɏ]/g, " ").replace(/\s+/g, " ").trim();
  return clean ? ` GitHub: "${clean.length > 300 ? clean.slice(0, 297) + "..." : clean}"` : "";
}

async function readJson(res: Response, label: string): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE) throw new CheckFailed([`${label}: response is larger than ${MAX_RESPONSE} bytes.`]);
  const text = res.body ? Buffer.from(await res.arrayBuffer()).toString("utf8") : "";
  if (text.length > MAX_RESPONSE) throw new CheckFailed([`${label}: response is larger than ${MAX_RESPONSE} bytes.`]);
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CheckFailed([`${label} did not return JSON.`]);
  }
}

export class GithubClient {
  /** Every write this client made (for summaries and tests). */
  readonly writes: { method: GithubMethod; label: string }[] = [];

  constructor(
    readonly host: GithubHost,
    private readonly token: string,
    private readonly readOnly = false,
  ) {}

  private url(path: string, query: Record<string, string>): URL {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//")) throw new CheckFailed([`internal: ${path.slice(0, 60)} is not an API path.`]);
    const url = new URL(this.host.api + path);
    if (!url.href.startsWith(`${this.host.api}/`)) throw new CheckFailed([`internal: ${path.slice(0, 60)} leaves the API.`]);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url;
  }

  private async call(method: GithubMethod, path: string, query: Record<string, string>, body: unknown, allow: number[]): Promise<GithubAnswer> {
    const label = `${method} ${path.length > 120 ? path.slice(0, 117) + "..." : path}`;
    let res: Response;
    try {
      res = await fetch(this.url(path, query), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "saf-platform-cli",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw new CheckFailed([`${label} ${(e as Error).name === "TimeoutError" ? "timed out" : "failed (network error or redirect)"}.`]);
    }
    if (res.ok || allow.includes(res.status)) {
      const json = res.ok ? await readJson(res, label) : (await res.body?.cancel().catch(() => undefined), undefined);
      return { status: res.status, json, headers: res.headers };
    }
    const json = await readJson(res, label).catch(() => undefined);
    const hint = res.status === 401 || res.status === 403 ? " (the token lacks a permission on this repository)" : res.status === 404 ? " (not found, or not visible to the token)" : "";
    throw new CheckFailed([`${label} returned HTTP ${res.status}${hint}.${apiMessage(json)}`]);
  }

  async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    return (await this.call("GET", path, query, undefined, [])).json;
  }

  /**
   * GET that answers undefined on 404 (the object doesn't exist, or the token can't see it), and on the other
   * statuses of `also` (409: a Git read of an empty repository).
   */
  async find(path: string, query: Record<string, string> = {}, also: number[] = []): Promise<unknown> {
    const a = await this.call("GET", path, query, undefined, [404, ...also]);
    return a.status === 404 || also.includes(a.status) ? undefined : a.json;
  }

  /** GET with the answer's headers (X-OAuth-Scopes of a classic or OAuth token). */
  async answer(path: string, query: Record<string, string> = {}): Promise<GithubAnswer> {
    return this.call("GET", path, query, undefined, []);
  }

  /** GET of a list, following the Link header's next page (per_page 100). */
  async list(path: string, query: Record<string, string> = {}): Promise<unknown[]> {
    const all: unknown[] = [];
    let page = 1;
    for (let n = 0; n < MAX_PAGES; n++) {
      const a = await this.call("GET", path, { per_page: "100", ...query, page: String(page) }, undefined, []);
      if (!Array.isArray(a.json)) throw new CheckFailed([`GET ${path.slice(0, 120)}: unexpected response shape.`]);
      all.push(...(a.json as unknown[]));
      if (!/rel="next"/.test(a.headers.get("link") ?? "")) return all;
      page += 1;
    }
    throw new CheckFailed([`GET ${path.slice(0, 120)}: more than ${MAX_PAGES} pages.`]);
  }

  /**
   * GET of a list GitHub wraps in an object (`{total_count, <key>: [...]}`: installations, an installation's
   * repositories), following the Link header's next page (per_page 100). Undefined when GitHub answers one of `refused`
   * on the first page: the caller says what it couldn't read.
   */
  async listIn(path: string, key: string, query: Record<string, string> = {}, refused: number[] = []): Promise<unknown[] | undefined> {
    const all: unknown[] = [];
    let page = 1;
    for (let n = 0; n < MAX_PAGES; n++) {
      const a = await this.call("GET", path, { per_page: "100", ...query, page: String(page) }, undefined, page === 1 ? refused : []);
      if (refused.includes(a.status)) return undefined;
      const list = isObject(a.json) ? own(a.json, key) : undefined;
      if (!Array.isArray(list)) throw new CheckFailed([`GET ${path.slice(0, 120)}: unexpected response shape.`]);
      all.push(...(list as unknown[]));
      if (!/rel="next"/.test(a.headers.get("link") ?? "")) return all;
      page += 1;
    }
    throw new CheckFailed([`GET ${path.slice(0, 120)}: more than ${MAX_PAGES} pages.`]);
  }

  async write(method: Exclude<GithubMethod, "GET">, path: string, body?: unknown): Promise<unknown> {
    if (this.readOnly) throw new CheckFailed([`internal: ${method} ${path.slice(0, 120)} in plan mode.`]);
    this.writes.push({ method, label: `${method} ${path.slice(0, 120)}` });
    return (await this.call(method, path, {}, body, [])).json;
  }
}
