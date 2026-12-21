import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { GithubBatch, GithubMatrix } from "../github/batches.js";
import { CheckFailed, ENV_NAME_RE, MiB, SLUG_RE, isObject, own, readJson, writeJson } from "../pipeline/common.js";

export const ENTRA_CHANGES_HELP = `  entra-changes --units <units.json> [--plan <dir>] [--landing <dir>] --output <changes.json> [--matrix <matrix.json>]
      the planned Entra changes of the run's Entra plans (ADR-0050): every status file <dir>/status/*.json (--plan:
      decide's comparison, units/entra; --landing: the landing zones', entra_plan) that is ok with detail entra deploy or
      delete, secret write or rotate, secretOld remove or appGroups sync, as [{slug, environment}] (--plan's first, each
      folder by file name). Such a file must be named {slug}.{env}.json, be of an app whose unit entra the plan runs in env,
      and be in the plan that compared it (--landing when its unit lz runs there too, else --plan), or the command fails
      (exit 1). The one definition of a planned change: what entra.sh deploys, whether Azure DevOps' stage entra runs
      (entra-plan.sh), what report.sh counts as waiting, and, with --matrix (a GitHub plan; ADR-0090 sections 3 and 4),
      the job entra's matrix: units.json github.matrices.entra with each entry's apps narrowed to those with a change in
      its environment, an entry without one left out (no review is asked for nothing), batch numbers and artifact names
      kept, {run, matrix}
`;

/** One app in one environment whose Entra plan planned a change for the stage entra. */
export interface EntraChange {
  slug: string;
  environment: string;
}

/** A status file at most this large (prov_unit writes a few hundred bytes). */
const MAX_STATUS = 1 * MiB;

/**
 * An Entra plan's status planned a change for the stage entra (entra-plan.sh): ok, with a registration to deploy or
 * delete (ADR-0056), an Easy Auth secret to write or rotate (ADR-0035, ADR-0041), the previous variant's secret to remove
 * (ADR-0060) or app groups to keep (ADR-0077). Anything else (up-to-date, current, deferred, a failed or waiting plan)
 * leaves the stage nothing to do for the app.
 */
export function plansEntraChange(status: unknown): boolean {
  if (!isObject(status) || own(status, "status") !== "ok") return false;
  const d = own(status, "detail");
  if (!isObject(d)) return false;
  const entra = own(d, "entra");
  const secret = own(d, "secret");
  return entra === "deploy" || entra === "delete" || secret === "write" || secret === "rotate" || own(d, "secretOld") === "remove" || own(d, "appGroups") === "sync";
}

type Phase = "plan" | "landing";

interface Plan {
  /** Whether the plan runs the unit in the app's environment. */
  runs(slug: string, env: string, unit: string): boolean;
  /** units.json github.matrices.entra, when it has one. */
  entraMatrix: unknown;
}

function readPlan(unitsFile: string): Plan {
  const doc = readJson(unitsFile, 64 * MiB, "--units");
  if (!isObject(doc) || own(doc, "schemaVersion") !== 1 || !isObject(own(doc, "apps"))) {
    throw new CheckFailed(["--units is not a plan of platform provisioning plan-units."]);
  }
  const apps = own(doc, "apps") as Record<string, unknown>;
  const github = own(doc, "github");
  const matrices = isObject(github) ? own(github, "matrices") : undefined;
  return {
    runs: (slug, env, unit) => {
      const app = own(apps, slug);
      const envs = isObject(app) ? own(app, "environments") : undefined;
      const e = isObject(envs) ? own(envs, env) : undefined;
      const units = isObject(e) ? own(e, "units") : undefined;
      const u = isObject(units) ? own(units, unit) : undefined;
      return isObject(u) && own(u, "run") === true;
    },
    entraMatrix: isObject(matrices) ? own(matrices, "entra") : undefined,
  };
}

/** The status files of one Entra plan's folder, by name; none when it has no status folder (the plan didn't run). */
function statusFiles(dir: string, label: string): string[] {
  const folder = join(dir, "status");
  let st;
  try {
    st = lstatSync(folder);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CheckFailed([`${label}/status cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}).`]);
  }
  if (!st.isDirectory()) throw new CheckFailed([`${label}/status is not a folder.`]);
  // As the scripts' glob status/*.json: no hidden file.
  return readdirSync(folder)
    .filter((n) => n.endsWith(".json") && !n.startsWith("."))
    .sort()
    .map((n) => join(folder, n));
}

/**
 * The planned Entra changes of both Entra plans (module help): `plan` is units/entra (decide's comparison of the entra
 * units whose landing zone doesn't run), `landing` the artifact entra_plan (of those whose landing zone runs too). A
 * file of a change that isn't where prov_entra_dir puts its app, or that names another app or a unit the plan doesn't
 * run, fails the command: the stage entra would otherwise act on a plan nobody made for it.
 */
export function entraChanges(opts: { units: string; plan?: string; landing?: string }): { changes: EntraChange[]; plan: Plan } {
  const plan = readPlan(opts.units);
  const changes: EntraChange[] = [];
  const problems: string[] = [];
  const folders: [Phase, string | undefined, string][] = [
    ["plan", opts.plan, "--plan"],
    ["landing", opts.landing, "--landing"],
  ];
  for (const [phase, dir, label] of folders) {
    if (dir === undefined) continue;
    for (const file of statusFiles(dir, label)) {
      const name = file.slice(join(dir, "status").length + 1);
      const status = readJson(file, MAX_STATUS, `${label}/status/${name}`, { noFollow: true });
      if (!plansEntraChange(status)) continue;
      const slug = own(status as Record<string, unknown>, "slug");
      const env = own(status as Record<string, unknown>, "environment");
      if (typeof slug !== "string" || !SLUG_RE.test(slug) || typeof env !== "string" || !ENV_NAME_RE.test(env)) {
        problems.push(`${label}/status/${name} plans an Entra change without a valid slug and environment.`);
        continue;
      }
      if (name !== `${slug}.${env}.json`) {
        problems.push(`${label}/status/${name} plans an Entra change of ${slug} in ${env} under another app's name.`);
        continue;
      }
      if (!plan.runs(slug, env, "entra")) {
        problems.push(`${label}/status/${name} plans an Entra change of ${slug} in ${env}, whose unit entra the plan doesn't run.`);
        continue;
      }
      const where: Phase = plan.runs(slug, env, "lz") ? "landing" : "plan";
      if (where !== phase) {
        problems.push(`${label}/status/${name} plans an Entra change of ${slug} in ${env}, which the ${where === "landing" ? "landing zones'" : "plan's"} Entra plan compares (${where === "landing" ? "entra_plan" : "units/entra"}).`);
        continue;
      }
      changes.push({ slug, environment: env });
    }
  }
  if (problems.length) throw new CheckFailed(problems);
  return { changes, plan };
}

const APPS_RE = /^[a-z0-9-]+( [a-z0-9-]+)*$/;

/**
 * The job entra's matrix (ADR-0090 sections 3 and 4): units.json github.matrices.entra, each entry's apps narrowed to
 * those with a change in its environment, an entry left without apps dropped, everything else of the entry kept (its
 * batch number and artifact name among it, so its artifact is the one the plan lists and prov_merge_batches reads). A
 * change in no entry of its environment fails: no batch would make it.
 */
export function narrowEntraMatrix(matrix: unknown, changes: readonly EntraChange[]): GithubMatrix {
  const bad = (): CheckFailed => new CheckFailed(["--units has no github.matrices.entra of a GitHub plan ({run, matrix: {include: [{environment, batch, apps}]}})."]);
  if (!isObject(matrix) || typeof own(matrix, "run") !== "boolean") throw bad();
  const m = own(matrix, "matrix");
  const include = isObject(m) ? own(m, "include") : undefined;
  if (!Array.isArray(include)) throw bad();
  const entries = include.map((entry: unknown) => {
    if (!isObject(entry)) throw bad();
    const env = own(entry, "environment");
    const batch = own(entry, "batch");
    const apps = own(entry, "apps");
    if (typeof env !== "string" || !ENV_NAME_RE.test(env) || typeof batch !== "number" || !Number.isSafeInteger(batch) || batch < 1 || typeof apps !== "string" || !APPS_RE.test(apps)) {
      throw bad();
    }
    return { entry: entry as unknown as GithubBatch, env, apps: apps.split(" ") };
  });
  const missing = changes.filter((c) => !entries.some((e) => e.env === c.environment && e.apps.includes(c.slug)));
  if (missing.length) {
    throw new CheckFailed(missing.map((c) => `the planned Entra change of ${c.slug} in ${c.environment} is in no batch of units.json github.matrices.entra.`));
  }
  const narrowed: GithubBatch[] = [];
  for (const { entry, env, apps } of entries) {
    const kept = apps.filter((s) => changes.some((c) => c.environment === env && c.slug === s));
    if (kept.length) narrowed.push({ ...entry, apps: kept.join(" ") });
  }
  return { run: narrowed.length > 0, matrix: { include: narrowed } };
}

/** `platform provisioning entra-changes` (module help). */
export function cmdEntraChanges(v: { units: string; plan?: string; landing?: string; output: string; matrix?: string }): string {
  const { changes, plan } = entraChanges(v);
  let matrix: GithubMatrix | undefined;
  if (v.matrix !== undefined) matrix = narrowEntraMatrix(plan.entraMatrix, changes);
  writeJson(v.output, changes);
  if (matrix !== undefined) writeJson(v.matrix!, matrix);
  const perEnv = new Map<string, number>();
  for (const c of changes) perEnv.set(c.environment, (perEnv.get(c.environment) ?? 0) + 1);
  const where = [...perEnv].map(([e, n]) => `${e} ${n}`).join(", ");
  const batches = matrix === undefined ? "" : `; the job entra runs ${matrix.matrix.include.length} batch(es)`;
  return `OK  planned Entra changes: ${changes.length}${where ? ` (${where})` : ""}${batches}\n`;
}
