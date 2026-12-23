import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { WaitingFor } from "../scm/items.js";
import type { GithubHost } from "./apps.js";

/**
 * GitHub REST client of the CLI (version 2022-11-28) for a person's or a job's token, the counterpart of
 * src/ado/client.ts: every URL is built here below the instance's API base (api.github.com or api.{subdomain}.ghe.com;
 * a loopback origin's /api in tests), the token goes only in the Authorization header, no redirect is followed (one
 * read answers a 301 explicitly, findMoved),
 * answers are capped, and a failed call names the call, the status and GitHub's own `message`, never a body.
 *
 * Token: GITHUB_TOKEN or GH_TOKEN (a person: `gh auth token`; a workflow: its job token or an App's installation token).
 *
 * With a GithubPacer (the automation App's unit `github`, ADR-0090 section 16) the client also keeps to GitHub's write
 * limits, together with every other client of the run that shares the pacer: see GithubPacer.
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

/** GitHub's request limit as the last answer stated it (x-ratelimit-*; reset in epoch seconds). */
export interface RateLimit {
  limit: number;
  remaining: number;
  used: number;
  reset: number;
  resource?: string;
}

/** How a run keeps to GitHub's write limits (ADR-0090 section 16). */
export interface GithubPace {
  /** At least this long between two writes (GitHub asks for a second). */
  writeGapMs: number;
  /** No call once x-ratelimit-remaining is at or below this: the run stops before the installation's limit. */
  reserve: number;
  /** Tests: a clock and a sleep that doesn't wait. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The pace of the automation App's unit: a second between writes, and 200 requests of the hour left to other jobs. */
export const AUTOMATION_PACE: GithubPace = { writeGapMs: 1000, reserve: 200 };

/**
 * GitHub's limits stopped the run's calls (ADR-0090 section 16): an answer of a rate limit, or the installation's
 * hourly requests down to the reserve. Waiting, not failed: the next run goes on, and every later call of a client that
 * shares the pacer is refused with the same message.
 */
export class LimitStop extends WaitingFor {}

const headerInt = (h: Headers, name: string): number | undefined => {
  const v = h.get(name);
  return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : undefined;
};

/** x-ratelimit-* of an answer, when it has them. */
export function rateLimitOf(h: Headers): RateLimit | undefined {
  const limit = headerInt(h, "x-ratelimit-limit");
  const remaining = headerInt(h, "x-ratelimit-remaining");
  const used = headerInt(h, "x-ratelimit-used");
  const reset = headerInt(h, "x-ratelimit-reset");
  if (limit === undefined || remaining === undefined || reset === undefined) return undefined;
  const resource = h.get("x-ratelimit-resource");
  return { limit, remaining, used: used ?? limit - remaining, reset, ...(resource && /^[a-z_]{1,40}$/.test(resource) ? { resource } : {}) };
}

const resetText = (r: RateLimit | undefined): string => (r ? `, reset at ${new Date(r.reset * 1000).toISOString()}` : "");

/**
 * GitHub's write limits for every client of one run (ADR-0090 section 16), whichever token each holds:
 *
 * - **In series, paced:** the clients' calls are awaited one at a time, and a write waits until the last one is
 *   `writeGapMs` old (GitHub: "make requests serially", "wait at least one second between each request" that creates
 *   content).
 * - **Counted:** x-ratelimit-* of every answer; no call once the installation's remaining requests are down to
 *   `reserve`, so the run stops before the limit.
 * - **Stopped by GitHub:** an answer of a rate limit (429, or 403 with retry-after, with x-ratelimit-remaining 0 or with
 *   a message about a rate limit) stops every later call. Nothing retries within the run.
 *
 * Each stop throws LimitStop.
 */
export class GithubPacer {
  /** The request limit as the last answer stated it. */
  rate: RateLimit | undefined;
  /** Why GitHub's limits stopped the run's calls, once they did. */
  stopped: string | undefined;
  /** The writes the run's clients made. */
  writes = 0;
  private lastWrite: number | undefined;
  /** Within a step: its calls were admitted together, so the reserve isn't checked again between them. */
  private inStep = false;

  constructor(private readonly pace: GithubPace = AUTOMATION_PACE) {}

  /** Refuses a call once the run stopped, or once the installation's remaining requests are down to the reserve. */
  admit(): void {
    if (!this.stopped && !this.inStep && this.rate && this.rate.remaining <= this.pace.reserve) this.stopReserve();
    if (this.stopped) throw new LimitStop([this.stopped]);
  }

  private stopReserve(): void {
    const r = this.rate!;
    this.stopped = `GitHub's requests of this hour are nearly spent (x-ratelimit-remaining ${r.remaining} of ${r.limit}${resetText(r)}): this run stops before the limit, and the next run goes on (ADR-0090 section 16).`;
  }

  /**
   * `calls` calls that belong together (ADR-0090 section 8: the view and its hash), admitted together or not at all:
   * refused before the first unless the installation's remaining requests cover all of them above the reserve, and the
   * run's stop for the reserve never falls between them. Only GitHub's own answer of a limit can still refuse a later
   * one; the caller says what that leaves.
   */
  async step<T>(calls: number, fn: () => Promise<T>): Promise<T> {
    if (this.inStep) throw new Error("internal: a pacer step within a step");
    if (!this.stopped && this.rate && this.rate.remaining - calls < this.pace.reserve) this.stopReserve();
    if (this.stopped) throw new LimitStop([this.stopped]);
    this.inStep = true;
    try {
      return await fn();
    } finally {
      this.inStep = false;
    }
  }

  /** A write waits until the last one is writeGapMs old. */
  async gap(): Promise<void> {
    const now = this.pace.now ?? Date.now;
    if (this.lastWrite !== undefined) {
      const wait = this.lastWrite + this.pace.writeGapMs - now();
      if (wait > 0) await (this.pace.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait);
    }
    this.lastWrite = now();
    this.writes += 1;
  }

  observe(headers: Headers): void {
    this.rate = rateLimitOf(headers) ?? this.rate;
  }

  /** An answer of a rate limit stops the run's calls; any other 403 is a refusal of the call, left to the caller. */
  limitAnswer(res: Response, json: unknown, label: string): void {
    if (res.status !== 429 && res.status !== 403) return;
    const message = isObject(json) ? own(json, "message") : undefined;
    const retry = headerInt(res.headers, "retry-after");
    const primary = headerInt(res.headers, "x-ratelimit-remaining") === 0;
    const secondary = typeof message === "string" && /secondary rate limit/i.test(message);
    if (res.status === 403 && retry === undefined && !primary && !(typeof message === "string" && /rate limit/i.test(message))) return;
    const which = primary && !secondary ? `the installation's limit of requests an hour${resetText(this.rate)}` : "a secondary rate limit";
    this.stopped = `${label} answered HTTP ${res.status}, ${which}${retry !== undefined ? ` (retry-after ${retry} s)` : ""}: this run makes no more GitHub calls, and the next run goes on (ADR-0090 section 16).`;
    throw new LimitStop([this.stopped]);
  }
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
    /** The run's pacer, shared by its clients (ADR-0090 section 16); none: no pace. */
    readonly pacer?: GithubPacer,
  ) {}

  private url(path: string, query: Record<string, string>): URL {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//")) throw new CheckFailed([`internal: ${path.slice(0, 60)} is not an API path.`]);
    const url = new URL(this.host.api + path);
    if (!url.href.startsWith(`${this.host.api}/`)) throw new CheckFailed([`internal: ${path.slice(0, 60)} leaves the API.`]);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url;
  }

  private async call(method: GithubMethod, path: string, query: Record<string, string>, body: unknown, allow: number[], keepBody = false, redirect: "error" | "manual" = "error"): Promise<GithubAnswer> {
    const label = `${method} ${path.length > 120 ? path.slice(0, 117) + "..." : path}`;
    this.pacer?.admit();
    if (method !== "GET") await this.pacer?.gap();
    let res: Response;
    try {
      res = await fetch(this.url(path, query), {
        method,
        redirect,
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
    this.pacer?.observe(res.headers);
    if (res.ok || (allow.includes(res.status) && !keepBody)) {
      const json = res.ok ? await readJson(res, label) : (await res.body?.cancel().catch(() => undefined), undefined);
      return { status: res.status, json, headers: res.headers };
    }
    const json = await readJson(res, label).catch(() => undefined);
    this.pacer?.limitAnswer(res, json, label);
    if (allow.includes(res.status)) return { status: res.status, json, headers: res.headers };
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
    return (await this.writeAnswer(method, path, body)).json;
  }

  /**
   * A write whose statuses in `allow` are answered, not thrown, with GitHub's JSON when it sent any (422 of a create
   * whose name is taken).
   */
  async writeAnswer(method: Exclude<GithubMethod, "GET">, path: string, body?: unknown, allow: number[] = []): Promise<GithubAnswer> {
    if (this.readOnly) throw new CheckFailed([`internal: ${method} ${path.slice(0, 120)} in plan mode.`]);
    this.pacer?.admit();
    this.writes.push({ method, label: `${method} ${path.slice(0, 120)}` });
    return this.call(method, path, {}, body, allow, true);
  }

  /** A GET whose statuses in `allow` are answered, not thrown, with GitHub's JSON when it sent any. */
  async getAnswer(path: string, query: Record<string, string> = {}, allow: number[] = []): Promise<GithubAnswer> {
    return this.call("GET", path, query, undefined, allow, true);
  }

  /**
   * A GET that answers GitHub's redirect instead of following it: 301 (a renamed repository's old name, ADR-0092 section
   * 4), 404, or the object. The only call that takes a redirect at all; it never follows one (redirect: "manual", whose
   * answer Node's fetch gives as it came), and any other redirect fails as every call's does.
   */
  async findMoved(path: string): Promise<GithubAnswer> {
    return this.call("GET", path, {}, undefined, [301, 404], true, "manual");
  }

  /**
   * A GraphQL query (POST /graphql below the same API base; GHE.com's is api.{subdomain}.ghe.com/graphql): its `data`.
   * A read, so allowed in plan mode, and never a mutation. GitHub answers a failed query 200 with `errors`: the first
   * one's message is the failure.
   */
  async graphql(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!/^\s*query\b/.test(query)) throw new CheckFailed(["internal: only a GraphQL query is sent, never a mutation."]);
    const a = await this.call("POST", "/graphql", {}, { query, variables }, []);
    const errors = isObject(a.json) ? own(a.json, "errors") : undefined;
    if (Array.isArray(errors) && errors.length) {
      const first = errors[0];
      const message = isObject(first) && typeof own(first, "message") === "string" ? (own(first, "message") as string) : "an error";
      throw new CheckFailed([`POST /graphql: ${message.replace(/\s+/g, " ").slice(0, 200)}`]);
    }
    const data = isObject(a.json) ? own(a.json, "data") : undefined;
    if (!isObject(data)) throw new CheckFailed(["POST /graphql: no data in GitHub's answer."]);
    return data;
  }
}
