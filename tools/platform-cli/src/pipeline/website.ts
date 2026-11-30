import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { toolVersion } from "../run.js";
import { parseYaml, validateData } from "../schema.js";
import { appKind, websiteBuildOf, websiteDocuments } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import {
  CACHE_IMMUTABLE,
  CACHE_SHORT,
  WEBSITE_CONTENT_TYPES,
  WEBSITE_LIMITS,
  extensionOf,
  websiteContentHash,
  websiteDocumentProblems,
  websiteFiles,
  websiteOutputDefault,
  websitePathProblem,
} from "../website.js";
import type { WebsiteBuild, WebsiteFile } from "../website.js";
import {
  CORE_VERSION_RE,
  COMMIT_RE,
  CheckFailed,
  DIGEST_RE,
  MiB,
  REF_RE,
  exactKeys,
  isObject,
  isWithin,
  own,
  readJson,
  readText,
  realOrFail,
  requireDir,
  slugProblem,
} from "./common.js";
import { loadManifest } from "./manifest.js";
import { parseTimestamp } from "./scan.js";

/**
 * The delivery's helpers for a public website (ADR-0080 section 8, amended 2026-11-29). The pipeline
 * templates (templates/stages/website-publish.yml, website-stage.yml) and scripts (scripts/website-*.sh)
 * call them:
 *
 *   website-app        app.yaml of the website (platform-config): kind website, its generation (the
 *                      storage accounts' names, names.bicep websiteStorageAccount and
 *                      websiteDraftStorageAccount), its documents and its build.
 *   website-inputs     platform.yaml (the app repo, untrusted) + app.yaml: how the content is built
 *                      (website.build none | npm: the run's, which is app.yaml's, and platform.yaml must
 *                      say the same), the folder that holds it (website.output, inside the app
 *                      checkout), the documents and the generation.
 *   website-manifest   the built content (a folder): the content rules of src/website.ts (web files
 *                      only, plain URL paths, no links, the limits), the index and 404 documents, and
 *                      site-files.json: per file its path, SHA-256, size, Content-Type and
 *                      Cache-Control, plus the content hash over them.
 *   website-verify     a deploy job's check, before any Azure call: the extracted content is exactly
 *                      site-files.json (every file, nothing more) and its hash is the release
 *                      manifest's; with --app, the content holds app.yaml's documents.
 *   website-release-manifest  release-manifest.json of a website (kind website, target live or draft,
 *                      contentHash, also as `digest` so the stages and the portal that read a digest
 *                      read the hash).
 *   website-secrets    Trivy's secret findings in the content: any finding fails (the content is public).
 *   website-upload-plan  only the files that changed (their Content-MD5, type, cache class or size differ
 *                      from the listing of $web), grouped by Content-Type and Cache-Control (HTML last)
 *                      in staging folders, and the blobs of $web the new content no longer has.
 */

/** app.yaml of a website, as far as the delivery needs it. */
export interface WebsiteApp {
  slug: string;
  generation: number;
  indexDocument: string;
  notFoundDocument: string;
  build: WebsiteBuild;
}

/** Reads apps/{slug}/app.yaml from platform-config: schema-valid, the slug's, kind website. */
export function websiteApp(args: { appYaml: string; slug: string }): WebsiteApp {
  const sp = slugProblem(args.slug, "--slug");
  if (sp) throw new CheckFailed([sp]);
  const label = `apps/${args.slug}/app.yaml`;
  if (!existsSync(args.appYaml)) throw new CheckFailed([`${label} is missing in platform-config: the website has no app definition.`]);
  const text = readText(args.appYaml, 1 * MiB, label, { noFollow: true });
  const parsed = parseYaml(text);
  if (parsed.parseErrors.length) throw new CheckFailed(parsed.parseErrors.map((e) => `${label} line ${e.line}: YAML syntax error: ${e.message}`));
  const problems = validateData("app", parsed.data, parsed);
  if (problems.length) throw new CheckFailed(problems.map((p) => `${label} ${p.line ? `line ${p.line}: ` : ""}${p.path}: ${p.message}.`));
  const app = parsed.data as AppData;
  if (app.slug !== args.slug) throw new CheckFailed([`${label} is the definition of ${app.slug}, not ${args.slug}.`]);
  if (appKind(app) !== "website") throw new CheckFailed([`${label} is an app (kind ${appKind(app)}), not a website: the website delivery doesn't apply to it.`]);
  const docs = websiteDocuments(app);
  return { slug: app.slug, generation: app.generation ?? 0, indexDocument: docs.indexDocument, notFoundDocument: docs.notFoundDocument, build: websiteBuildOf(app) };
}

/** What builds and describes the content (website-inputs.json). */
export interface WebsiteInputs {
  schemaVersion: 1;
  kind: "website";
  slug: string;
  build: WebsiteBuild;
  /** The folder that holds the website, relative to the app checkout (POSIX). */
  output: string;
  documents: { indexDocument: string; notFoundDocument: string };
  generation: number;
}

/**
 * platform.yaml (untrusted) and app.yaml: both must say website, and `app` must be the slug. The build is
 * the run's (`--build`, from delivery.yml, which `platform generate` writes from app.yaml website.build):
 * app.yaml and platform.yaml must both say it, so the jobs of the run are the reviewed ones (a build job
 * without credentials only for npm; ADR-0080 amended 2026-11-29). The output folder resolves inside the
 * app checkout; for build none it must exist and be no link (npm's appears after the build:
 * website-build.sh checks it then). For npm, package.json and package-lock.json sit at the checkout's root
 * (`npm ci` needs the lockfile).
 */
export function websiteInputs(args: { manifest: string; appDir: string; appYaml: string; slug: string; build: string }): WebsiteInputs {
  if (args.build !== "none" && args.build !== "npm") throw new CheckFailed(["--build must be none or npm."]);
  const appDirReal = requireDir(args.appDir, "--app-dir");
  const m = loadManifest(args.manifest, appDirReal) as ReturnType<typeof loadManifest> & { kind?: string; website?: { build?: WebsiteBuild; output?: string } };
  const problems: string[] = [];
  if (m.app !== args.slug) problems.push(`platform.yaml app is "${String(m.app).slice(0, 40)}", but this pipeline delivers ${args.slug}.`);
  if (m.kind !== "website") problems.push("platform.yaml must say kind: website: the app definition of this pipeline is a website (ADR-0080).");
  if (problems.length) throw new CheckFailed(problems);
  const app = websiteApp({ appYaml: args.appYaml, slug: args.slug });
  const build: WebsiteBuild = m.website?.build ?? "none";
  if (app.build !== args.build) problems.push(`apps/${args.slug}/app.yaml says website.build ${app.build}, but this run's pipeline builds with ${args.build}: run \`platform generate\` in platform-config.`);
  else if (build !== args.build) {
    problems.push(
      build === "npm"
        ? "platform.yaml says website.build npm, but the website's definition says none: the platform runs the npm build in a job of its own without credentials, so it must know it before a run starts. Ask the owner to switch the website's build to npm in the portal (the website's settings), or set website.build back to none."
        : "platform.yaml says website.build none, but the website's definition says npm: set website.build: npm in platform.yaml, or ask the owner to switch the website's build back to none in the portal.",
    );
  }
  if (problems.length) throw new CheckFailed(problems);
  const output = m.website?.output ?? websiteOutputDefault(build);
  const abs = resolve(appDirReal, output);
  if (!isWithin(appDirReal, abs) || abs === appDirReal) throw new CheckFailed([`platform.yaml website.output "${output.slice(0, 80)}" must be a folder inside the repository, not its root.`]);
  if (build === "none") {
    if (!existsSync(abs) || lstatSync(abs).isSymbolicLink() || !lstatSync(abs).isDirectory()) {
      throw new CheckFailed([`platform.yaml website.output "${output.slice(0, 80)}" is not a folder of the repository (with build none it holds the website as it is).`]);
    }
    if (!isWithin(appDirReal, realOrFail(abs, "website.output"))) throw new CheckFailed(["platform.yaml website.output leads outside the repository."]);
  } else {
    for (const f of ["package.json", "package-lock.json"]) {
      const p = join(appDirReal, f);
      if (!existsSync(p) || !lstatSync(p).isFile()) problems.push(`${f} is missing at the repository's root: website.build npm runs \`npm ci\` and \`npm run build\` there.`);
    }
    if (problems.length) throw new CheckFailed(problems);
  }
  return {
    schemaVersion: 1,
    kind: "website",
    slug: args.slug,
    build,
    output: relative(appDirReal, abs).split("\\").join("/"),
    documents: { indexDocument: app.indexDocument, notFoundDocument: app.notFoundDocument },
    generation: app.generation,
  };
}

function readInputs(path: string): WebsiteInputs {
  const v = readJson(path, 1 * MiB, "website inputs");
  if (!isObject(v) || own(v, "kind") !== "website" || own(v, "schemaVersion") !== 1) throw new CheckFailed(["--inputs is not the output of platform pipeline website-inputs."]);
  const build = own(v, "build");
  const docs = own(v, "documents");
  if ((build !== "none" && build !== "npm") || !isObject(docs) || typeof own(docs, "indexDocument") !== "string" || typeof own(docs, "notFoundDocument") !== "string") {
    throw new CheckFailed(["--inputs has no valid build or documents."]);
  }
  return v as unknown as WebsiteInputs;
}

/** site-files.json: what the delivery publishes, and its content hash (ADR-0080 section 8). */
export interface SiteFiles {
  schemaVersion: 1;
  contentHash: string;
  build: WebsiteBuild;
  count: number;
  bytes: number;
  files: WebsiteFile[];
}

function siteFilesOf(files: WebsiteFile[], build: WebsiteBuild): SiteFiles {
  return { schemaVersion: 1, contentHash: websiteContentHash(files), build, count: files.length, bytes: files.reduce((n, f) => n + f.size, 0), files };
}

/** `website-manifest`: the content rules, the documents and site-files.json of a built website. */
export function websiteManifest(args: { content: string; inputs: string }): SiteFiles {
  const inputs = readInputs(args.inputs);
  const dir = requireDir(args.content, "--content");
  const { files, problems } = websiteFiles(dir, inputs.build);
  problems.push(...websiteDocumentProblems(files, inputs.documents));
  if (!problems.length && files.length === 0) problems.push("the website has no files.");
  if (problems.length) throw new CheckFailed(problems.slice(0, 50));
  return siteFilesOf(files, inputs.build);
}

const FILE_KEYS = ["path", "sha256", "size", "contentType", "cacheControl"];

/** Reads site-files.json and checks its shape: every entry a publishable path with a known type. */
export function readSiteFiles(path: string): SiteFiles {
  const v = readJson(path, 32 * MiB, "site-files.json");
  if (!isObject(v) || own(v, "schemaVersion") !== 1) throw new CheckFailed(["site-files.json is not a website file list (schemaVersion 1)."]);
  const problems = exactKeys(v, ["schemaVersion", "contentHash", "build", "count", "bytes", "files"], "site-files.json");
  const build = own(v, "build");
  const files = own(v, "files");
  if (build !== "none" && build !== "npm") problems.push("site-files.json build must be none or npm.");
  if (!Array.isArray(files) || files.length === 0 || files.length > WEBSITE_LIMITS.maxFiles) problems.push(`site-files.json files must list 1 to ${WEBSITE_LIMITS.maxFiles} files.`);
  if (typeof own(v, "contentHash") !== "string" || !DIGEST_RE.test(own(v, "contentHash") as string)) problems.push("site-files.json contentHash must be sha256:<64 hex>.");
  if (problems.length) throw new CheckFailed(problems);
  const out: WebsiteFile[] = [];
  (files as unknown[]).forEach((f, i) => {
    const at = `site-files.json files[${i}]`;
    if (!isObject(f) || exactKeys(f, FILE_KEYS, at).length) {
      problems.push(`${at} must be {path, sha256, size, contentType, cacheControl}.`);
      return;
    }
    const p = own(f, "path");
    const size = own(f, "size");
    const type = own(f, "contentType");
    const cache = own(f, "cacheControl");
    const pathProblem = typeof p === "string" ? websitePathProblem(p) : "no path";
    if (pathProblem) problems.push(`${at}: ${pathProblem}`);
    else if (type !== WEBSITE_CONTENT_TYPES[extensionOf(p as string)]) problems.push(`${at}: the Content-Type doesn't match the file type.`);
    if (typeof own(f, "sha256") !== "string" || !/^[0-9a-f]{64}$/.test(own(f, "sha256") as string)) problems.push(`${at}: sha256 must be 64 lowercase hex.`);
    if (!Number.isSafeInteger(size) || (size as number) < 0) problems.push(`${at}: size must be a whole number.`);
    if (cache !== CACHE_IMMUTABLE && cache !== CACHE_SHORT) problems.push(`${at}: Cache-Control must be one of the platform's.`);
    out.push(f as unknown as WebsiteFile);
  });
  if (problems.length) throw new CheckFailed(problems.slice(0, 50));
  const result = siteFilesOf(out, build as WebsiteBuild);
  if (result.contentHash !== own(v, "contentHash")) problems.push("site-files.json contentHash is not the hash of its file list.");
  if (result.count !== own(v, "count") || result.bytes !== own(v, "bytes")) problems.push("site-files.json count or bytes don't match its file list.");
  const paths = new Set<string>();
  for (const f of out) {
    if (paths.has(f.path)) problems.push(`site-files.json lists ${f.path} twice.`);
    paths.add(f.path);
  }
  if (problems.length) throw new CheckFailed(problems);
  return result;
}

/**
 * `website-verify` (deploy jobs, before any Azure call): the extracted content is exactly site-files.json
 * (the same paths, bytes, types and cache classes), its hash is the one the release manifest names, and,
 * with an app.yaml summary (`website-app`), the content holds today's index and 404 documents.
 */
export function websiteVerify(args: { content: string; files: string; manifest: string; app?: string }): SiteFiles {
  const listed = readSiteFiles(args.files);
  const m = readJson(args.manifest, 64 * MiB, "release manifest");
  if (!isObject(m) || own(m, "kind") !== "website") throw new CheckFailed(["the release manifest is not a website's (kind website)."]);
  const problems: string[] = [];
  if (own(m, "contentHash") !== listed.contentHash || own(m, "digest") !== listed.contentHash) problems.push("site-files.json is not the content the release manifest names (content hash).");
  const dir = requireDir(args.content, "--content");
  const actual = websiteFiles(dir, listed.build);
  problems.push(...actual.problems);
  const want = new Map(listed.files.map((f) => [f.path, f]));
  for (const f of actual.files) {
    const w = want.get(f.path);
    if (!w) problems.push(`${f.path} is in the content but not in site-files.json.`);
    else if (w.sha256 !== f.sha256 || w.size !== f.size || w.contentType !== f.contentType || w.cacheControl !== f.cacheControl) problems.push(`${f.path} differs from site-files.json.`);
    want.delete(f.path);
  }
  for (const p of want.keys()) problems.push(`${p} is in site-files.json but not in the content.`);
  if (!problems.length && websiteContentHash(actual.files) !== listed.contentHash) problems.push("the content's hash is not site-files.json's.");
  if (args.app !== undefined) {
    const a = readJson(args.app, 64 * 1024, "website app");
    if (!isObject(a) || typeof own(a, "indexDocument") !== "string" || typeof own(a, "notFoundDocument") !== "string") problems.push("--app is not the output of platform pipeline website-app.");
    else problems.push(...websiteDocumentProblems(listed.files, { indexDocument: own(a, "indexDocument") as string, notFoundDocument: own(a, "notFoundDocument") as string }));
  }
  if (problems.length) throw new CheckFailed(problems.slice(0, 50));
  return listed;
}

/** release-manifest.json of a website (ADR-0080 section 8, amended 2026-11-29). */
export interface WebsiteReleaseManifest {
  schemaVersion: 1;
  kind: "website";
  /** live: the website's account behind Front Door; draft: the draft account (a push to the branch draft). */
  target: "live" | "draft";
  slug: string;
  runId: number;
  commit: string;
  appRef: string;
  /** The content hash, under the name the stages and the portal read for an app's image. */
  digest: string;
  contentHash: string;
  files: number;
  bytes: number;
  build: WebsiteBuild;
  /** Trivy's secret scan of the content: always run, and a finding stops the publish (so 0 here). */
  secrets: { count: number };
  /** The scan gate of the libraries in the lockfiles (build npm only); null for build none. */
  verdict: Record<string, unknown> | null;
  dbUpdatedAt: string | null;
  coreVersion: string;
  cliVersion: string;
  websiteInputs: WebsiteInputs;
}

export function websiteReleaseManifest(
  args: { siteFiles: string; inputs: string; secrets: string; verdict?: string; trivyDbMetadata?: string; target: string; coreVersion: string },
  env: NodeJS.ProcessEnv,
): WebsiteReleaseManifest {
  const problems: string[] = [];
  if (!CORE_VERSION_RE.test(args.coreVersion)) problems.push("--core-version must look like v1.2.3.");
  if (args.target !== "live" && args.target !== "draft") problems.push("--target must be live or draft.");
  if ((args.verdict === undefined) !== (args.trivyDbMetadata === undefined)) problems.push("--verdict and --trivy-db-metadata go together (the library scan of build npm).");
  const commit = env.RESOURCES_REPOSITORIES_APP_VERSION ?? "";
  if (!COMMIT_RE.test(commit)) problems.push("RESOURCES_REPOSITORIES_APP_VERSION must be a 40-character lowercase commit SHA.");
  const appRef = env.RESOURCES_REPOSITORIES_APP_REF ?? "";
  if (!REF_RE.test(appRef) || appRef.length > 1024) problems.push("RESOURCES_REPOSITORIES_APP_REF must be a git ref (refs/...).");
  const buildId = env.BUILD_BUILDID ?? "";
  if (!/^[0-9]{1,15}$/.test(buildId)) problems.push("BUILD_BUILDID must be a number.");
  if (problems.length) throw new CheckFailed(problems);
  const files = readSiteFiles(args.siteFiles);
  const inputs = readInputs(args.inputs);
  if (inputs.build !== files.build) throw new CheckFailed(["site-files.json was not built with these website inputs (build)."]);
  const secrets = readJson(args.secrets, 64 * MiB, "secret scan result");
  if (!isObject(secrets) || own(secrets, "count") !== 0) throw new CheckFailed(["the secret scan of the content found something, or its result is not website-secrets' (count 0)."]);
  let verdict: Record<string, unknown> | null = null;
  let dbUpdatedAt: string | null = null;
  if (args.verdict !== undefined && args.trivyDbMetadata !== undefined) {
    const v = readJson(args.verdict, 64 * MiB, "scan verdict");
    if (!isObject(v) || (own(v, "provider") !== "trivy" && own(v, "provider") !== "defender")) throw new CheckFailed(["scan verdict is not a scan-gate verdict (provider, pass)."]);
    const meta = readJson(args.trivyDbMetadata, 64 * 1024, "Trivy DB metadata");
    const at = isObject(meta) ? own(meta, "UpdatedAt") : undefined;
    if (parseTimestamp(at) === undefined) throw new CheckFailed(["Trivy DB metadata has no valid UpdatedAt."]);
    verdict = v;
    dbUpdatedAt = at as string;
  }
  if (inputs.build === "npm" && verdict === null) throw new CheckFailed(["a website built with npm needs the scan verdict of its libraries (--verdict, --trivy-db-metadata)."]);
  return {
    schemaVersion: 1,
    kind: "website",
    target: args.target as "live" | "draft",
    slug: inputs.slug,
    runId: Number(buildId),
    commit,
    appRef,
    digest: files.contentHash,
    contentHash: files.contentHash,
    files: files.count,
    bytes: files.bytes,
    build: files.build,
    secrets: { count: 0 },
    verdict,
    dbUpdatedAt,
    coreVersion: args.coreVersion,
    cliVersion: toolVersion(),
    websiteInputs: inputs,
  };
}

/** One secret Trivy found in the content: where and which rule, never the matched text. */
export interface SecretFinding {
  target: string;
  ruleId: string;
  title: string;
  line: number | null;
}

const field = (v: unknown, max = 200): string => (typeof v === "string" ? (v.length > max ? `${v.slice(0, max - 3)}...` : v) : "");

/** `website-secrets`: Trivy's secret findings (JSON, SchemaVersion 2, Results[].Secrets[]). Any finding fails. */
export function websiteSecrets(args: { trivy: string }): { count: number; findings: SecretFinding[] } {
  const report = readJson(args.trivy, 128 * MiB, "Trivy secret report");
  if (!isObject(report) || own(report, "SchemaVersion") !== 2) throw new CheckFailed(["Trivy secret report must be trivy --format json (SchemaVersion 2)."]);
  const results = own(report, "Results");
  const findings: SecretFinding[] = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!isObject(r)) continue;
    const secrets = own(r, "Secrets");
    for (const s of Array.isArray(secrets) ? secrets : []) {
      if (!isObject(s)) continue;
      const line = own(s, "StartLine");
      findings.push({ target: field(own(r, "Target")), ruleId: field(own(s, "RuleID"), 80), title: field(own(s, "Title")), line: Number.isSafeInteger(line) ? (line as number) : null });
    }
  }
  return { count: findings.length, findings };
}

export function secretProblems(r: { findings: SecretFinding[] }): string[] {
  return r.findings
    .slice(0, 50)
    .map((f) => `a secret (${f.ruleId}: ${f.title}) in ${f.target}${f.line !== null ? ` line ${f.line}` : ""}: a website is public, so nothing secret may be in its content. Remove it from the repository and rotate it.`);
}

/** A blob name the delivery may delete from $web: the shape of a publishable path (never anything odd). */
const SAFE_BLOB = /^(\.well-known\/)?[A-Za-z0-9_~@+-][A-Za-z0-9._~@+-]*(\/[A-Za-z0-9_~@+-][A-Za-z0-9._~@+-]*)*$/;

export interface UploadBatch {
  /** Staging folder: the files of this batch at their paths. */
  dir: string;
  contentType: string;
  cacheControl: string;
  html: boolean;
  files: number;
}

/** One blob of $web as `az storage blob list` reports it (name, Content-MD5, Content-Type, Cache-Control, size). */
export interface ListedBlob {
  name: string;
  md5: string | null;
  contentType: string | null;
  cacheControl: string | null;
  size: number | null;
}

export interface UploadPlan {
  schemaVersion: 1;
  contentHash: string;
  /** Only the files that changed. */
  batches: UploadBatch[];
  /** Every file of the content with its Content-MD5 (base64, as Blob Storage reports it) and whether it goes up. */
  files: { path: string; md5: string; sha256: string; upload: boolean }[];
  uploaded: number;
  unchanged: number;
  /** Blobs in $web the new content doesn't have: deleted after every upload. */
  delete: string[];
  /** Blobs in $web whose names the delivery never writes: left alone, with a warning. */
  ignored: number;
}

/** Content-MD5 in base64; `az` prints it in base64, and a hex form is read as well. */
function md5Base64(v: unknown): string | null {
  if (typeof v !== "string" || v === "") return null;
  if (/^[0-9a-fA-F]{32}$/.test(v)) return Buffer.from(v, "hex").toString("base64");
  return /^[A-Za-z0-9+/]{22}==$/.test(v) ? v : null;
}

function readListing(path: string): ListedBlob[] {
  const v = readJson(path, 64 * MiB, "the blob list of $web");
  if (!Array.isArray(v)) throw new CheckFailed(["--existing must be the JSON list az storage blob list printed ({name, md5, contentType, cacheControl, size})."]);
  return v.map((b, i) => {
    if (!isObject(b) || typeof own(b, "name") !== "string") throw new CheckFailed([`--existing[${i}] has no blob name.`]);
    const size = own(b, "size");
    const text = (k: string): string | null => (typeof own(b, k) === "string" ? (own(b, k) as string) : null);
    return { name: own(b, "name") as string, md5: md5Base64(own(b, "md5")), contentType: text("contentType"), cacheControl: text("cacheControl"), size: Number.isSafeInteger(size) ? (size as number) : null };
  });
}

/**
 * `website-upload-plan` (ADR-0080 section 8, amended 2026-11-29): compares the verified content with ONE
 * listing of $web (`--existing`): a file whose blob has the same Content-MD5, Content-Type, Cache-Control and
 * size stays; every other one is copied into one staging folder per Content-Type and Cache-Control (an
 * `az storage blob upload-batch` each), every batch but HTML first, HTML last, so a page never names an asset
 * that isn't there yet. A blob without a Content-MD5 (Blob Storage keeps one for a blob put in one request;
 * TODO(verify) WEB-13) is uploaded again. The blobs of $web the new content no longer has are listed for
 * deletion.
 */
export function websiteUploadPlan(args: { content: string; files: string; existing: string; stage: string }): UploadPlan {
  const listed = readSiteFiles(args.files);
  const dir = requireDir(args.content, "--content");
  const existing = readListing(args.existing);
  if (existsSync(args.stage) && readdirSync(args.stage).length) throw new CheckFailed(["--stage must be an empty or new folder."]);
  const have = new Map(existing.map((b) => [b.name, b]));
  const plan: UploadPlan["files"] = listed.files.map((f) => {
    const md5 = createHash("md5").update(readFileSync(join(dir, f.path))).digest("base64");
    const b = have.get(f.path);
    const same = !!b && b.md5 === md5 && b.contentType === f.contentType && b.cacheControl === f.cacheControl && b.size === f.size;
    return { path: f.path, md5, sha256: f.sha256, upload: !same };
  });
  const changed = new Set(plan.filter((f) => f.upload).map((f) => f.path));
  const groups = new Map<string, WebsiteFile[]>();
  for (const f of listed.files.filter((x) => changed.has(x.path))) {
    const key = `${f.contentType}\u0000${f.cacheControl}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const ha = a.startsWith("text/html") ? 1 : 0;
    const hb = b.startsWith("text/html") ? 1 : 0;
    return ha - hb || (a < b ? -1 : a > b ? 1 : 0);
  });
  const batches: UploadBatch[] = keys.map((key, i) => {
    const files = groups.get(key)!;
    const batchDir = join(args.stage, String(i + 1).padStart(2, "0"));
    for (const f of files) {
      const to = join(batchDir, f.path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(dir, f.path), to);
    }
    const [contentType, cacheControl] = key.split("\u0000") as [string, string];
    return { dir: batchDir, contentType, cacheControl, html: contentType.startsWith("text/html"), files: files.length };
  });
  const keep = new Set(listed.files.map((f) => f.path));
  const stale = existing.map((b) => b.name).filter((n) => !keep.has(n));
  const deletable = stale.filter((n) => SAFE_BLOB.test(n) && n.length <= WEBSITE_LIMITS.maxPathLength).sort();
  return {
    schemaVersion: 1,
    contentHash: listed.contentHash,
    batches,
    files: plan,
    uploaded: changed.size,
    unchanged: plan.length - changed.size,
    delete: deletable,
    ignored: stale.length - deletable.length,
  };
}
