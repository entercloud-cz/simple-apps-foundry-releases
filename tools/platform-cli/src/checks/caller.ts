import { lstatSync, readFileSync } from "node:fs";
import type { Context } from "../context.js";
import { parseCaller, renderCallerText } from "../github/caller.js";
import { githubCallerFile, githubRepository } from "../github/names.js";
import { parseAgentsMd } from "../repo/agent-files.js";
import { sameFileContent } from "../repo/render.js";
import { finding } from "../rules.js";
import type { Finding } from "../types.js";

/**
 * PC058 (ADR-0081 section 5): the caller file of a GitHub instance's app or website repository,
 * `.github/workflows/saf-delivery.yml`, is the platform's. Provisioning wrote it, and the organisation ruleset refuses a
 * push that changes it; this check tells the agent before the push.
 *
 * - **Changed:** when the file exists, it must be exactly what the platform writes (src/github/caller.ts
 *   renderCallerText) for the values it names (parseCaller), call the workflow of platform.yaml's kind (saf-website.yml
 *   for a website, saf-delivery.yml for an app) and name platform.yaml's app. The repository knows nothing of its instance,
 *   so the values come from the file itself: an older core release's caller is still the platform's. Line endings don't
 *   count: the seeded .gitattributes commits LF.
 * - **Missing:** only in a repository known to be a GitHub instance's, from its own files: the Delivery row of its
 *   AGENTS.md (a website's Publishing row) names the caller file (render.ts DELIVERY_TRIGGER). An Azure DevOps instance's
 *   AGENTS.md names none, and its repositories have no caller, so nothing is reported there.
 * - **Only an app's or a website's repository:** one with a platform.yaml or the platform's AGENTS.md (its Delivery or
 *   Publishing row). Core's own repository has neither, and its .github/workflows/saf-delivery.yml is the reusable
 *   workflow the callers call, not a caller.
 */
export function checkCallerFile(ctx: Context): Finding[] {
  const file = githubCallerFile();
  const website = ctx.kind === "website";
  // Without a readable platform.yaml (PC001) the kind and the app are unknown: only the file itself is compared.
  const manifest = ctx.manifest.data;
  const app = typeof manifest?.app === "string" ? manifest.app : undefined;
  const agentsMd = ctx.readText("AGENTS.md");
  const facts = agentsMd === undefined ? {} : parseAgentsMd(agentsMd);
  if (!ctx.manifest.exists && facts.callerFile === undefined) return [];
  let st;
  try {
    st = lstatSync(ctx.abs(file));
  } catch {
    if (facts.callerFile !== true) return [];
    const message = `${file} is missing, and AGENTS.md says a push starts the ${website ? "publishing" : "delivery"} through it: the platform wrote it, and nothing ${website ? "publishes" : "delivers"} without it.`;
    return [callerFinding("missing", message, facts.defaultBranch)];
  }
  const detail = changedDetail(st.isFile() ? readFileSync(ctx.abs(file), "utf8") : undefined, manifest ? website : undefined, app);
  return detail ? [callerFinding("changed", `${file} is not the platform's file as provisioning wrote it: ${detail}.`, facts.defaultBranch)] : [];
}

/**
 * Why the caller's text isn't the platform's, or undefined when it is. `text` undefined: not a plain file; `website` and
 * `app` undefined: platform.yaml doesn't say.
 */
function changedDetail(text: string | undefined, website: boolean | undefined, app: string | undefined): string | undefined {
  if (text === undefined) return "it is not a plain file (a folder or a symbolic link)";
  const v = parseCaller(text);
  if (!v) return "it can't be read as the platform's caller (its first line, the push branches or the call of core's workflow at a release tag)";
  let rendered: string;
  try {
    rendered = renderCallerText(v);
  } catch {
    return "it names a repository or core the platform doesn't have";
  }
  if (!sameFileContent(Buffer.from(text, "utf8"), Buffer.from(rendered, "utf8"))) return `it differs from what the platform writes for ${githubRepository(v.prefix, v.slug)} at core ${v.coreVersion}`;
  if (website !== undefined && v.website !== website) return `it calls core's ${v.website ? "saf-website.yml, a website's" : "saf-delivery.yml, an app's"} workflow, and platform.yaml says this repository is ${website ? "a website's" : "an app's"}`;
  if (app !== undefined && v.slug !== app) return `it is the caller of ${githubRepository(v.prefix, v.slug)}, and platform.yaml's app is ${app}`;
  return undefined;
}

/**
 * `git checkout` of the caller from the default branch, quoted: a website's AGENTS.md names that branch, an app's
 * doesn't (main, or its own).
 */
function restoreCommand(defaultBranch: string | undefined): string {
  const command = `"git checkout origin/${defaultBranch ?? "main"} -- ${githubCallerFile()}"`;
  return defaultBranch ? command : `${command} (with the default branch's name instead of main, if it has another)`;
}

function callerFinding(cause: "changed" | "missing", message: string, defaultBranch: string | undefined): Finding {
  const file = githubCallerFile();
  const restore = restoreCommand(defaultBranch);
  return finding("PC058", {
    message,
    file,
    hint: `The file is the platform's: never edit, rename, move or delete it. Restore it from the default branch with ${restore}. A changed copy gets no Azure token, and the repository's ruleset refuses the push.`,
    aiPrompt: `${message} The file is the platform's: don't edit, rename, move or delete it, and don't write one yourself. Run "git fetch origin", restore it from the default branch with ${restore}, run "platform check", and commit the restored file with my OK. A changed copy gets no Azure token, and the repository's ruleset refuses the push.`,
    fingerprintSeed: `${cause}|${file}`,
  });
}
