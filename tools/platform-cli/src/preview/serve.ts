/**
 * A website's own preview server (ADR-0080, amended 2026-11-30): `platform preview` in a website's repository serves public/
 * itself, as the platform publishes it, so no npm and no dev server are needed. Only on 127.0.0.1, only GET and HEAD,
 * only files inside the folder (no link is followed out of it), with the Content-Type the platform sets and
 * `Cache-Control: no-cache`. A folder answers with its index.html, an address the website doesn't have with 404.html
 * and the status 404, as Storage static website does.
 */
import { createReadStream, existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative, resolve, sep } from "node:path";
import { CACHE_SHORT, WEBSITE_CONTENT_TYPES, extensionOf } from "../website.js";

export interface WebsiteServer {
  url: URL;
  close(): Promise<void>;
}

/**
 * True when every folder and file name of `rel` (a path below `root`) is spelled as its folder lists it. Windows and
 * macOS find `About.html` when the file is `about.html`; the published website doesn't (Azure Storage names are
 * case-sensitive), so the preview must not either. On a case-sensitive file system a path that exists always passes.
 */
export function spelledAsOnDisk(root: string, rel: string, list: (dir: string) => string[] = (d) => readdirSync(d)): boolean {
  let dir = root;
  for (const name of rel.split(/[\\/]/).filter((s) => s !== "" && s !== ".")) {
    let names: string[];
    try {
      names = list(dir);
    } catch {
      return false;
    }
    if (!names.some((n) => n.normalize("NFC") === name.normalize("NFC"))) return false;
    dir = join(dir, name);
  }
  return true;
}

/**
 * The file a request path names below `root`, or undefined (outside the folder, a link out of it, missing, or spelled
 * in another case than the file is).
 */
export function websiteFileFor(root: string, urlPath: string, indexDocument = "index.html"): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(urlPath.split(/[?#]/)[0]!);
  } catch {
    return undefined;
  }
  if (path.includes("\0")) return undefined;
  const abs = resolve(root, `.${path.startsWith("/") ? path : `/${path}`}`);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || rel.split(sep).some((s) => s === "..")) return undefined;
  const candidate = path.endsWith("/") ? join(abs, indexDocument) : abs;
  const pick = (p: string): string | undefined => {
    if (!existsSync(p)) return undefined;
    if (!spelledAsOnDisk(root, relative(root, p))) return undefined;
    const real = realpathSync(p);
    const realRoot = realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined;
    const st = lstatSync(real);
    if (st.isDirectory()) return pick(join(p, indexDocument));
    return st.isFile() ? real : undefined;
  };
  return pick(candidate);
}

/** Serves `root` (a website's public/) on 127.0.0.1 at `port` (0: any free port) until close(). */
export async function serveWebsite(root: string, opts: { port?: number; indexDocument?: string; notFoundDocument?: string } = {}): Promise<WebsiteServer> {
  const index = opts.indexDocument ?? "index.html";
  const notFound = opts.notFoundDocument ?? "404.html";
  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    let file = websiteFileFor(root, req.url ?? "/", index);
    let status = 200;
    if (!file) {
      file = websiteFileFor(root, `/${notFound}`, index);
      status = 404;
    }
    if (!file) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": CACHE_SHORT }).end("Not found (and public/ has no 404.html).\n");
      return;
    }
    const type = WEBSITE_CONTENT_TYPES[extensionOf(file)] ?? "application/octet-stream";
    res.writeHead(status, { "Content-Type": type, "Cache-Control": CACHE_SHORT, "X-Content-Type-Options": "nosniff" });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port ?? 0, "127.0.0.1", () => ok());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: new URL(`http://127.0.0.1:${port}/`),
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
