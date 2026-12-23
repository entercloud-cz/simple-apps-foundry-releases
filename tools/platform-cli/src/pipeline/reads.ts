/**
 * What delivery reads of platform-config (ADR-0090 section 8): the one allow-list of the keys of instance.yaml and of
 * apps/{slug}/app.yaml that delivery's shared scripts (pipelines/shared/scripts/) read, through the platform CLI's
 * helpers they call, and through the run's parameters. On a GitHub instance delivery has no checkout of
 * platform-config: provisioning writes these keys, and the app's secrets-allowlist.json, as the repository variable
 * SAF_PLATFORM (the view, src/pipeline/view.ts), and `platform pipeline config-view` writes them back in the layout the
 * scripts read. A key added to instance.yaml reaches delivery only when it is added here.
 *
 * Each reader names its keys, and validates instance.yaml or app.yaml with the schema as far as it reads them: a key
 * the schema requires that the reader never reads may be missing (loadInstance, websiteApp). So the same helper reads
 * the whole platform-config on Azure DevOps and the view on GitHub, with the same result (the round trip of
 * test/config-view.test.ts and check-website-delivery.sh).
 *
 * The view never holds network.internalSystems, an identity's resource or principal ID, or the keys only the portal
 * reads (ADR-0074): an environment's network modes are there by name only, without their settings. Of the instance's
 * environments only the app's own (orderedEnvironments) carry their platform data (subscription, region, naming
 * input, network modes); every other one is there by its name and kind only (ENVIRONMENT_STUB_KEYS, ADR-0090 section 8
 * as amended 2026-12-10), and the helpers that read an environment's data (instance-env, validate-run) refuse it. A
 * test holds the list to that (test/config-view.test.ts).
 *
 * A path's segments are keys separated by dots; `name[]` is every element of the array `name`; `*` every key of an
 * object; `name{}` the object's keys only, each with an empty value. A path names its whole value (a subtree).
 */

/** The readers of delivery: the CLI helpers the shared scripts call, and what the run's parameters are made from. */
export const DELIVERY_READS = {
  /**
   * prepare.sh and website-publish.sh (validate): the run's parameters against the instance, the app's kind, and the
   * core ref against coreVersion. Azure DevOps only: it reads platform-config's checkout, never GitHub's view, which
   * leaves coreVersion out (ADR-0092 section 1: a GitHub run's core is the tag its OIDC token names).
   */
  "validate-run": {
    instance: ["coreVersion", "environments[].name", "environments[].kind", "environments[].promoteFrom", "environments[].networkModes{}"],
    app: ["kind"],
    azureDevOpsOnly: true,
  },
  /** scan.sh, gate.sh and preview.sh: the scan gate. */
  "scan-gate": { instance: ["scanning"], app: [] },
  /** build-image.sh and release-manifest.sh: the environments platform.yaml may name. */
  "release-inputs": { instance: ["environments[].name"], app: [] },
  /** release-lib.sh (deploy.sh, preview.sh, website-deploy.sh): the environment's subscription, region and names. */
  "instance-env": {
    instance: [
      "naming.prefix",
      "defaultRegion",
      "environments[].name",
      "environments[].kind",
      "environments[].subscriptionId",
      "environments[].region",
      "environments[].promoteFrom",
      "environments[].vaultGeneration",
      "environments[].azureNames",
      "environments[].networkModes{}",
    ],
    app: [],
  },
  /** report.sh: where the deploy events go, the portal API and its audience (ADR-0037); both optional. */
  "portal-target": { instance: ["portal.clientId", "portal.apiBaseUrl"], app: [] },
  /** website-deploy.sh (website-app) and website-publish.sh (website-inputs): a website's documents and generation. */
  "website-app": { instance: [], app: ["slug", "kind", "generation", "website"] },
  /**
   * The run's parameters: its environments (in delivery order, with their kind, source and the app's capacity), the
   * app's kind and its default branch. `platform generate` renders them into an Azure DevOps app's delivery.yml
   * (renderDelivery); on GitHub the delivery workflow takes them from the view.
   */
  "run-parameters": {
    instance: ["environments[].name", "environments[].kind", "environments[].promoteFrom", "newApps.capacity"],
    app: ["slug", "kind", "repository.defaultBranch", "environments.*.capacity"],
  },
  /**
   * The environments of the app's repository as the unit github writes them (appRepositoryEnvironments): the check
   * every delivery run makes before a job names one (ADR-0090 section 15) expects them from the view.
   */
  "app-environments": {
    instance: ["naming.prefix", "approvals.allowSelfApproval", "environments[].name", "environments[].kind", "environments[].promoteFrom"],
    app: ["slug", "kind", "repository.defaultBranch", "environments{}"],
  },
  /**
   * The job `core` of core's website and delivery workflows: the public releases repository it fetches core's release
   * from (as platform-config's pipelines/inputs/core.json names it for the platform and provisioning workflows). It is no
   * trust anchor: the fetched commit must be the one the job's OIDC token names (ADR-0081 section 4).
   */
  "core-fetch": { instance: ["coreReleases.repository"], app: [] },
  /**
   * `platform pipeline delivery-run` and `website-run`: who may dispatch a run (ADR-0081 section 5, "Dispatches are
   * checked"): the portal's GitHub App, whose bot account is `<slug>[bot]` (src/pipeline/dispatch.ts). With the provider,
   * so the view's scm of an Azure DevOps instance is `{provider}` alone, as the schema takes it.
   */
  "dispatch-origin": { instance: ["scm.provider", "scm.github.apps.portal.slug"], app: [] },
} as const satisfies Record<string, { instance: readonly string[]; app: readonly string[]; azureDevOpsOnly?: true }>;

export type DeliveryReader = keyof typeof DELIVERY_READS;

/** The readers GitHub's view is made for (renderPlatformView, parsePlatformView): all but the Azure DevOps-only ones. */
export const VIEW_READERS: readonly DeliveryReader[] = (Object.keys(DELIVERY_READS) as DeliveryReader[]).filter((r) => !("azureDevOpsOnly" in DELIVERY_READS[r]));

/** A tree of read paths. */
export interface ReadTree {
  /** The whole value. */
  whole?: true;
  /** An object's keys only, each with an empty value. */
  keysOnly?: true;
  /** Every element of an array. */
  items?: ReadTree;
  /** Every value of an object. */
  each?: ReadTree;
  keys: Map<string, ReadTree>;
}

const SEGMENT_RE = /^([A-Za-z][A-Za-z0-9]*)(\[\]|\{\})?$|^\*$/;

/** The tree of `paths` (see the module's comment). */
export function readTree(paths: readonly string[]): ReadTree {
  const root: ReadTree = { keys: new Map() };
  for (const path of paths) {
    let node = root;
    const segments = path.split(".");
    segments.forEach((seg, i) => {
      const m = SEGMENT_RE.exec(seg);
      if (!m) throw new Error(`internal: delivery read path "${path}": segment "${seg}"`);
      if (seg === "*") node = node.each ??= { keys: new Map() };
      else {
        const key = m[1]!;
        let next = node.keys.get(key);
        if (!next) node.keys.set(key, (next = { keys: new Map() }));
        node = next;
        if (m[2] === "[]") node = node.items ??= { keys: new Map() };
        else if (m[2] === "{}") {
          if (i !== segments.length - 1) throw new Error(`internal: delivery read path "${path}": {} ends a path`);
          node.keysOnly = true;
        }
      }
      if (i === segments.length - 1 && !node.keysOnly) node.whole = true;
    });
  }
  return root;
}

/** The union of the readers' paths, for instance.yaml or app.yaml (all readers by default; the view: VIEW_READERS). */
export function deliveryReads(file: "instance" | "app", readers: readonly DeliveryReader[] = Object.keys(DELIVERY_READS) as DeliveryReader[]): ReadTree {
  return readTree([...new Set(readers.flatMap((r) => DELIVERY_READS[r][file]))].sort());
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `data` as far as `tree` reads it: the keys it names (those `data` has), every element or key it names whole, an
 * object's keys only where it says so. Undefined for a value whose type the tree can't read (the schema refuses it).
 */
export function project(data: unknown, tree: ReadTree): unknown {
  if (tree.whole) return structuredClone(data);
  if (tree.items) return Array.isArray(data) ? data.map((x) => project(x, tree.items!) ?? {}) : undefined;
  if (!isPlainObject(data)) return undefined;
  const out: Record<string, unknown> = {};
  if (tree.keysOnly) for (const k of Object.keys(data)) out[k] = {};
  if (tree.each) for (const [k, v] of Object.entries(data)) out[k] = project(v, tree.each) ?? {};
  for (const [k, child] of tree.keys) {
    if (!Object.hasOwn(data, k)) continue;
    const v = project(data[k], child);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** The keys of an instance environment that isn't the app's, in the app's view (ADR-0090 section 8 as amended 2026-12-10). */
export const ENVIRONMENT_STUB_KEYS: readonly string[] = ["name", "kind"];

/** Whether an environment of a view is one that isn't the app's: its name and kind, nothing more. */
export function isEnvironmentStub(e: unknown): boolean {
  return isPlainObject(e) && Object.keys(e).every((k) => ENVIRONMENT_STUB_KEYS.includes(k));
}

/** An environment that isn't the app's, as the view holds it: its name and kind. */
export function environmentStub(e: unknown): unknown {
  if (!isPlainObject(e)) return e;
  return Object.fromEntries(ENVIRONMENT_STUB_KEYS.filter((k) => Object.hasOwn(e, k)).map((k) => [k, e[k]]));
}

/**
 * The keys of instance.yaml (`data`, as parsed) that a reader's view may lack, by their path: those the reader never
 * reads (readsCover), and of an environment that is a stub everything but its name and kind (the schema's required
 * subscription and network modes, the platform environment's naming input).
 */
export function viewTolerates(tree: ReadTree, data: unknown): (path: readonly (string | number)[]) => boolean {
  const envs = isPlainObject(data) && Array.isArray(data.environments) ? (data.environments as unknown[]) : [];
  return (path) =>
    !readsCover(tree, path) ||
    (path.length === 3 && path[0] === "environments" && typeof path[1] === "number" && typeof path[2] === "string" && !ENVIRONMENT_STUB_KEYS.includes(path[2]) && isEnvironmentStub(envs[path[1]]));
}

/**
 * Whether a key at `path` (instance path segments, array indices as numbers) is one the reader reads, or lies on the
 * way to one: the schema's `required` holds for it. A key the reader never reads may be missing (the view leaves it
 * out).
 */
export function readsCover(tree: ReadTree, path: readonly (string | number)[]): boolean {
  let node = tree;
  for (let i = 0; i < path.length; i++) {
    if (node.whole) return true;
    const seg = path[i]!;
    if (typeof seg === "number") {
      if (!node.items) return false;
      node = node.items;
      continue;
    }
    const next = node.keys.get(seg) ?? node.each;
    if (next) {
      node = next;
      continue;
    }
    // An object read for its keys only: the key itself, never what it holds.
    return node.keysOnly === true && i === path.length - 1;
  }
  return true;
}
