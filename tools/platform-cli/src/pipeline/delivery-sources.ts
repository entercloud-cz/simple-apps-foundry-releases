import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { ciProvider } from "../ci.js";
import { GITHUB_MAX_LEVELS } from "../github/limits.js";
import { CheckFailed, DIGEST_RE, ENV_NAME_RE, MiB, isObject, parseJsonText, parseRunId, readCapped, readText } from "./common.js";
import type { DeliveryEntry, DeliveryMatrix } from "./delivery-run.js";

/**
 * `platform pipeline delivery-sources --level <n> --action deliver|redeploy --preview <file> --deploy <file> --in <dir>
 * [--manifest <file> --manifest-sha256 <hex>] --output <file>` (ADR-0090 section 2; US16.14): the job `sources-<n>` of
 * core's delivery workflow on GitHub, which completes the job check's decision for level n (2 to 4) once level n-1 has
 * run. GitHub can't skip one entry of a matrix job, so without it a level's preview and production's review would run
 * for an environment whose source failed in this run. Azure DevOps has a stage per environment and skips it on its
 * source's result.
 *
 * It narrows check's matrices of the level (preview_<n>, deploy_<n>; `--preview`, `--deploy`) and never adds or changes
 * an entry:
 * - **deliver:** an entry stays only when its source environment released this run's image in this run attempt: the
 *   source's release-result.json (artifact release-result-<S>, in `<in>/release-result-<S>/`, a plain file) says
 *   `succeeded` for S, this run (GITHUB_RUN_ID) and this attempt (GITHUB_RUN_ATTEMPT: a re-run's download may find an
 *   earlier attempt's artifact), and the digest of the release manifest the job scan kept (checked by its SHA-256
 *   first). A source that kept no result, failed, skipped or released anything else drops the entry, with its reason.
 * - **redeploy:** going back to run N names its one environment; its entries stay as they are (they read run N's
 *   record, never this run's sources).
 *
 * The level jobs still decide everything again before they sign in (delivery-stage.sh): this only removes entries.
 * GitHub only (GITHUB_ACTIONS=true); reads the runner's own GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT.
 */

/** One entry the narrowing left out, and why. */
export interface DroppedEntry {
  job: string;
  reason: string;
}

export interface DeliverySources {
  level: number;
  action: "deliver" | "redeploy";
  preview: DeliveryMatrix;
  deploy: DeliveryMatrix;
  dropped: DroppedEntry[];
}

export interface DeliverySourcesArgs {
  level: string;
  action: string;
  preview: string;
  deploy: string;
  in: string;
  manifest?: string;
  manifestSha256?: string;
}

const MATRIX_MAX = 64 * 1024;
const RESULT_MAX = 1 * MiB;
const MANIFEST_MAX = 16 * MiB;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ENTRY_KEYS = ["job", "environment", "kind", "promoteFrom", "githubEnvironment", "resultArtifact", "sourceArtifact", "previewArtifact"];
const GITHUB_ENVIRONMENT_RE = /^[A-Za-z0-9._-]{1,255}$/;

/** check's matrix of one level job, as delivery-run wrote it: every entry of this level's kind, nothing else. */
function parseMatrix(path: string, step: "preview" | "deploy", level: number): DeliveryMatrix {
  const label = `check's ${step}_${level}`;
  const m = parseJsonText(readText(path, MATRIX_MAX, label, { noFollow: true }), label);
  if (!isObject(m) || Object.keys(m).sort().join(",") !== "matrix,run" || typeof m.run !== "boolean") {
    throw new CheckFailed([`${label} is not a level job's matrix ({run, matrix}).`]);
  }
  const matrix = m.matrix;
  if (!isObject(matrix) || Object.keys(matrix).join(",") !== "include" || !Array.isArray(matrix.include)) {
    throw new CheckFailed([`${label} has no matrix.include.`]);
  }
  const include: DeliveryEntry[] = [];
  for (const e of matrix.include as unknown[]) {
    if (!isObject(e) || Object.keys(e).sort().join(",") !== [...ENTRY_KEYS].sort().join(",") || !ENTRY_KEYS.every((k) => typeof e[k] === "string")) {
      throw new CheckFailed([`${label} has an entry that is not a delivery entry.`]);
    }
    const x = e as unknown as DeliveryEntry;
    const ok =
      ENV_NAME_RE.test(x.environment) &&
      ENV_NAME_RE.test(x.promoteFrom) &&
      x.promoteFrom !== x.environment &&
      (x.kind === "prod" || x.kind === "nonprod") &&
      x.job === `${step}_${x.environment}` &&
      GITHUB_ENVIRONMENT_RE.test(x.githubEnvironment) &&
      x.sourceArtifact === `release-result-${x.promoteFrom}` &&
      (step === "preview"
        ? x.resultArtifact === `preview-${x.environment}` && x.previewArtifact === "" && x.kind === "prod"
        : x.resultArtifact === `release-result-${x.environment}` && x.previewArtifact === (x.kind === "prod" ? `preview-${x.environment}` : ""));
    if (!ok) throw new CheckFailed([`${label} has an entry that is not a promotion of level ${level} (${/^[a-z_0-9]{1,20}$/.test(x.job) ? x.job : "an entry"}).`]);
    include.push(x);
  }
  if (m.run !== include.length > 0) throw new CheckFailed([`${label}: run must say whether it has entries.`]);
  return { run: m.run, matrix: { include } };
}

/** Why a source's release result doesn't carry this run's image into the level, or undefined when it does. */
function sourceProblem(dir: string, source: string, digest: string, runId: string, attempt: string): string | undefined {
  const folder = join(dir, `release-result-${source}`);
  const file = join(folder, "release-result.json");
  if (!existsSync(folder)) return `${source} kept no release result in this run`;
  if (lstatSync(folder).isSymbolicLink() || !lstatSync(folder).isDirectory()) return `release-result-${source} is not a folder`;
  let r: unknown;
  try {
    r = parseJsonText(readText(file, RESULT_MAX, `release-result-${source}/release-result.json`, { noFollow: true }), `release-result-${source}`);
  } catch (e) {
    return e instanceof CheckFailed ? e.problems.join(" ") : `release-result-${source} cannot be read`;
  }
  if (!isObject(r)) return `release-result-${source} is not a release result`;
  if (r.environment !== source) return `release-result-${source} is another environment's`;
  if (String(r.runId ?? "") !== runId) return `release-result-${source} is another run's`;
  if (String(r.runAttempt ?? "") !== attempt) return `release-result-${source} is from another attempt of this run`;
  if (r.result !== "succeeded") return `${source} did not release this run (${typeof r.result === "string" && /^[a-z-]{1,40}$/.test(r.result) ? r.result : "no result"})`;
  if (r.digest !== digest) return `release-result-${source} names another digest than the release manifest`;
  return undefined;
}

export function deliverySources(args: DeliverySourcesArgs, env: NodeJS.ProcessEnv): DeliverySources {
  if (ciProvider(env) !== "github") throw new CheckFailed(["delivery-sources narrows a level of core's delivery workflow on GitHub (GITHUB_ACTIONS=true)."]);
  const level = Number(args.level);
  if (!/^[2-9]$/.test(args.level) || level > GITHUB_MAX_LEVELS) throw new CheckFailed([`--level must be 2 to ${GITHUB_MAX_LEVELS}: level 1 has no source.`]);
  if (args.action !== "deliver" && args.action !== "redeploy") throw new CheckFailed(["--action must be deliver or redeploy."]);
  const action = args.action;
  const preview = parseMatrix(args.preview, "preview", level);
  const deploy = parseMatrix(args.deploy, "deploy", level);
  if (preview.matrix.include.some((p) => !deploy.matrix.include.some((d) => d.environment === p.environment && d.promoteFrom === p.promoteFrom && d.kind === "prod"))) {
    throw new CheckFailed([`check's preview_${level} names an environment its deploy_${level} doesn't deploy.`]);
  }
  if (action === "redeploy") {
    if (args.manifest !== undefined || args.manifestSha256 !== undefined) throw new CheckFailed(["going back reads no release manifest of this run."]);
    return { level, action, preview, deploy, dropped: [] };
  }

  const runId = env.GITHUB_RUN_ID ?? "";
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
  if (parseRunId(runId) === undefined || parseRunId(attempt) === undefined) throw new CheckFailed(["GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must name this run and its attempt."]);
  if (args.manifest === undefined || args.manifestSha256 === undefined || !SHA256_RE.test(args.manifestSha256)) {
    throw new CheckFailed(["a deliver needs the release manifest the job scan kept, and its SHA-256 (--manifest, --manifest-sha256)."]);
  }
  const bytes = readCapped(args.manifest, MANIFEST_MAX, "release-manifest.json", { noFollow: true });
  if (createHash("sha256").update(bytes).digest("hex") !== args.manifestSha256) {
    throw new CheckFailed(["release-manifest.json is not the one the job scan kept (its SHA-256 differs)."]);
  }
  const manifest = parseJsonText(bytes.toString("utf8"), "release-manifest.json");
  const digest = isObject(manifest) && typeof manifest.digest === "string" && DIGEST_RE.test(manifest.digest) ? manifest.digest : undefined;
  if (digest === undefined) throw new CheckFailed(["release-manifest.json names no image digest."]);

  const dropped: DroppedEntry[] = [];
  const problems = new Map<string, string | undefined>();
  const keep = (m: DeliveryMatrix): DeliveryMatrix => {
    const include = m.matrix.include.filter((e) => {
      if (!problems.has(e.promoteFrom)) problems.set(e.promoteFrom, sourceProblem(args.in, e.promoteFrom, digest, runId, attempt));
      const problem = problems.get(e.promoteFrom);
      if (problem !== undefined) dropped.push({ job: e.job, reason: problem });
      return problem === undefined;
    });
    return { run: include.length > 0, matrix: { include } };
  };
  return { level, action, preview: keep(preview), deploy: keep(deploy), dropped };
}

export function formatDeliverySources(s: DeliverySources): string {
  const jobs = [...s.preview.matrix.include, ...s.deploy.matrix.include].map((e) => e.job);
  const lines = [`OK  level ${s.level} (${s.action}): ${jobs.length > 0 ? jobs.join(", ") : "nothing to run"}`];
  for (const d of s.dropped) lines.push(`    ${d.job} left out: ${d.reason}`);
  return lines.join("\n") + "\n";
}
