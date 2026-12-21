import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MiB } from "./pipeline/common.js";

/**
 * The content of a public website (ADR-0080): what may be published, how each file is served, and the
 * content hash the delivery promotes by (sections 3, 8 and 9). One module for both readers, so a laptop
 * and the pipeline judge the same files the same way: `platform check` (the website rules) and the
 * delivery's trusted scan job (`platform pipeline website-manifest`), which writes site-files.json from
 * websiteFiles() and the content hash from websiteContentHash().
 *
 * Hard rule 7: a website publishes only the files of its folder public/. Everything here refuses what looks like data or
 * secrets rather than guessing: hidden files (except .well-known/), file types outside the web's, names that
 * aren't plain URL paths, links and special files.
 */

/** The platform's limits for one website (ADR-0080 section 8). A single file's limit is PC032's (WEBSITE_MAX_FILE_MB). */
export const WEBSITE_LIMITS = { maxFiles: 10_000, maxBytes: 500 * MiB, maxPathLength: 512 } as const;

/**
 * The folder a website publishes, as it is (ADR-0080, amended 2026-11-30: plain files, no build). It is fixed: platform.yaml
 * names no folder, and `website.output` (or `website.build`) there is reported by PC074.
 */
export const WEBSITE_FOLDER = "public";

/**
 * The largest single file of a website, in MB (PC032 for a website, amended 2026-11-30): a PDF brochure or a short video
 * publishes, within WEBSITE_LIMITS.maxBytes in all. Below the 64 MiB that `az storage blob upload-batch` puts in one
 * request, so Blob Storage keeps each file's Content-MD5 (WEB-13).
 */
export const WEBSITE_MAX_FILE_MB = 50;

/**
 * The file types a website may publish, by extension (lower case), with the Content-Type the delivery sets.
 * Anything else is refused: data files (.csv, .sql, .db, .xlsx), keys and certificates (.pem, .key, .pfx),
 * archives and executables don't belong on a public website.
 */
export const WEBSITE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wasm: "application/wasm",
};

/**
 * Cache-Control of every file of a website, HTML included (ADR-0080 section 9, amended 2026-11-29 and 2026-11-30): Front Door
 * doesn't cache a response with no-cache (Microsoft Learn, Front Door caching: "private, no-cache, and no-store ... Front
 * Door honors these header values and doesn't cache the responses"), and a browser asks the origin again before it uses its
 * copy, so a publish shows at once. Without a build there are no hashed assets to cache longer. Verify in sandbox: WEB-5.
 */
export const CACHE_SHORT = "no-cache";

/** One path segment: URL-safe characters, no leading dot (hidden files), no spaces. */
const SEGMENT_RE = /^[A-Za-z0-9_~@+-][A-Za-z0-9._~@+-]*$/;

/** The extension of a path (lower case, without the dot), or "" without one. */
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Why a path (relative, "/"-separated) may not be published, or undefined. .well-known/ is the one hidden
 * folder a website may have (security.txt, and the like).
 */
export function websitePathProblem(path: string): string | undefined {
  if (path.length > WEBSITE_LIMITS.maxPathLength) return `${path.slice(0, 60)}...: the path is longer than ${WEBSITE_LIMITS.maxPathLength} characters.`;
  const segs = path.split("/");
  for (const [i, seg] of segs.entries()) {
    if (i === 0 && seg === ".well-known" && segs.length > 1) continue;
    if (seg.startsWith(".")) return `${path}: hidden files and folders are not published (they often hold secrets, like .env or .git); only .well-known/ may be.`;
    if (!SEGMENT_RE.test(seg)) return `${path}: use only letters, digits and - _ . ~ @ + in file and folder names (no spaces or other characters), so the address works everywhere.`;
  }
  const ext = extensionOf(path);
  if (!Object.hasOwn(WEBSITE_CONTENT_TYPES, ext)) {
    return `${path}: a .${ext || "(no extension)"} file is not a web file a website may publish (allowed: ${Object.keys(WEBSITE_CONTENT_TYPES).join(", ")}). Data, keys and archives never go on a public website.`;
  }
  return undefined;
}

/** One published file (site-files.json, ADR-0080 section 8). */
export interface WebsiteFile {
  path: string;
  sha256: string;
  size: number;
  contentType: string;
  cacheControl: string;
}

/**
 * The files under `dir` (the content of public/), sorted by path, with their hash, type and cache class, plus
 * the problems that stop a publication. Never follows a link: a symbolic link, a socket or a device is a
 * problem, so the content can't point outside the folder.
 */
export function websiteFiles(dir: string): { files: WebsiteFile[]; problems: string[] } {
  const files: WebsiteFile[] = [];
  const problems: string[] = [];
  let total = 0;
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        problems.push(`${childRel}: links are not published; copy the file instead.`);
        continue;
      }
      if (st.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (!st.isFile()) {
        problems.push(`${childRel}: only plain files are published.`);
        continue;
      }
      if (files.length >= WEBSITE_LIMITS.maxFiles) {
        problems.push(`the website has more than ${WEBSITE_LIMITS.maxFiles} files, the platform's limit.`);
        return;
      }
      const problem = websitePathProblem(childRel);
      if (problem) {
        problems.push(problem);
        continue;
      }
      total += st.size;
      const data = readFileSync(childAbs);
      files.push({
        path: childRel,
        sha256: createHash("sha256").update(data).digest("hex"),
        size: st.size,
        contentType: WEBSITE_CONTENT_TYPES[extensionOf(childRel)]!,
        cacheControl: CACHE_SHORT,
      });
    }
  };
  walk(dir, "");
  if (total > WEBSITE_LIMITS.maxBytes) problems.push(`the website holds ${Math.ceil(total / MiB)} MB, more than the platform's limit of ${WEBSITE_LIMITS.maxBytes / MiB} MB.`);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, problems };
}

/** What a website's top must hold: the index and 404 documents of its app definition. */
export function websiteDocumentProblems(files: readonly Pick<WebsiteFile, "path">[], docs: { indexDocument: string; notFoundDocument: string }): string[] {
  const have = new Set(files.map((f) => f.path));
  const out: string[] = [];
  if (!have.has(docs.indexDocument)) out.push(`${docs.indexDocument} is missing at the top of the website: it is the page people see first.`);
  if (!have.has(docs.notFoundDocument)) out.push(`${docs.notFoundDocument} is missing at the top of the website: it is the page for an address the website doesn't have.`);
  return out;
}

/**
 * The content hash (ADR-0080 section 8): SHA-256 over the canonical file list, one line per file sorted by
 * path ("<sha256> <size> <contentType>\t<cacheControl>\t<path>"). The same files served the same way always
 * give the same hash, so production gets exactly what was tested, as an image by its digest.
 */
export function websiteContentHash(files: readonly WebsiteFile[]): string {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.sha256} ${f.size} ${f.contentType}\t${f.cacheControl}\t${f.path}\n`)
    .join("");
  return `sha256:${createHash("sha256").update("saf-website-content v1\n").update(lines).digest("hex")}`;
}
