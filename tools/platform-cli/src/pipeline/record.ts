import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runIdVariable } from "../ci.js";
import { registryReleaseRepository } from "../naming.js";
import {
  COMMIT_RE,
  CheckFailed,
  DIGEST_RE,
  ENV_NAME_RE,
  KiB,
  MiB,
  REF_RE,
  isObject,
  isRunId,
  own,
  parseJsonText,
  parseRunId,
  readCapped,
  slugProblem,
  writeJson,
} from "./common.js";
import { MAX_TRIVY_JSON, normaliseTrivy } from "./scan.js";

/**
 * An app's release record (ADR-0081 section 4, ADR-0090 section 10, US16.14): what a redeploy or a rollback of run N
 * needs, kept by the deploy job in the environment's registry next to the image, because a GitHub run's artifacts and
 * the run itself expire. Bash moves it (pipelines/shared/scripts/release-record.sh, oras and az); this module decides
 * (ADR-0088):
 *
 * - **The layout.** An OCI artifact (an image manifest with `artifactType`, as `oras push` packs it) in the repository
 *   naming.bicep registryReleaseRepository names (saf-release/{slug}), tagged run-{runId}. Three files, each a layer
 *   with its title: the release manifest of run N, the release result of the deploy that pushed it, and the Trivy
 *   report of run N. The manifest's annotations name the app, the run, the commit and the image's digest.
 * - **Who writes it** (`releaseRecordPlan`, `platform pipeline release-record`): the deploy job's last step before the
 *   deploy event, after the smoke test. A build environment pushes it (Repository Writer) for a deliver run that
 *   released; a promotion environment imports the record of the same run from its source environment by digest (Data
 *   Importer, no role widens). A redeploy writes one only when it promoted an earlier build (it imports the source's
 *   record of that run); a rollback finds it in place. A skipped or failed deploy writes none, so a record always names
 *   the run that built the image. Its release result is the build environment's (the push of that run's deliver); a
 *   promotion environment keeps the same record, imported once that environment released the image.
 * - **Who reads it** (`releaseRecordCheck`, `platform pipeline release-record-check`): the redeploy run's jobs that sign
 *   in to Azure. The target's record of N is the path rollback; a promotion environment without one reads its source's
 *   record of N (the path promotion, the default branch only). Production takes the default branch on both paths (as
 *   verify-source-run does on Azure DevOps). A missing or damaged record stops the run before any Azure write.
 */

export const RECORD_ARTIFACT_TYPE = "application/vnd.saf.release-record.v1";
export const RECORD_FILES = ["release-manifest.json", "release-result.json", "trivy.json"] as const;
export type RecordFile = (typeof RECORD_FILES)[number];
export const RECORD_FILE_MEDIA_TYPE = "application/json";
/** The record manifest's annotations (oras writes org.opencontainers.image.created next to them). */
export const RECORD_ANNOTATIONS = {
  slug: "saf.release.slug",
  runId: "saf.release.run-id",
  commit: "saf.release.commit",
  image: "saf.release.image-digest",
} as const;
const TITLE = "org.opencontainers.image.title";
const MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
const MAX_RECORD_MANIFEST = 64 * KiB;
const LIMITS: Record<RecordFile, number> = { "release-manifest.json": 16 * MiB, "release-result.json": 1 * MiB, "trivy.json": MAX_TRIVY_JSON };
const REGISTRY_ID_RE = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ContainerRegistry\/registries\/[^/]+$/;
const LOGIN_SERVER_RE = /^[a-z0-9.-]+$/;
const IMAGE_REPOSITORY_RE = /^[a-z0-9]([a-z0-9._/-]*[a-z0-9])?$/;
/** deploy.sh's result values: one word with hyphens. */
const RESULT_RE = /^[a-z][a-z-]{0,39}$/;

/** The tag of run N's record: run-{N}. */
export const recordTag = (runId: number): string => `run-${runId}`;

const sha256 = (b: Buffer): string => `sha256:${createHash("sha256").update(b).digest("hex")}`;

function str(o: Record<string, unknown>, k: string): string | undefined {
  const v = own(o, k);
  return typeof v === "string" ? v : undefined;
}

function readObject(path: string, max: number, label: string): Record<string, unknown> {
  const v = parseJsonText(readCapped(path, max, label, { noFollow: true }).toString("utf8"), label);
  if (!isObject(v)) throw new CheckFailed([`${label} must be a JSON object.`]);
  return v;
}

/** The fields of a release manifest a record relies on (release.ts releaseManifest writes it). */
interface ManifestFacts {
  slug: string;
  runId: number;
  commit: string;
  appRef: string;
  digest: string;
}

function manifestFacts(m: Record<string, unknown>, label: string): ManifestFacts {
  const problems: string[] = [];
  if (own(m, "schemaVersion") !== 1) problems.push(`${label} has an unsupported schemaVersion.`);
  if (own(m, "kind") === "website") problems.push(`${label} is a website's, not an app image's.`);
  const slug = own(m, "slug");
  const sp = slugProblem(slug, `${label} slug`);
  if (sp) problems.push(sp);
  const runId = own(m, "runId");
  if (!isRunId(runId)) problems.push(`${label} has no valid runId.`);
  const commit = str(m, "commit");
  if (!commit || !COMMIT_RE.test(commit)) problems.push(`${label} has no valid commit.`);
  const appRef = str(m, "appRef");
  if (!appRef || !REF_RE.test(appRef) || appRef.length > 1024) problems.push(`${label} has no valid appRef.`);
  const digest = str(m, "digest");
  if (!digest || !DIGEST_RE.test(digest)) problems.push(`${label} has no valid digest.`);
  if (problems.length) throw new CheckFailed(problems);
  return { slug: slug as string, runId: runId as number, commit: commit as string, appRef: appRef as string, digest: digest as string };
}

// ------------------------------------------------------------------------------------------
// release-record: what the deploy job keeps (push, import or nothing)
// ------------------------------------------------------------------------------------------

export interface RecordPlan {
  schemaVersion: 1;
  action: "push" | "import" | "none";
  /** Why, in plain words. */
  reason: string;
  slug: string;
  environment: string;
  /** The run that built the image: the record's run. */
  runId: number;
  tag: string;
  repository: string;
  imageDigest: string;
  /** push: oras push's --artifact-type and its file arguments (file:mediaType, run in --out). */
  artifactType: string;
  files: string[];
  /** import: the source environment, its registry and the digest of its record of the run. */
  sourceEnvironment: string | null;
  sourceRegistryId: string | null;
  recordDigest: string | null;
}

export interface RecordPlanArgs {
  /** deploy.sh's release-result.json of this job. */
  result: string;
  /** The release manifest this job deployed. */
  manifest: string;
  /** The record repository by naming (delivery-names.bicep registryReleaseRepository). */
  repository: string;
  /** The Trivy report of the run (the artifact scan): read for a push only. */
  scan?: string;
  /** source.json next to the release manifest of a redeploy. */
  source?: string;
  /** release-result-<source>/release-result.json and record.json: read for an import only. */
  sourceResult?: string;
  sourceRecord?: string;
  /** import: the source environment's registry by naming (its resource ID): the source's result must name it. */
  sourceRegistryId?: string;
  /** A push writes the record's files here and the oras annotation file. */
  out?: string;
  annotationFile?: string;
}

/**
 * `release-record`: after deploy.sh, whether this deploy job keeps a release record, and how. Refuses (exit 1) what
 * doesn't add up, a record of another run or app above all; a push writes the three files into `out` (the exact bytes
 * of the release manifest, the result and the scan report) and the annotation file in oras's format.
 */
export function releaseRecordPlan(a: RecordPlanArgs, env: NodeJS.ProcessEnv): RecordPlan {
  const manifestBytes = readCapped(a.manifest, LIMITS["release-manifest.json"], "the release manifest", { noFollow: true });
  const m = manifestFacts(objectOf(manifestBytes, "the release manifest"), "the release manifest");
  const resultBytes = readCapped(a.result, LIMITS["release-result.json"], "release-result.json", { noFollow: true });
  const r = objectOf(resultBytes, "release-result.json");
  const problems: string[] = [];
  if (a.repository !== registryReleaseRepository(m.slug)) problems.push(`--repository must be the app's record repository by naming (${registryReleaseRepository(m.slug)}).`);
  const environment = str(r, "environment") ?? "";
  if (!ENV_NAME_RE.test(environment)) problems.push("release-result.json has no valid environment.");
  if (str(r, "slug") !== m.slug) problems.push("release-result.json is for another app than the release manifest.");
  if (str(r, "digest") !== m.digest) problems.push("release-result.json names another digest than the release manifest.");
  if (str(r, "commit") !== m.commit) problems.push("release-result.json names another commit than the release manifest.");
  if (str(r, "imageRunId") !== String(m.runId)) problems.push("release-result.json names another image run than the release manifest.");
  const runVar = runIdVariable(env);
  const thisRun = parseRunId(env[runVar] ?? "");
  if (thisRun === undefined) problems.push(`${runVar} must be this run's ID.`);
  else if (str(r, "runId") !== String(thisRun)) problems.push("release-result.json is not this run's.");
  const mode = str(r, "mode");
  if (mode !== "push" && mode !== "import") problems.push("release-result.json has no valid mode (push or import).");
  const action = str(r, "action");
  if (action !== "deliver" && action !== "redeploy") problems.push("release-result.json has no valid action (deliver or redeploy).");
  const result = str(r, "result") ?? "";
  if (!RESULT_RE.test(result)) problems.push("release-result.json has no valid result.");
  if (action === "deliver" && thisRun !== undefined && m.runId !== thisRun) problems.push("a deliver run releases the image it built: the release manifest names another run.");
  if (problems.length) throw new CheckFailed(problems);

  const plan: RecordPlan = {
    schemaVersion: 1,
    action: "none",
    reason: "",
    slug: m.slug,
    environment,
    runId: m.runId,
    tag: recordTag(m.runId),
    repository: a.repository,
    imageDigest: m.digest,
    artifactType: RECORD_ARTIFACT_TYPE,
    files: RECORD_FILES.map((f) => `${f}:${RECORD_FILE_MEDIA_TYPE}`),
    sourceEnvironment: null,
    sourceRegistryId: null,
    recordDigest: null,
  };
  if (result !== "succeeded") {
    plan.reason = `this deploy released nothing (${result}): no record`;
    return plan;
  }
  let path: "rollback" | "promotion" | null = null;
  if (action === "redeploy") {
    if (!a.source) throw new CheckFailed(["a redeploy needs --source (source.json)."]);
    const s = readObject(a.source, 64 * KiB, "source.json");
    if (own(s, "runId") !== m.runId) throw new CheckFailed(["source.json names another run than the release manifest."]);
    if (own(s, "commit") !== m.commit) throw new CheckFailed(["source.json names another commit than the release manifest."]);
    const p = own(s, "path");
    if (p !== "rollback" && p !== "promotion") throw new CheckFailed(["source.json has no valid path."]);
    path = p;
  }
  if (mode === "push") {
    if (action === "redeploy") {
      if (path !== "rollback") throw new CheckFailed(["a build environment goes back only to a run it released (path rollback)."]);
      plan.reason = `a rollback to run ${m.runId}: its record is in this environment already`;
      return plan;
    }
    if (!a.scan || !a.out || !a.annotationFile) throw new CheckFailed(["a push needs --scan, --out and --annotation-file."]);
    const scanBytes = readCapped(a.scan, LIMITS["trivy.json"], "the scan report", { noFollow: true });
    normaliseTrivy(objectOf(scanBytes, "the scan report"));
    mkdirSync(a.out, { recursive: true });
    if (readdirSync(a.out).length) throw new CheckFailed(["--out must be an empty folder."]);
    const bytes: Record<RecordFile, Buffer> = { "release-manifest.json": manifestBytes, "release-result.json": resultBytes, "trivy.json": scanBytes };
    for (const f of RECORD_FILES) writeFileSync(join(a.out, f), bytes[f]);
    writeJson(a.annotationFile, {
      $manifest: {
        [RECORD_ANNOTATIONS.slug]: m.slug,
        [RECORD_ANNOTATIONS.runId]: String(m.runId),
        [RECORD_ANNOTATIONS.commit]: m.commit,
        [RECORD_ANNOTATIONS.image]: m.digest,
      },
    });
    plan.action = "push";
    plan.reason = `run ${m.runId} released ${m.digest} here: push its record`;
    return plan;
  }
  // mode import: a promotion environment.
  if (path === "rollback") {
    plan.reason = `a rollback to run ${m.runId}: its record is in this environment already`;
    return plan;
  }
  const source = str(r, "promotedFrom") ?? "";
  if (!ENV_NAME_RE.test(source) || source === environment) throw new CheckFailed(["release-result.json of an import names no source environment (promotedFrom)."]);
  if (!a.sourceResult || !a.sourceRecord) throw new CheckFailed([`an import needs --source-result and --source-record (release-result-${source}).`]);
  if (!a.sourceRegistryId || !REGISTRY_ID_RE.test(a.sourceRegistryId)) throw new CheckFailed([`an import needs --source-registry-id (the registry of ${source} by naming).`]);
  if (!existsSync(a.sourceResult)) throw new CheckFailed([`${source} did not release run ${m.runId} (no release-result-${source}).`]);
  if (!existsSync(a.sourceRecord)) throw new CheckFailed([`${source} kept no release record of run ${m.runId} (release-result-${source} has no record.json).`]);
  const sr = readObject(a.sourceResult, LIMITS["release-result.json"], `release-result-${source}`);
  const rec = readObject(a.sourceRecord, 64 * KiB, `release-result-${source}/record.json`);
  const sp: string[] = [];
  if (str(sr, "result") !== "succeeded") sp.push(`${source} did not release run ${m.runId} (release-result-${source}).`);
  if (str(sr, "digest") !== m.digest) sp.push(`release-result-${source} names another digest than the release manifest.`);
  const registryId = str(sr, "registryId") ?? "";
  if (!REGISTRY_ID_RE.test(registryId)) sp.push(`release-result-${source} has no valid registryId.`);
  // ARM resource IDs compare without case.
  else if (registryId.toLowerCase() !== a.sourceRegistryId.toLowerCase()) {
    sp.push(`release-result-${source} names the registry ${registryId}, not ${source}'s by naming (${a.sourceRegistryId}).`);
  }
  if (own(rec, "schemaVersion") !== 1) sp.push(`${source} kept no release record of run ${m.runId} (record.json has an unsupported schemaVersion).`);
  if (own(rec, "runId") !== m.runId || own(rec, "tag") !== plan.tag) sp.push(`${source}'s record (record.json) is not run ${m.runId}'s.`);
  if (own(rec, "repository") !== a.repository) sp.push(`${source}'s record (record.json) is in another repository than ${a.repository}.`);
  const recordDigest = str(rec, "digest") ?? "";
  if (!DIGEST_RE.test(recordDigest)) sp.push(`${source}'s record (record.json) has no valid digest.`);
  if (own(rec, "imageDigest") !== m.digest) sp.push(`${source}'s record (record.json) names another image than the release manifest.`);
  if (sp.length) throw new CheckFailed(sp);
  plan.action = "import";
  plan.reason = `${action === "redeploy" ? `run ${m.runId}, promoted from ${source},` : `run ${m.runId}`} released ${m.digest} here: import ${source}'s record`;
  plan.sourceEnvironment = source;
  plan.sourceRegistryId = a.sourceRegistryId;
  plan.recordDigest = recordDigest;
  return plan;
}

function objectOf(b: Buffer, label: string): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    throw new CheckFailed([`${label} is not valid UTF-8.`]);
  }
  const v = parseJsonText(text, label);
  if (!isObject(v)) throw new CheckFailed([`${label} must be a JSON object.`]);
  return v;
}

export function formatRecordPlan(p: RecordPlan): string {
  const what = p.action === "push" ? "PUSH" : p.action === "import" ? "IMPORT" : "NONE";
  return `${what}  release record ${p.repository}:${p.tag} in ${p.environment}: ${p.reason}\n`;
}

// ------------------------------------------------------------------------------------------
// release-record-check: the redeploy's read of run N's record
// ------------------------------------------------------------------------------------------

export interface RecordCheckArgs {
  /** The record's manifest as `oras manifest fetch --output` wrote it (raw bytes). */
  recordManifest: string;
  /** The digest the tag resolved to: the manifest's bytes must hash to it. */
  recordDigest: string;
  /** The pulled files (`oras pull` of that digest): without it only the manifest is checked, before the pull. */
  files?: string;
  runId: string;
  slug: string;
  target: string;
  targetKind: string;
  promoteFrom: string;
  defaultBranch: string;
  /** Where the record was found: the target's registry or the source's. */
  found: string;
  repository: string;
  /** found source: S's registry and login server (by naming and az), T's image repository by naming, and where to write. */
  sourceRegistryId?: string;
  sourceLoginServer?: string;
  imageRepository?: string;
  sourceDir?: string;
}

export interface RecordSource {
  runId: number;
  commit: string;
  appRef: string;
  path: "rollback" | "promotion";
}

export interface RecordCheck {
  stage: "manifest" | "files";
  /** After the files: source.json for the deploy and preview scripts, as verify-source-run writes it on Azure DevOps. */
  source: RecordSource | null;
  /** The layers by title. */
  layers: Record<RecordFile, { digest: string; size: number }>;
}

function checkArgs(a: RecordCheckArgs): number {
  const problems: string[] = [];
  const runId = parseRunId(a.runId);
  if (runId === undefined) problems.push("--run-id must be a positive run id.");
  const sp = slugProblem(a.slug, "--slug");
  if (sp) problems.push(sp);
  if (!ENV_NAME_RE.test(a.target)) problems.push("--target must be an environment name.");
  if (a.promoteFrom !== "" && (!ENV_NAME_RE.test(a.promoteFrom) || a.promoteFrom === a.target)) problems.push("--promote-from must be '' or another environment name.");
  if (!a.defaultBranch.startsWith("refs/heads/") || a.defaultBranch === "refs/heads/" || !REF_RE.test(a.defaultBranch)) problems.push('--default-branch must be a branch ref starting with "refs/heads/".');
  if (a.targetKind !== "prod" && a.targetKind !== "nonprod") problems.push("--target-kind must be prod or nonprod.");
  if (a.found !== "target" && a.found !== "source") problems.push("--found must be target or source.");
  if (a.found === "source" && a.promoteFrom === "") problems.push("--found source needs --promote-from: a build environment reads only its own records.");
  if (!DIGEST_RE.test(a.recordDigest)) problems.push("--record-digest must be sha256:<64 lowercase hex>.");
  if (sp === undefined && a.repository !== registryReleaseRepository(a.slug)) problems.push(`--repository must be the app's record repository by naming (${registryReleaseRepository(a.slug)}).`);
  if (a.found === "source" && a.files !== undefined) {
    if (!a.sourceRegistryId || !REGISTRY_ID_RE.test(a.sourceRegistryId)) problems.push("--source-registry-id must be the source registry's resource ID.");
    if (!a.sourceLoginServer || !LOGIN_SERVER_RE.test(a.sourceLoginServer)) problems.push("--source-login-server must be the source registry's login server.");
    if (!a.imageRepository || !IMAGE_REPOSITORY_RE.test(a.imageRepository)) problems.push("--image-repository must be the app's image repository by naming.");
    if (!a.sourceDir) problems.push("--source-dir is needed when the record was found in the source environment.");
  }
  if (problems.length || runId === undefined) throw new CheckFailed(problems);
  return runId;
}

/**
 * `release-record-check`: is the record of run N, found in the target's or in the source's registry, sound, and may
 * it be redeployed to the target? Without `files`, the manifest only (before the pull): its bytes hash to the digest
 * the tag resolved to, it is a release record (artifactType, no subject, three JSON layers of bounded size with their
 * title and no other annotation, which oras would act on when it writes them) and its annotations name this app and this
 * run. With `files`, also the pulled files: exactly the three, each the bytes its layer names, a release manifest of run
 * N for the annotated image and commit, the release result of the deploy that pushed it (run N's deliver, released,
 * mode push: the build environment's, also in a promotion environment, which keeps that record imported), and a Trivy
 * report. Then the path and the branch rules of verify-source-run: the target's own record is the path rollback;
 * the source's record is the path promotion and takes only the default branch; a prod target takes only the default
 * branch. Every refusal says what is wrong, so the run stops before any Azure write with a plain reason.
 */
export function releaseRecordCheck(a: RecordCheckArgs): RecordCheck {
  const runId = checkArgs(a);
  const where = a.found === "target" ? a.target : a.promoteFrom;
  const damaged = (what: string): string => `the release record of run ${runId} in ${where} is damaged: ${what}.`;
  const raw = readCapped(a.recordManifest, MAX_RECORD_MANIFEST, "the record's manifest", { noFollow: true });
  if (sha256(raw) !== a.recordDigest) throw new CheckFailed([damaged("its manifest doesn't hash to the digest its tag names")]);
  let doc: Record<string, unknown>;
  try {
    doc = objectOf(raw, "the record's manifest");
  } catch {
    throw new CheckFailed([damaged("its manifest is not a JSON object")]);
  }
  const problems: string[] = [];
  if (own(doc, "schemaVersion") !== 2 || own(doc, "mediaType") !== MANIFEST_MEDIA_TYPE) problems.push(damaged("it is not an OCI image manifest"));
  if (own(doc, "artifactType") !== RECORD_ARTIFACT_TYPE) problems.push(damaged(`it is not a release record (artifactType ${RECORD_ARTIFACT_TYPE})`));
  // A subject makes it a referrer of another manifest; a record refers to nothing.
  if (own(doc, "subject") !== undefined) problems.push(damaged("it names a subject: a record refers to no other manifest"));
  const ann = own(doc, "annotations");
  const annotation = (k: string): unknown => (isObject(ann) ? own(ann, k) : undefined);
  if (annotation(RECORD_ANNOTATIONS.slug) !== a.slug) problems.push(damaged(`its annotation ${RECORD_ANNOTATIONS.slug} doesn't name ${a.slug}`));
  if (annotation(RECORD_ANNOTATIONS.runId) !== String(runId)) problems.push(damaged(`its annotation ${RECORD_ANNOTATIONS.runId} doesn't name run ${runId}`));
  const commit = annotation(RECORD_ANNOTATIONS.commit);
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) problems.push(damaged(`its annotation ${RECORD_ANNOTATIONS.commit} is not a commit`));
  const image = annotation(RECORD_ANNOTATIONS.image);
  if (typeof image !== "string" || !DIGEST_RE.test(image)) problems.push(damaged(`its annotation ${RECORD_ANNOTATIONS.image} is not a digest`));
  const layers = {} as Record<RecordFile, { digest: string; size: number }>;
  const list = own(doc, "layers");
  if (!Array.isArray(list) || list.length !== RECORD_FILES.length) problems.push(damaged(`it must hold exactly the files ${RECORD_FILES.join(", ")}`));
  else {
    for (const l of list) {
      const title = isObject(l) && isObject(own(l, "annotations")) ? own(own(l, "annotations") as Record<string, unknown>, TITLE) : undefined;
      const file = RECORD_FILES.find((f) => f === title);
      const digest = isObject(l) ? own(l, "digest") : undefined;
      const size = isObject(l) ? own(l, "size") : undefined;
      if (!file || layers[file]) {
        problems.push(damaged(`it must hold exactly the files ${RECORD_FILES.join(", ")}`));
        break;
      }
      // Only the title: oras's file store acts on others (io.deis.oras.content.unpack extracts a tar.gz layer when the
      // pull writes it), so a layer with any other annotation never reaches the disk.
      const extra = Object.keys(own(l as Record<string, unknown>, "annotations") as Record<string, unknown>).filter((k) => k !== TITLE);
      if (extra.length) problems.push(damaged(`${file} carries the annotation(s) ${extra.join(", ")}: a record's file has only its title`));
      if (own(l as Record<string, unknown>, "mediaType") !== RECORD_FILE_MEDIA_TYPE) problems.push(damaged(`${file} is not ${RECORD_FILE_MEDIA_TYPE}`));
      if (typeof digest !== "string" || !DIGEST_RE.test(digest)) problems.push(damaged(`${file} has no valid digest`));
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 2 || size > LIMITS[file]) problems.push(damaged(`${file} has no size up to ${LIMITS[file]} bytes`));
      layers[file] = { digest: digest as string, size: size as number };
    }
  }
  if (problems.length) throw new CheckFailed(problems);
  if (a.files === undefined) return { stage: "manifest", source: null, layers };

  // The pulled files: exactly the three regular files, each with its layer's bytes.
  const names = readdirSync(a.files).sort();
  if (names.join(" ") !== [...RECORD_FILES].sort().join(" ")) throw new CheckFailed([damaged(`the pull wrote ${names.length} file(s), not exactly ${RECORD_FILES.join(", ")}`)]);
  const bytes = {} as Record<RecordFile, Buffer>;
  for (const f of RECORD_FILES) {
    const p = join(a.files, f);
    if (!lstatSync(p).isFile()) throw new CheckFailed([damaged(`${f} is not a regular file`)]);
    bytes[f] = readCapped(p, LIMITS[f], f, { noFollow: true });
    if (sha256(bytes[f]) !== layers[f].digest || bytes[f].length !== layers[f].size) throw new CheckFailed([damaged(`${f} is not the file its manifest names`)]);
  }
  let m: ManifestFacts;
  let r: Record<string, unknown>;
  try {
    m = manifestFacts(objectOf(bytes["release-manifest.json"], "release-manifest.json"), "release-manifest.json");
    r = objectOf(bytes["release-result.json"], "release-result.json");
    normaliseTrivy(objectOf(bytes["trivy.json"], "trivy.json"));
  } catch (e) {
    if (e instanceof CheckFailed) throw new CheckFailed(e.problems.map((p) => damaged(p.replace(/\.$/, ""))));
    throw e;
  }
  if (m.slug !== a.slug) problems.push(damaged("its release manifest is another app's"));
  if (m.runId !== runId) problems.push(damaged(`its release manifest names run ${m.runId}: a record names the run that built the image`));
  if (m.commit !== commit) problems.push(damaged("its release manifest names another commit than its annotation"));
  if (m.digest !== image) problems.push(damaged("its release manifest names another image than its annotation"));
  if (str(r, "result") !== "succeeded" || str(r, "action") !== "deliver" || str(r, "mode") !== "push") problems.push(damaged("its release result is not a released push of a deliver run"));
  if (str(r, "slug") !== a.slug || str(r, "runId") !== String(runId) || str(r, "imageRunId") !== String(runId)) problems.push(damaged("its release result is not this app's run"));
  if (str(r, "digest") !== m.digest || str(r, "commit") !== m.commit) problems.push(damaged("its release result names another image than its release manifest"));
  if (problems.length) throw new CheckFailed(problems);

  // The path and the branch (verify-source-run's rules, from the record instead of run N).
  const onDefault = m.appRef === a.defaultBranch;
  const path: RecordSource["path"] = a.found === "target" ? "rollback" : "promotion";
  if (path === "promotion" && !onDefault) {
    throw new CheckFailed([`run ${runId} was built from ${m.appRef}, not from the default branch ${a.defaultBranch}: ${a.target} takes an earlier build from ${a.promoteFrom} only from the default branch.`]);
  }
  if (a.targetKind === "prod" && !onDefault) {
    throw new CheckFailed([`run ${runId} was built from ${m.appRef}, not from the default branch ${a.defaultBranch}; prod only receives default-branch builds.`]);
  }
  const source: RecordSource = { runId, commit: m.commit, appRef: m.appRef, path };
  if (path === "promotion") {
    // Where the image of run N is in the source environment (deploy.sh imports it from there when it isn't in the
    // target's registry yet), and which record the deploy job imports after it released.
    const dir = a.sourceDir as string;
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "release-result.json"), {
      schemaVersion: 1,
      slug: a.slug,
      environment: a.promoteFrom,
      runId: String(runId),
      commit: m.commit,
      digest: m.digest,
      registryId: a.sourceRegistryId,
      loginServer: a.sourceLoginServer,
      repository: a.imageRepository,
      from: "release-record",
      result: "succeeded",
    });
    writeJson(join(dir, "record.json"), recordJson(a.repository, runId, a.recordDigest, m.digest));
  }
  return { stage: "files", source, layers };
}

/** record.json next to release-result.json: which record of the run the environment kept (a promotion imports it). */
export function recordJson(repository: string, runId: number, digest: string, imageDigest: string): Record<string, unknown> {
  return { schemaVersion: 1, repository, tag: recordTag(runId), runId, digest, imageDigest };
}

export function formatRecordCheck(a: RecordCheckArgs, c: RecordCheck): string {
  const where = a.found === "target" ? a.target : a.promoteFrom;
  if (c.stage === "manifest") return `OK  the release record of run ${a.runId} in ${where} is a sound record; pulling it\n`;
  const s = c.source as RecordSource;
  return `OK  run ${s.runId} (${s.commit}, ${s.appRef}) may be deployed to ${a.target}: ${s.path} (its release record in ${where})\n`;
}
