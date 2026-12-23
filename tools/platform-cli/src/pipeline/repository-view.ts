import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { appRepositoryEnvironments } from "../github/environments.js";
import type { AppRepositoryEnvironment } from "../github/environments.js";
import { githubRepository } from "../github/names.js";
import type { Instance } from "../provisioning/model.js";
import { parseYaml, validateData } from "../schema.js";
import { isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { CheckFailed, MiB, loadInstance, readText, slugProblem } from "./common.js";
import { deliveryReads, viewTolerates } from "./reads.js";
import type { DeliveryReader } from "./reads.js";

/**
 * The view's configuration of one app or website in its own repository (ADR-0090 section 8): what `config-view` wrote
 * into a job's s/config, read by the GitHub-only helpers that decide a run of core's delivery, website or check
 * workflow (`delivery-run`, `website-run`, `checks-run`) and check its environments (`environments-check --workflow
 * delivery|website`).
 */
export interface RepositoryView {
  instance: Instance;
  app: AppData;
  /** The run's repository, owner/name. */
  repository: string;
  /** The environments its repository has, as the unit github writes them (appRepositoryEnvironments). */
  environments: AppRepositoryEnvironment[];
}

const REPOSITORY_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * Reads instance.yaml and the one app's app.yaml from `configDir`, each valid as far as `readers` read them, the app of
 * `kind` (a website, an app, or `either`: core's check workflow runs on both), whose repository is the run's (env
 * GITHUB_REPOSITORY's name is `{prefix}-{slug}`).
 */
export function loadRepositoryView(configDir: string, env: NodeJS.ProcessEnv, kind: "app" | "website" | "either", readers: readonly DeliveryReader[]): RepositoryView {
  const inst = loadInstance(join(configDir, "instance.yaml"), readers) as unknown as Instance;
  const appsDir = join(configDir, "apps");
  const slugs = existsSync(appsDir) ? readdirSync(appsDir).filter((n) => lstatSync(join(appsDir, n)).isDirectory()) : [];
  const which = kind === "website" ? "this website" : kind === "app" ? "this app" : "this repository's app or website";
  if (slugs.length !== 1) throw new CheckFailed([`the configuration holds ${slugs.length} app definitions, not the one of ${which}: config-view writes exactly one.`]);
  const slug = slugs[0]!;
  const sp = slugProblem(slug, "the app's folder");
  if (sp) throw new CheckFailed([sp]);
  const label = `apps/${slug}/app.yaml`;
  const text = readText(join(appsDir, slug, "app.yaml"), 1 * MiB, label, { noFollow: true });
  const parsed = parseYaml(text);
  if (parsed.parseErrors.length) throw new CheckFailed(parsed.parseErrors.map((e) => `${label} line ${e.line}: YAML syntax error: ${e.message}`));
  const reads = deliveryReads("app", [...readers]);
  const problems = validateData("app", parsed.data, parsed, { tolerateMissing: viewTolerates(reads, parsed.data) });
  if (problems.length) throw new CheckFailed(problems.map((p) => `${label} ${p.line ? `line ${p.line}: ` : ""}${p.path}: ${p.message}.`));
  const app = parsed.data as AppData;
  if (app.slug !== slug) throw new CheckFailed([`${label} is the definition of ${app.slug}, not ${slug}.`]);
  if (kind === "website" && !isWebsite(app)) {
    throw new CheckFailed([`${label} is an app, not a website: core's website workflow publishes websites only (an app's is saf-delivery.yml).`]);
  }
  if (kind === "app" && isWebsite(app)) {
    throw new CheckFailed([`${label} is a website, not an app: core's delivery workflow delivers apps only (a website's is saf-website.yml).`]);
  }
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY_RE.test(repository)) throw new CheckFailed(["GITHUB_REPOSITORY names no repository (<owner>/<name>)."]);
  const expected = githubRepository(inst.naming.prefix, slug);
  if (repository.split("/")[1]!.toLowerCase() !== expected.toLowerCase()) {
    throw new CheckFailed([`this run is in ${repository}, not in the repository ${expected} of ${slug}: its platform data is another ${kind === "either" ? "app or website" : kind}'s.`]);
  }
  return { instance: inst, app, repository, environments: appRepositoryEnvironments(inst, app) };
}
