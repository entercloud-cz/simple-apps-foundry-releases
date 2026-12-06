/**
 * ADR-0080: the files of a public website (platform.yaml `kind: website`). Only for a website; an app's
 * repository never runs this group. The rules of what may be published are website.ts's, the same the
 * delivery's publish job applies to the content (`platform pipeline website-manifest`), so a laptop and
 * the pipeline judge the same files the same way.
 *
 * A website publishes the plain files of public/ as they are (amended 2026-11-30): no build, no other folder.
 *
 *   PC070  the folder public/ is missing (or is a link);
 *   PC071  index.html or 404.html is missing at the folder's top. The app definition may name others
 *          (app.yaml website.*Document); the repository doesn't know them, so the pipeline checks those;
 *   PC072  a file there may not be published: hidden, not a web file, not a plain address, a link, or more
 *          than the limits (website.ts websiteFiles);
 *   PC074  platform.yaml still has website.build or website.output, which nothing reads any more: a warning when
 *          they say what the platform does anyway (build none, the folder public), an error when they ask for an
 *          npm build or another folder (PC073, the npm build's own rule, is an alias of this one).
 */
import { existsSync, lstatSync } from "node:fs";
import type { Context } from "../context.js";
import { finding } from "../rules.js";
import type { CheckResult, Finding } from "../types.js";
import { WEBSITE_DOCUMENT_DEFAULTS } from "../validate-app.js";
import { WEBSITE_FOLDER, websiteDocumentProblems, websiteFiles } from "../website.js";

/** At most this many PC072 findings; the rest are counted in one more. */
const MAX_CONTENT_FINDINGS = 50;

export function checkWebsite(ctx: Context): CheckResult {
  const findings: Finding[] = [...retiredBuild(ctx)];
  const notes: string[] = [];
  const output = WEBSITE_FOLDER;

  const abs = ctx.abs(output);
  const isDir = existsSync(abs) && !lstatSync(abs).isSymbolicLink() && lstatSync(abs).isDirectory();
  if (!isDir) {
    findings.push(
      finding("PC070", {
        message: `The folder ${output}/ doesn't exist (or is a link), so there is no website to publish.`,
        file: `${output}/`,
        hint: "Put the website's files (index.html, 404.html, css/, images/ ...) into public/: the platform publishes exactly that folder.",
        aiPrompt: `The website's folder ${output}/ is missing. Find the website's pages in the repository and move them into ${output}/ (index.html and 404.html at its top). Then run platform check.`,
      }),
    );
    return { group: "website", findings };
  }

  const { files, problems } = websiteFiles(abs);
  for (const p of problems.slice(0, MAX_CONTENT_FINDINGS)) {
    const m = /^(.+?): /.exec(p);
    const file = m && !m[1]!.includes(" ") ? `${output}/${m[1]}` : undefined;
    findings.push(
      finding("PC072", {
        message: p,
        ...(file ? { file } : {}),
        hint: "Only web files meant for the public go on a website: no hidden files, data files, keys or archives, plain file names, at most 10,000 files and 500 MB (skill website-content).",
        aiPrompt: `A file in the website's folder ${output}/ may not be published: ${p} Load the skill website-content. If the file is meant for the public, rename or convert it (a plain name; a web file type such as a PDF or an image); if it isn't, remove it from ${output}/ and never publish it. Then run platform check.`,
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
        hint: "Every website needs index.html (the start page) and 404.html (the page for an address the website doesn't have) at the top of public/.",
        aiPrompt: `The website's folder ${output}/ has no ${doc} at its top. Load the skill website-content and add it there, in the look of the other pages (${doc === "404.html" ? "a short 'page not found' page with root-relative links (/css/site.css, /) and a link to the start page" : "the start page"}). Then run platform check.`,
      }),
    );
  }
  notes.push(`${files.length} file(s) in ${output}/ checked.`);
  return { group: "website", findings, notes };
}

/** PC074: platform.yaml's retired website.build and website.output (ADR-0080 amended 2026-11-30). */
function retiredBuild(ctx: Context): Finding[] {
  const site = ctx.manifest.data?.website;
  if (site === undefined || site === null || typeof site !== "object") return [];
  const build = (site as { build?: unknown }).build;
  const output = (site as { output?: unknown }).output;
  if (build === undefined && output === undefined) return [];
  const outputOk = output === undefined || String(output).replace(/\/+$/, "") === WEBSITE_FOLDER;
  const buildOk = build === undefined || build === "none";
  const harmless = outputOk && buildOk;
  return [
    finding("PC074", {
      severity: harmless ? "warning" : "error",
      message: harmless
        ? "platform.yaml still has website.build none or website.output public: the platform no longer reads them (a website publishes public/ as it is). Remove the website block when convenient; nothing else changes."
        : !buildOk
          ? `platform.yaml says website.build ${String(build).slice(0, 20)}: the platform no longer builds websites. Put the ready files into public/ and remove the website block.`
          : `platform.yaml says website.output ${String(output).slice(0, 60)}: a website publishes the folder public/. Move the pages there and remove the website block.`,
      file: "platform.yaml",
      hint: "A website publishes the plain files of public/ (HTML, CSS, JavaScript, images) as they are: platform.yaml needs only schemaVersion, app and kind: website.",
      aiPrompt: harmless
        ? "Remove the website: block (website.build and website.output) from platform.yaml: it changes nothing any more. Then run platform check and commit with my OK."
        : "This website was set up to be built (npm or Vite) or to publish another folder. The platform now publishes the plain files of public/ as they are. Put the ready pages, styles, scripts and images into public/ (index.html and 404.html at its top), remove the website: block from platform.yaml, and remove the build setup (package.json, package-lock.json, vite.config.js) only with my OK. Then run platform check.",
    }),
  ];
}
