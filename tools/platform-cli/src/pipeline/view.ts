import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { githubRepository } from "../github/names.js";
import { validateData } from "../schema.js";
import { CheckFailed, ENV_NAME_RE, UsageError, envVar, isObject, own, parseJsonText, slugProblem } from "./common.js";
import { VIEW_READERS, deliveryReads, environmentStub, project, readsCover, viewTolerates } from "./reads.js";

/**
 * The platform data of a GitHub instance's app or website repository (ADR-0090 section 8): delivery has no checkout
 * of platform-config, so provisioning's unit github writes what delivery reads of it (src/pipeline/reads.ts) into the
 * repository variable SAF_PLATFORM, and its SHA-256 into the repository's custom property saf-platform-view, which
 * only organisation actors may set. A repository's admin may change the variable, never the property: delivery
 * (`platform pipeline config-view`) refuses a view whose hash differs.
 *
 * The view is canonical JSON (keys sorted, no whitespace), so the same platform data always give the same text and
 * hash, and provisioning writes nothing while they stay the same.
 */

/** The repository variable that holds the view. */
export const PLATFORM_VIEW_VARIABLE = "SAF_PLATFORM";
/** The variable of the delivery job that holds the hash it read from the repository's property saf-platform-view. */
export const PLATFORM_VIEW_HASH_VARIABLE = "SAF_PLATFORM_SHA256";
/** GitHub refuses a variable value above 48 KB: 48,001 bytes was refused with 422 "Value is too large." (GH-39). */
export const VIEW_MAX_BYTES = 48_000;
export const VIEW_VERSION = 1;

export interface PlatformView {
  /** The canonical JSON. */
  text: string;
  /** Its SHA-256, lowercase hex: the property saf-platform-view. */
  sha256: string;
  /** Its size in bytes (UTF-8). */
  bytes: number;
}

/** The parts of a view. */
export interface ViewData {
  instance: Record<string, unknown>;
  app: Record<string, unknown>;
  /** apps/{slug}/secrets-allowlist.json; absent when platform-config has none (delivery then uses an empty one). */
  secretsAllowlist?: Record<string, unknown>;
}

/** JSON with every object's keys sorted and no whitespace: one text for one value. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x ?? null)).join(",")}]`;
  if (isObject(v)) {
    const keys = Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  if (typeof v === "number" && !Number.isFinite(v)) throw new Error("internal: canonicalJson of a non-finite number");
  return JSON.stringify(v ?? null);
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** prepare.sh's test of an allowlist: an object with an `entries` list. */
export function allowlistProblem(v: unknown, label: string): string | undefined {
  return isObject(v) && Array.isArray(own(v, "entries")) ? undefined : `${label} is not a valid allowlist (an object with an "entries" list).`;
}

/**
 * The view of one app or website: of instance.yaml and app.yaml (both as parsed, already validated) the keys delivery
 * reads (deliveryReads), and the app's secrets-allowlist.json when platform-config has one. Of the instance's
 * environments only the app's own (those app.yaml's environments names, orderedEnvironments' set) keep their platform
 * data; every other one is its name and kind (environmentStub, ADR-0090 section 8 as amended 2026-12-10). The caller
 * refuses a view above VIEW_MAX_BYTES before any write.
 */
export function renderPlatformView(input: { instance: unknown; app: unknown; secretsAllowlist?: unknown }): PlatformView {
  const appEnvironments = isObject(input.app) && isObject(own(input.app, "environments")) ? Object.keys(own(input.app, "environments") as object) : [];
  const instance = project(input.instance, deliveryReads("instance", VIEW_READERS)) ?? {};
  if (isObject(instance) && Array.isArray(instance.environments)) {
    instance.environments = (instance.environments as unknown[]).map((e) => (isObject(e) && appEnvironments.includes(String(own(e, "name"))) ? e : environmentStub(e)));
  }
  const view: Record<string, unknown> = {
    version: VIEW_VERSION,
    instance,
    app: project(input.app, deliveryReads("app", VIEW_READERS)) ?? {},
  };
  if (input.secretsAllowlist !== undefined) view.secretsAllowlist = input.secretsAllowlist;
  const text = canonicalJson(view);
  return { text, sha256: sha256Hex(text), bytes: Buffer.byteLength(text, "utf8") };
}

/**
 * A view as provisioning wrote it: canonical JSON of version 1, an instance and an app that pass the schema as far as
 * delivery reads them (an environment that isn't the app's by its name and kind only), an allowlist prepare.sh would
 * take. VIEW_VERSION is the compatibility contract between the provisioning that writes a view and the delivery that
 * reads it, not tolerance of unknown keys: a key this core doesn't read is left out only outside the subtrees delivery
 * reads whole or by their keys (a top-level key, a key of an environment or of an app's environment), never written
 * to the configuration. Inside those subtrees (scanning, an environment's azureNames and network modes, a website's
 * website) it is kept, and the schema refuses it there (additionalProperties: false): the view fails closed.
 */
export function parsePlatformView(text: string): ViewData {
  const data = parseJsonText(text, PLATFORM_VIEW_VARIABLE);
  if (!isObject(data)) throw new CheckFailed([`${PLATFORM_VIEW_VARIABLE} is not a JSON object.`]);
  if (canonicalJson(data) !== text) throw new CheckFailed([`${PLATFORM_VIEW_VARIABLE} is not canonical JSON (sorted keys, no whitespace): provisioning writes only that.`]);
  const problems: string[] = [];
  for (const k of Object.keys(data)) if (!["version", "instance", "app", "secretsAllowlist"].includes(k)) problems.push(`${PLATFORM_VIEW_VARIABLE} has an unknown key "${k}".`);
  if (own(data, "version") !== VIEW_VERSION) problems.push(`${PLATFORM_VIEW_VARIABLE} is not a view of version ${VIEW_VERSION}.`);
  const instance = own(data, "instance");
  const app = own(data, "app");
  if (!isObject(instance)) problems.push(`${PLATFORM_VIEW_VARIABLE}.instance must be an object.`);
  if (!isObject(app)) problems.push(`${PLATFORM_VIEW_VARIABLE}.app must be an object.`);
  const allowlist = own(data, "secretsAllowlist");
  if (allowlist !== undefined) {
    const p = allowlistProblem(allowlist, `${PLATFORM_VIEW_VARIABLE}.secretsAllowlist`);
    if (p) problems.push(p);
  }
  if (problems.length || !isObject(instance) || !isObject(app)) throw new CheckFailed(problems);
  const reads = { instance: deliveryReads("instance", VIEW_READERS), app: deliveryReads("app", VIEW_READERS) };
  const view: ViewData = {
    instance: project(instance, reads.instance) as Record<string, unknown>,
    app: project(app, reads.app) as Record<string, unknown>,
    ...(allowlist !== undefined ? { secretsAllowlist: allowlist as Record<string, unknown> } : {}),
  };
  for (const kind of ["instance", "app"] as const) {
    const tolerateMissing = kind === "instance" ? viewTolerates(reads.instance, view.instance) : (path: readonly (string | number)[]) => !readsCover(reads.app, path);
    for (const p of validateData(kind, view[kind], undefined, { tolerateMissing })) {
      problems.push(`${PLATFORM_VIEW_VARIABLE}.${kind} ${p.path}: ${p.message}.`);
    }
  }
  if (problems.length) throw new CheckFailed(problems);
  return view;
}

export interface ConfigViewResult {
  mode: "view" | "build";
  configDir: string;
  /** The files written, relative to the configuration directory. */
  files: string[];
  slug?: string;
  sha256?: string;
  /** The instance's environments, in its order: the build job's --environment-names. */
  environmentNames: string[];
}

/** A fresh directory: config-view never writes over a checkout. */
function freshDir(dir: string): void {
  if (existsSync(dir) && readdirSync(dir).length) throw new CheckFailed([`--config-dir ${dir} is not empty: config-view writes the configuration delivery reads into a new directory, never over a checkout.`]);
  mkdirSync(dir, { recursive: true });
}

const writeYaml = (path: string, data: unknown): void => writeFileSync(path, stringify(data, { lineWidth: 0 }), "utf8");

/**
 * `platform pipeline config-view`: the configuration delivery's shared scripts read (s/config), from the view
 * (ADR-0090 section 8).
 *
 * - With the view (env SAF_PLATFORM, the hash SAF_PLATFORM_SHA256 the job read from the repository's property
 *   saf-platform-view, GITHUB_REPOSITORY): checks the hash, the view and that it is this repository's, then writes
 *   instance.yaml, apps/{slug}/app.yaml and, when the view has one, apps/{slug}/secrets-allowlist.json. The command
 *   reads nothing from GitHub: the job gives it both values. Core's website workflow reads the property's value in its
 *   job core (GET /repos/{owner}/{repo}/properties/values with the job's own token) and hands it on as that job's
 *   output view (.github/workflows/saf-website.yml). Verify in sandbox: GH-42.
 * - With --environment-names (the build job, which runs the app's Dockerfile and gets no view): only instance.yaml with
 *   the instance's environment names, all release-inputs reads.
 */
export function configView(args: { configDir: string; environmentNames?: string }, env: NodeJS.ProcessEnv): ConfigViewResult {
  if (args.environmentNames !== undefined) {
    const names = parseJsonText(args.environmentNames, "--environment-names");
    if (!Array.isArray(names) || !names.length || names.some((n) => typeof n !== "string" || !ENV_NAME_RE.test(n)) || new Set(names).size !== names.length) {
      throw new UsageError("--environment-names must be a JSON list of the instance's environment names (2-8 lowercase letters and digits, each once).");
    }
    freshDir(args.configDir);
    writeYaml(join(args.configDir, "instance.yaml"), { environments: (names as string[]).map((name) => ({ name })) });
    return { mode: "build", configDir: args.configDir, files: ["instance.yaml"], environmentNames: names as string[] };
  }
  const text = envVar(PLATFORM_VIEW_VARIABLE, env);
  const expected = envVar(PLATFORM_VIEW_HASH_VARIABLE, env);
  const repository = envVar("GITHUB_REPOSITORY", env);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > VIEW_MAX_BYTES) throw new CheckFailed([`${PLATFORM_VIEW_VARIABLE} has ${bytes} bytes, more than a view may have (${VIEW_MAX_BYTES}): provisioning never writes one.`]);
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new CheckFailed([`${PLATFORM_VIEW_HASH_VARIABLE} is not a SHA-256 (64 lowercase hex digits): the repository's property saf-platform-view holds none, so its platform data can't be trusted. Provisioning writes it with the view.`]);
  }
  const actual = sha256Hex(text);
  if (actual !== expected) {
    throw new CheckFailed([
      `${PLATFORM_VIEW_VARIABLE}'s SHA-256 is ${actual}, not the ${expected} of the repository's property saf-platform-view: the variable was changed by someone other than provisioning, or provisioning stopped between its two writes. Refusing it; provisioning writes both again on its next run (ADR-0090 section 8).`,
    ]);
  }
  const view = parsePlatformView(text);
  const slug = own(view.app, "slug");
  const prefix = isObject(view.instance.naming) ? own(view.instance.naming, "prefix") : undefined;
  const slugIssue = slugProblem(slug, `${PLATFORM_VIEW_VARIABLE}.app.slug`);
  if (slugIssue) throw new CheckFailed([slugIssue]);
  if (typeof prefix !== "string") throw new CheckFailed([`${PLATFORM_VIEW_VARIABLE}.instance.naming.prefix is missing.`]);
  const name = /^[^/]+\/([^/]+)$/.exec(repository)?.[1];
  if (!name) throw new CheckFailed(["GITHUB_REPOSITORY is not owner/name."]);
  const expectedRepository = githubRepository(prefix, slug as string);
  if (name.toLowerCase() !== expectedRepository.toLowerCase()) {
    throw new CheckFailed([`${PLATFORM_VIEW_VARIABLE} is the platform data of ${expectedRepository}, not of this repository (${name}): refusing another app's view.`]);
  }
  freshDir(args.configDir);
  const appDir = join(args.configDir, "apps", slug as string);
  mkdirSync(appDir, { recursive: true });
  writeYaml(join(args.configDir, "instance.yaml"), view.instance);
  writeYaml(join(appDir, "app.yaml"), view.app);
  const files = ["instance.yaml", `apps/${slug as string}/app.yaml`];
  if (view.secretsAllowlist !== undefined) {
    writeFileSync(join(appDir, "secrets-allowlist.json"), JSON.stringify(view.secretsAllowlist, null, 2) + "\n", "utf8");
    files.push(`apps/${slug as string}/secrets-allowlist.json`);
  }
  const envs = Array.isArray(view.instance.environments) ? view.instance.environments : [];
  return {
    mode: "view",
    configDir: args.configDir,
    files,
    slug: slug as string,
    sha256: actual,
    environmentNames: envs.map((e) => (isObject(e) ? String(own(e, "name")) : "")),
  };
}

export function formatConfigView(r: ConfigViewResult): string {
  if (r.mode === "build") return `OK  configuration for the build: instance.yaml with the environments ${r.environmentNames.join(", ")}\n`;
  return `OK  platform data of ${r.slug ?? ""} (${r.sha256 ?? ""}): ${r.files.join(", ")}\n`;
}
