import { PLATFORM_ENVIRONMENT } from "./hosts-apps.js";
import type { SchemaProblem } from "./schema.js";

/**
 * The checks of ADR-0084 that instance.schema.json itself makes (W1): the refused words for the name of an environment in the role
 * convention and for a token (`not` against $defs/refusedWords; the prefix is only warned about, validate-instance-change.ts), and the platform environment's role convention (`if` name platform, `then`
 * azureNames required and `convention` role). The schema's own messages are generic ("uses a value that is not allowed
 * here"), so `validateData("instance", ...)` passes its problems through here: each gets its check ID (explanations.ts
 * INSTANCE_CHECK_IDS: name-refused-word, platform-environment-role-convention) and a message that names the rule.
 * Nothing is decided here: a problem the schema didn't report is never added.
 */

const ENV_NAME = /^environments\[(\d+)\]\.name$/;
const TOKEN = /^environments\[(\d+)\]\.azureNames\.token$/;
const PLATFORM_AZURE_NAMES = /^environments\[(\d+)\](\.azureNames\.convention)?$/;

interface Data {
  environments?: { name?: unknown; azureNames?: { token?: unknown } }[];
}

const quoted = (v: unknown): string => (typeof v === "string" ? `"${v.slice(0, 20)}"` : "this value");

/** The same problems, a check ID and a rule-naming message on those of ADR-0084's schema rules. */
export function annotateInstanceProblems(problems: readonly SchemaProblem[], data: unknown): SchemaProblem[] {
  const d = (data ?? {}) as Data;
  return problems.map((p) => {
    const envName = ENV_NAME.exec(p.path);
    if (p.keyword === "not" && envName) {
      const word = d.environments?.[Number(envName[1])]?.name;
      return { ...p, checkId: "name-refused-word", message: `${quoted(word)} is a word that the names of Azure resources already contain (a type such as rg or kv, a role, a network mode or a name such as portal), so it can't be the name of an environment in the role convention, which every new environment is in (ADR-0084 section 4; a legacy environment is exempt). Choose another, such as test, dev or host.` };
    }
    const token = TOKEN.exec(p.path);
    if (p.keyword === "not" && token) {
      const word = d.environments?.[Number(token[1])]?.azureNames?.token;
      return { ...p, checkId: "name-refused-word", message: `${quoted(word)} is a word that the names of Azure resources already contain (a type such as rg or kv, a role, a network mode or a name such as portal), so it can't be a naming token (ADR-0084 section 4). Choose another, such as test, dev or host.` };
    }
    const platform = PLATFORM_AZURE_NAMES.exec(p.path);
    const missing = p.keyword === "required" && platform?.[2] === undefined && p.message.includes('"azureNames"');
    if (platform && d.environments?.[Number(platform[1])]?.name === PLATFORM_ENVIRONMENT && (missing || (p.keyword === "const" && platform[2] !== undefined))) {
      return { ...p, checkId: "platform-environment-role-convention", message: `the platform environment always has the role convention: write azureNames: { convention: role, token: ... } (ADR-0084 sections 1 and 2). There is no legacy platform environment.` };
    }
    return p;
  });
}
