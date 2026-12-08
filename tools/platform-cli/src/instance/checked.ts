import { CheckFailed, MiB, readText } from "../pipeline/common.js";
import { parseInstanceText } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { parseYaml } from "../schema.js";
import { instanceSelfChecks } from "../validate-instance.js";
import type { InstanceSelfView } from "../validate-instance.js";

/**
 * instance.yaml as `platform validate instance` accepts it: YAML syntax and instance.schema.json (parseInstanceText), then the
 * rules the schema can't express (instanceSelfChecks). The names the onboarding commands compute (facts, inputs, plan, status,
 * sync) are only defined for such an instance: a file the current core rejects, such as a portal-only host written before
 * ADR-0084, would otherwise stop inside the naming code as an "internal error" instead of saying what is wrong with it. Throws
 * CheckFailed with the findings, one per problem.
 */
export function parseCheckedInstanceText(text: string): Instance {
  const instance = parseInstanceText(text);
  const parsed = parseYaml(text);
  const checks = instanceSelfChecks(parsed.data as InstanceSelfView, parsed);
  if (checks.length) {
    throw new CheckFailed(checks.map((c) => `instance.yaml ${c.line ? `line ${c.line}: ` : ""}${c.path}: ${c.message}${c.checkId ? ` (platform rules --explain ${c.checkId})` : ""}`));
  }
  return instance;
}

/** parseCheckedInstanceText on a file. */
export function loadCheckedInstanceFile(path: string): Instance {
  return parseCheckedInstanceText(readText(path, 4 * MiB, "instance.yaml"));
}
