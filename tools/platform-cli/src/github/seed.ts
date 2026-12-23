import { CheckFailed, UsageError } from "../pipeline/common.js";
import type { Instance } from "../provisioning/model.js";
import { THEME_CUSTOM, THEME_NONE } from "../themes.js";
import { renderRepoFiles } from "../repo/render.js";
import type { AppData } from "../validate-app.js";
import { CALLER_FILE, callerWorkflow, renderCaller } from "./caller.js";

/**
 * The seed of an app or website repository on a GitHub instance (ADR-0090 section 7): the one commit the unit github
 * writes on top of GitHub's first commit, the starter of the app's repository.template (`platform repo render`: a stack
 * for an app, static for a website) and the caller file (src/github/caller.ts). The tree has these files only, so it
 * replaces GitHub's README.
 */

export interface SeedFile {
  path: string;
  content: Buffer;
  /** Content with a NUL byte or that isn't UTF-8: a blob of its own; text goes inline in the tree. */
  binary: boolean;
}

export interface Seed {
  files: SeedFile[];
  /** The commit's message. */
  message: string;
  /** What the plan's row says: the starter, its theme, the caller. */
  summary: string;
}

const isBinary = (b: Buffer): boolean => {
  if (b.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return false;
  } catch {
    return true;
  }
};

/** The files of the seed and its commit's message. `templatesDir`: templates/ of the core release (default: next to the CLI). */
export function seedOf(inst: Instance, app: AppData, opts: { templatesDir?: string; date?: string } = {}): Seed {
  const template = app.repository.template;
  if (!template || template === "byo") throw new CheckFailed([`${app.slug} has no starter (repository.template): a GitHub repository is always seeded from one (ADR-0086).`]);
  let rendered;
  try {
    rendered = renderRepoFiles(app, inst, { template, ...(opts.templatesDir ? { templatesDir: opts.templatesDir } : {}), ...(opts.date ? { date: opts.date } : {}) });
  } catch (e) {
    if (e instanceof UsageError) throw new CheckFailed([e.message]);
    throw e;
  }
  const files: SeedFile[] = rendered.files.filter((f) => f.change !== "delete").map((f) => ({ path: f.path, content: f.content, binary: isBinary(f.content) }));
  if (files.some((f) => f.path === CALLER_FILE)) throw new CheckFailed([`internal: the ${template} starter has a file ${CALLER_FILE}, the platform's caller.`]);
  files.push({ path: CALLER_FILE, content: Buffer.from(renderCaller(inst, app), "utf8"), binary: false });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const theme = rendered.theme === THEME_NONE ? "" : rendered.theme === THEME_CUSTOM ? " and placeholder theme files (custom)" : ` and the ${rendered.theme} theme`;
  const caller = `the caller ${CALLER_FILE} (core's ${callerWorkflow(app)} at ${inst.coreVersion})`;
  return {
    files,
    message: `Start ${app.slug} from the ${template} starter (core ${inst.coreVersion})${theme}\n\nRendered by platform repo render, with ${caller}, and committed by the instance's automation App (ADR-0090 section 7).`,
    summary: `one commit on GitHub's first: the ${template} starter${theme} and ${caller}, ${files.length} files`,
  };
}
