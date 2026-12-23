import { isObject, own } from "../pipeline/common.js";

/**
 * The `platform environment` commands that read a names snapshot (`--names`, US17.31): the names template of
 * infra/platform/pipeline/ whose snapshot the platform pipeline passes each, and every output the command reads from it.
 * A command sees only these outputs (namesOutputs), and test/environment.test.ts holds each to its template's outputs.
 * check-templates.py E05 reads each command's template from here (keep the form `"<command>": { template: "<file>"`)
 * and holds the snapshot the pipeline passes as `--names` to it.
 */
export const NAMES_READERS = {
  "roles-check": { template: "platform-names.bicep", outputs: ["customRoles"] },
  "cae-network": { template: "platform-names.bicep", outputs: ["managedEnvironments"] },
  "demo-removal": {
    template: "demo-names.bicep",
    outputs: [
      "platformResourceGroup",
      "platformRegistry",
      "environmentVaultPublic",
      "demoResourceGroup",
      "demoIdentity",
      "demoEasyAuthSecret",
      "demoDnsOwner",
      "frontDoorProfile",
      "frontDoorEndpoint",
      "frontDoorDemoOriginGroup",
      "frontDoorDemoOrigin",
      "frontDoorDemoRoute",
    ],
  },
} as const;

export type NamesReader = keyof typeof NAMES_READERS;
export type NamesOutputs<C extends NamesReader> = Partial<Record<(typeof NAMES_READERS)[C]["outputs"][number], unknown>>;

/** The outputs of a names snapshot that `command` reads, and no other; undefined when `names` has no outputs object. */
export function namesOutputs<C extends NamesReader>(command: C, names: unknown): NamesOutputs<C> | undefined {
  const outputs = isObject(names) ? own(names, "outputs") : undefined;
  if (!isObject(outputs)) return undefined;
  const read: readonly string[] = NAMES_READERS[command].outputs;
  return Object.fromEntries(read.filter((k) => Object.hasOwn(outputs, k)).map((k) => [k, outputs[k]])) as NamesOutputs<C>;
}
