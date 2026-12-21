/**
 * `platform preview`: a look at the app's pages without the user's screen (dev-log 2026-11-24). A headless browser
 * with a fresh profile (never the user's browser, cookies or sign-ins) opens each path of the app running locally at
 * each width and writes a full-page screenshot, then lists what went wrong in the page: JavaScript errors, console
 * errors, failed requests and HTTP errors of the app's own address. The agent looks at the PNG files.
 *
 * The browser: --browser <path> or $SAF_BROWSER, else the installed Google Chrome, else Microsoft Edge (Playwright's
 * channels: nothing is downloaded). Only loopback addresses: the app on this computer, never an environment.
 * playwright-core is loaded only by this command.
 *
 * In a public website's repository (platform.yaml kind: website, ADR-0080 amended 2026-11-30) it serves public/ itself
 * (preview/serve.ts) and screenshots that, so no npm and no dev server are needed; `--serve` only serves it, for the user to
 * open the printed address.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UsageError } from "../allowlist.js";
import { neutralize } from "../neutralize.js";
import { appManifestKind } from "../repo/agent-files.js";
import { WEBSITE_FOLDER } from "../website.js";
import { serveWebsite } from "./serve.js";
import type { WebsiteServer } from "./serve.js";

const out = (s: string): void => void process.stdout.write(neutralize(s));

export const PREVIEW_HELP = `platform preview [--url <local address>] [--path <path>]... [--width <px>]... [--out <dir>]
                         [--browser <path>] [--timeout <seconds>] [--serve [--port <n>]]
                                            screenshots of the app running locally, in a headless browser
                                            with a fresh profile (default --url http://localhost:5173,
                                            the first page, --width 1280 and 390): the PNG files and the
                                            page's errors; exit 0 clean, 1 errors in a page, 2 usage or no
                                            browser. --path settings is the page /settings and --path . the
                                            first page: no leading slash is needed, and Git Bash on Windows
                                            would rewrite one.
                                            In a website's repository: public/ served by the CLI itself
                                            (no --url); --serve only serves it until Ctrl+C`;

export interface PreviewProblem {
  path: string;
  width: number;
  kind: "load" | "pageerror" | "console" | "request" | "http";
  text: string;
}

export interface PreviewResult {
  shots: { path: string; width: number; file: string }[];
  problems: PreviewProblem[];
}

/**
 * A --path value as a path of the app. `settings` and `/settings` name the same page, and `.` or an empty value the
 * first one: Git Bash on Windows rewrites an argument that starts with a slash into a Windows folder
 * (`/settings` arrives as `C:/Program Files/Git/settings`), so the form without it works in every shell.
 */
export function previewPath(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    throw new UsageError(`--path "${value.slice(0, 60)}" is a folder on this computer, not a page: Git Bash rewrites a path that starts with /. Write it without the slash (--path settings), and --path . for the first page.`);
  }
  const path = value === "" || value === "." ? "/" : value.startsWith("/") ? value : `/${value.replace(/^\.\//, "")}`;
  if (path.startsWith("//") || path.includes("\\") || path.length > 200) throw new UsageError(`--path "${value.slice(0, 40)}" must be a path of the app: settings, or /settings.`);
  return path;
}

/** The app's local address: http(s) on localhost, 127.0.0.1 or [::1] only. */
export function localUrl(value: string): URL {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new UsageError(`--url "${value.slice(0, 80)}" is not an address (http://localhost:5173).`);
  }
  if (!["http:", "https:"].includes(u.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.username || u.password) {
    throw new UsageError("--url must be the app running on this computer (http://localhost:<port>): platform preview never opens an environment or another site.");
  }
  return u;
}

/** dashboard/plans?x=1 -> dashboard-plans; / -> home. */
export function shotName(path: string, width: number): string {
  const base = path.split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "home";
  return `${base}-${width}.png`;
}

/** One line of untrusted page text: no control characters, bounded. */
function line(s: string): string {
  const clean = s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
}

/*
 * The part of playwright-core this command uses, typed here: playwright-core is an optional dependency that the
 * pipelines (`npm ci --omit=optional`) and the portal's image leave out, so the CLI must compile without its types.
 * The module is imported by a name in a variable, which TypeScript doesn't resolve.
 */
interface PwConsoleMessage {
  type(): string;
  text(): string;
}
interface PwRequest {
  url(): string;
  method(): string;
  failure(): { errorText: string } | null;
}
interface PwResponse {
  status(): number;
  url(): string;
  request(): PwRequest;
}
interface PwPage {
  on(event: "pageerror", fn: (e: Error) => void): void;
  on(event: "console", fn: (m: PwConsoleMessage) => void): void;
  on(event: "requestfailed", fn: (r: PwRequest) => void): void;
  on(event: "response", fn: (r: PwResponse) => void): void;
  goto(url: string, opts: { waitUntil: "networkidle"; timeout: number }): Promise<unknown>;
  screenshot(opts: { path: string; fullPage: boolean; timeout: number }): Promise<unknown>;
  close(): Promise<void>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface Browser {
  newContext(opts: { viewport: { width: number; height: number }; deviceScaleFactor: number }): Promise<PwContext>;
  close(): Promise<void>;
}
interface PwChromium {
  launch(opts: { headless: boolean; executablePath?: string; channel?: string }): Promise<Browser>;
}
const PLAYWRIGHT = "playwright-core";

async function launch(executable: string | undefined): Promise<Browser> {
  let chromium: PwChromium;
  try {
    ({ chromium } = (await import(PLAYWRIGHT)) as { chromium: PwChromium });
  } catch {
    // An optional dependency of the CLI (the portal's image leaves it out): an install without it can't preview.
    throw new UsageError("platform preview needs playwright-core, an optional dependency of the platform CLI: install the CLI again without --omit=optional.");
  }
  if (executable) return chromium.launch({ headless: true, executablePath: executable });
  const tried: string[] = [];
  for (const channel of ["chrome", "msedge"]) {
    try {
      return await chromium.launch({ headless: true, channel });
    } catch (e) {
      tried.push(`${channel}: ${line(e instanceof Error ? e.message.split("\n")[0]! : String(e))}`);
    }
  }
  throw new UsageError(`No browser found (${tried.join("; ")}). Install Google Chrome or Microsoft Edge, or pass --browser <path to chrome, chromium or msedge> (or set SAF_BROWSER).`);
}

export async function preview(opts: { url: URL; paths: string[]; widths: number[]; out: string; browser?: string; timeoutMs: number; expect404?: boolean }): Promise<PreviewResult> {
  const browser = await launch(opts.browser);
  const result: PreviewResult = { shots: [], problems: [] };
  try {
    for (const width of opts.widths) {
      // A fresh context per width: no cookies or storage from the user's own browser, nothing kept.
      const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: 1 });
      try {
        for (const path of opts.paths) {
          const page = await context.newPage();
          const add = (kind: PreviewProblem["kind"], text: string) => result.problems.push({ path, width, kind, text: line(text) });
          page.on("pageerror", (e) => add("pageerror", e.message));
          page.on("console", (m) => {
            // "Failed to load resource" repeats a failed response, which the handlers below report for the app's
            // own address (and a missing favicon is no error of the page).
            if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) add("console", m.text());
          });
          page.on("requestfailed", (r) => {
            if (new URL(r.url()).origin === opts.url.origin) add("request", `${r.method()} ${new URL(r.url()).pathname}: ${r.failure()?.errorText ?? "failed"}`);
          });
          const target = new URL(path, opts.url);
          page.on("response", (r) => {
            // A website answers an address it doesn't have with its 404 page: asked for on purpose, that is no error.
            if (opts.expect404 && r.status() === 404 && r.url() === target.href) return;
            if (r.status() >= 400 && new URL(r.url()).origin === opts.url.origin) add("http", `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
          });
          try {
            await page.goto(target.href, { waitUntil: "networkidle", timeout: opts.timeoutMs });
          } catch (e) {
            add("load", e instanceof Error ? e.message.split("\n")[0]! : String(e));
          }
          const file = join(opts.out, shotName(path, width));
          try {
            await page.screenshot({ path: file, fullPage: true, timeout: opts.timeoutMs });
            result.shots.push({ path, width, file });
          } catch (e) {
            add("load", `no screenshot: ${e instanceof Error ? e.message.split("\n")[0]! : String(e)}`);
          }
          await page.close();
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return result;
}

export async function cmdPreview(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      path: { type: "string", multiple: true },
      width: { type: "string", multiple: true },
      out: { type: "string" },
      browser: { type: "string" },
      timeout: { type: "string", default: "30" },
      serve: { type: "boolean", default: false },
      port: { type: "string" },
    },
  });
  if (positionals.length > 0) throw new UsageError("platform preview takes no positional arguments: --url, --path, --width.");
  // A public website (platform.yaml kind: website, ADR-0080 amended 2026-11-30): its public/ is served here, no dev server.
  const website = values.url === undefined && appManifestKind(process.cwd()) === "website";
  if (values.serve && !website) throw new UsageError("--serve is for a website's repository (platform.yaml kind: website): it serves public/.");
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port is a port number, 1 to 65535 (default: any free port).");
  let server: WebsiteServer | undefined;
  if (website) {
    const root = resolve(process.cwd(), WEBSITE_FOLDER);
    if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new UsageError("This website has no folder public/: there is nothing to preview (platform check says more).");
    server = await serveWebsite(root, { port });
    if (values.serve) {
      out(`Serving public/ at ${server.url.href} (as the platform publishes it). Stop with Ctrl+C.\n`);
      await new Promise<void>((done) => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
      await server.close();
      return 0;
    }
  }
  const url = server ? server.url : localUrl(values.url ?? "http://localhost:5173");
  const paths = (values.path ?? ["/"]).map(previewPath);
  const widths = (values.width ?? ["1280", "390"]).map(Number);
  if (widths.some((w) => !Number.isInteger(w) || w < 320 || w > 3840)) throw new UsageError("--width is whole pixels, 320 to 3840.");
  const timeout = Number(values.timeout);
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 300) throw new UsageError("--timeout is whole seconds, 5 to 300.");
  const dir = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), "platform-preview-"));
  mkdirSync(dir, { recursive: true });
  const browser = values.browser ?? (process.env.SAF_BROWSER || undefined);
  let r: PreviewResult;
  try {
    r = await preview({ url, paths, widths, out: dir, ...(browser ? { browser } : {}), timeoutMs: timeout * 1000, ...(server ? { expect404: true } : {}) });
  } finally {
    await server?.close();
  }
  for (const s of r.shots) out(`screenshot  ${s.width}px  ${s.path}  ${s.file}\n`);
  for (const p of r.problems) out(`PROBLEM     ${p.width}px  ${p.path}  ${p.kind}: ${p.text}\n`);
  out(r.problems.length === 0 ? `OK  ${r.shots.length} screenshot(s), no errors in the pages. Look at the files above.\n` : `${r.problems.length} problem(s) in the pages: fix them, then run platform preview again.\n`);
  return r.problems.length === 0 ? 0 : 1;
}
