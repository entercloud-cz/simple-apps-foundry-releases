/**
 * ADR-0080: the files of a public website (platform.yaml `kind: website`). Only for a website; an app's
 * repository never runs this group. The rules of what may be published are website.ts's, the same the
 * delivery's scan job applies to the built content (`platform pipeline website-manifest`), so a laptop and
 * the pipeline judge the same files the same way.
 *
 *   PC070  the published folder (website.output; default public, or dist for npm) is missing (build none),
 *          outside the repository, or the repository itself (it would publish platform.yaml, AGENTS.md, ...);
 *   PC071  index.html or 404.html is missing at the folder's top. The app definition may name others
 *          (app.yaml website.*Document); the repository doesn't know them, so the pipeline checks those;
 *   PC072  a file there may not be published: hidden, not a web file, not a plain address, a link, or more
 *          than the limits (website.ts websiteFiles);
 *   PC073  build npm: package.json with a `build` script and a committed lockfile (`npm ci` needs it).
 *
 * build npm: the folder exists only after `npm run build`. When it does (a local build, or the pipeline's
 * check after its build), PC071 and PC072 apply to it as to a plain folder; when it doesn't, a note says so.
 */
import { existsSync, lstatSync } from "node:fs";
import type { Context } from "../context.js";
import { finding } from "../rules.js";
import type { CheckResult, Finding } from "../types.js";
import { WEBSITE_DOCUMENT_DEFAULTS } from "../validate-app.js";
import { websiteDocumentProblems, websiteFiles } from "../website.js";

/** At most this many PC072 findings; the rest are counted in one more. */
const MAX_CONTENT_FINDINGS = 50;

export function checkWebsite(ctx: Context): CheckResult {
  const findings: Finding[] = [];
  const notes: string[] = [];
  const build = ctx.websiteBuild;
  const output = ctx.websiteOutputRel.replace(/\/+$/, "");
  const where = `website.output "${output}"`;

  if (build === "npm") findings.push(...npmBuild(ctx));

  if (!ctx.isInside(output) || output === "" || output === ".") {
    findings.push(
      finding("PC070", {
        message: `${where} must be a folder inside the repository, not the repository itself.`,
        file: "platform.yaml",
        hint: "The website is one folder (public/ by default): only its files are published, never the repository's own files such as platform.yaml or AGENTS.md.",
        aiPrompt: "In platform.yaml set website.output to the folder that holds the website (public for website.build none, dist for npm), a folder inside the repository and not the repository itself; move the website's files there if needed. Then run platform check.",
      }),
    );
    return { group: "website", findings };
  }

  const abs = ctx.abs(output);
  const isDir = existsSync(abs) && lstatSync(abs).isDirectory();
  if (!isDir) {
    if (build === "npm") {
      notes.push(`${output}/ doesn't exist yet: run npm run build to check the built website here; the pipeline checks it after its own build.`);
      return { group: "website", findings, notes };
    }
    findings.push(
      finding("PC070", {
        message: `The folder ${output}/ (${where}) doesn't exist, so there is no website to publish.`,
        file: "platform.yaml",
        hint: "Put the website's files (index.html, 404.html, css/, images/ ...) into that folder, or set website.output to the folder that has them.",
        aiPrompt: `The website's published folder ${output}/ is missing. Find where the website's pages are in the repository and either move them into ${output}/ or set website.output in platform.yaml to that folder (not the repository root). It must hold index.html and 404.html at its top. Then run platform check.`,
      }),
    );
    return { group: "website", findings };
  }

  const { files, problems } = websiteFiles(abs, build);
  for (const p of problems.slice(0, MAX_CONTENT_FINDINGS)) {
    const m = /^(.+?): /.exec(p);
    const file = m && !m[1]!.includes(" ") ? `${output}/${m[1]}` : undefined;
    findings.push(
      finding("PC072", {
        message: p,
        ...(file ? { file } : {}),
        hint: "Only web files meant for the public go on a website: no hidden files, data files, keys or archives, plain file names, at most 10,000 files and 500 MB (skill website-content).",
        aiPrompt: `A file in the website's published folder ${output}/ may not be published: ${p} Load the skill website-content. If the file is meant for the public, rename or convert it (a plain name; a web file type such as a PDF or an image); if it isn't, remove it from ${output}/ and never publish it. Then run platform check.`,
        fingerprintSeed: `PC072|${file ?? p.slice(0, 60)}`,
      }),
    );
  }
  if (problems.length > MAX_CONTENT_FINDINGS) {
    findings.push(
      finding("PC072", {
        message: `${problems.length - MAX_CONTENT_FINDINGS} more file(s) in ${output}/ may not be published.`,
        hint: "Fix the files above, then run platform check again for the rest.",
        aiPrompt: `Run platform check, fix every PC072 finding in ${output}/ as the skill website-content says, and repeat until none is left.`,
      }),
    );
  }
  for (const p of websiteDocumentProblems(files, WEBSITE_DOCUMENT_DEFAULTS)) {
    const doc = p.split(" ")[0] as string;
    findings.push(
      finding("PC071", {
        message: `${output}/${p}`,
        file: `${output}/${doc}`,
        hint: "Every website needs index.html (the start page) and 404.html (the page for an address the website doesn't have) at the top of its published folder.",
        aiPrompt: `The website's published folder ${output}/ has no ${doc} at its top. Load the skill website-content and add it there, in the look of the other pages (${doc === "404.html" ? "a short 'page not found' page with root-relative links (/css/site.css, /) and a link to the start page" : "the start page"}). Then run platform check.`,
      }),
    );
  }
  notes.push(`${files.length} file(s) in ${output}/ checked (website.build ${build}).`);
  return { group: "website", findings, notes };
}

function npmBuild(ctx: Context): Finding[] {
  const out: Finding[] = [];
  const text = ctx.readText("package.json");
  let build: unknown;
  try {
    build = text === undefined ? undefined : (JSON.parse(text) as { scripts?: { build?: unknown } }).scripts?.build;
  } catch {
    build = undefined;
  }
  if (typeof build !== "string" || !build.trim()) {
    out.push(
      finding("PC073", {
        message: text === undefined ? "website.build is npm, and the repository has no package.json." : "website.build is npm, and package.json has no build script (scripts.build).",
        file: text === undefined ? "platform.yaml" : "package.json",
        hint: "The pipeline runs npm ci --ignore-scripts and npm run build: package.json needs a build script (the starter's is vite build).",
        aiPrompt: "This website is built with npm (platform.yaml website.build: npm). Load the skill website-publish: package.json needs scripts.build (the starter uses \"vite build\" with vite.config.js writing dist/), or set website.build back to none to publish public/ as it is. Then run platform check.",
      }),
    );
  }
  if (!ctx.exists("package-lock.json") && !ctx.exists("npm-shrinkwrap.json")) {
    out.push(
      finding("PC073", {
        message: "website.build is npm, and package-lock.json isn't committed.",
        file: "package.json",
        hint: "The pipeline installs exactly what the lockfile says (npm ci), and the scan reads the libraries' versions from it.",
        aiPrompt: "Run npm install in the repository root to create package-lock.json, check that npm run build works, and commit package-lock.json with the user's OK. Then run platform check.",
      }),
    );
  }
  return out;
}
