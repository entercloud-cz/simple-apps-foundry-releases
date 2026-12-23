import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync, constants as fsc } from "node:fs";
import { join } from "node:path";
import { runIdVariable } from "../ci.js";
import { WEBSITE_LIMITS } from "../website.js";
import {
  COMMIT_RE,
  CheckFailed,
  DIGEST_RE,
  ENV_NAME_RE,
  KiB,
  MiB,
  REF_RE,
  exactKeys,
  isObject,
  own,
  parseJsonText,
  parseRunId,
  readCapped,
  slugProblem,
  writeJson,
} from "./common.js";
import { readSiteFiles } from "./website.js";

/**
 * A public website's release record on a GitHub instance (ADR-0090 section 10, ADR-0081 section 4, US16.13): what going
 * back to an earlier publish needs, kept by the publish job in the private container `saf-release` of the website's live
 * account, because a GitHub run's artifacts and the run itself expire. Bash moves it
 * (pipelines/shared/scripts/website-record.sh, `az storage blob` with Entra ID); this module decides and checks
 * (ADR-0088):
 *
 * - **The layout.** The folder `runs/{runId}/` of `saf-release` (the script names it; the unit federation's lifecycle
 *   rule deletes `saf-release/runs/` after 365 days): the four files a going back publishes again (the release manifest
 *   with its `site-files.json`, as the artifact `release-manifest` holds them; the release result of the publish; the
 *   content `site.tar`), then `record.json`, the record's own manifest: the website, the environment, the live account,
 *   the run, its commit, branch and content hash, and each file's SHA-256 and size. It goes up last, so a record without
 *   it is no record.
 * - **Who writes it** (`websiteRecordPlan`, `platform pipeline website-record`): the live publish job, after
 *   `website-deploy.sh` and its smoke test. Only a live publish of this run's content that succeeded keeps one; a draft,
 *   a publish that published nothing (an older run after a newer one) or failed, and a going back keep none, so a record
 *   always names the run that published its content. A going back to run N that succeeded renews run N's record instead
 *   (`refresh`): a metadata write on each of its blobs starts its 365 days again, as a redeploy on Azure DevOps renews
 *   run N's retention lease (ADR-0081 section 4).
 * - **Who reads it** (`websiteRecordCheck`, `platform pipeline website-record-check`): the publish job of the portal's
 *   going back to run N, before `website-deploy.sh`, and its renewal after it: `record.json` first, checked with the
 *   folder's listing before any other file is read (a file the lifecycle rule deleted is a missing record, another size
 *   a damaged one), then the files, each against its hash, and what they say against the record and against this
 *   website, environment and account. Run N's content goes live again only from the default branch, as Azure DevOps's
 *   verify-source-run rules. A missing or damaged record stops the job before any write, with a plain reason.
 */

export const WEBSITE_RECORD_FILES = ["release-manifest.json", "site-files.json", "release-result.json", "site.tar"] as const;
export type WebsiteRecordFile = (typeof WEBSITE_RECORD_FILES)[number];
/** The record's own manifest, the last file written. */
export const WEBSITE_RECORD_MANIFEST = "record.json";
export const WEBSITE_RECORD_KIND = "website-release-record";
const CONTENT_TYPES: Record<WebsiteRecordFile | typeof WEBSITE_RECORD_MANIFEST, string> = {
  "release-manifest.json": "application/json",
  "site-files.json": "application/json",
  "release-result.json": "application/json",
  "site.tar": "application/x-tar",
  "record.json": "application/json",
};
/** site.tar: the content's limit plus the tar's headers (at most 10,000 files, three 512-byte blocks each with a long name). */
const LIMITS: Record<WebsiteRecordFile, number> = {
  "release-manifest.json": 16 * MiB,
  "site-files.json": 32 * MiB,
  "release-result.json": 1 * MiB,
  "site.tar": WEBSITE_LIMITS.maxBytes + 64 * MiB,
};
const MAX_RECORD = 64 * KiB;
/** The folder's listing (`az storage blob list --prefix runs/{N}/`): a handful of blobs. */
const MAX_LISTING = 1 * MiB;
/** delivery-names.bicep websiteStorageAccount: web{take(slugCompact,15)}{token}{h6}. */
const ACCOUNT_RE = /^web[a-z0-9]{3,21}$/;
const RECORD_KEYS = ["schemaVersion", "kind", "slug", "environment", "storageAccount", "target", "runId", "commit", "appRef", "contentHash", "files"];

const hex = (h: ReturnType<typeof createHash>): string => `sha256:${h.digest("hex")}`;

/** SHA-256 and size of a regular file (no link), read in pieces, refused above `max` bytes. */
function hashFile(path: string, max: number, label: string): { sha256: string; size: number } {
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new CheckFailed([`${label} is a symbolic link, which is not allowed.`]);
    throw new CheckFailed([`${label} cannot be read (${code ?? (e as Error).message}).`]);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new CheckFailed([`${label} is not a regular file.`]);
    if (st.size > max) throw new CheckFailed([`${label} is ${st.size} bytes, more than the limit of ${max} bytes.`]);
    const h = createHash("sha256");
    const buf = Buffer.alloc(Math.min(MiB, Math.max(st.size, 1)));
    let off = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, off);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      off += n;
      if (off > max) throw new CheckFailed([`${label} grew while it was read.`]);
    }
    if (off !== st.size) throw new CheckFailed([`${label} changed while it was read.`]);
    return { sha256: hex(h), size: off };
  } finally {
    closeSync(fd);
  }
}

function jsonOf(b: Buffer, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    throw new CheckFailed([`${label} is not valid UTF-8.`]);
  }
  return parseJsonText(text, label);
}

function objectOf(b: Buffer, label: string): Record<string, unknown> {
  const v = jsonOf(b, label);
  if (!isObject(v)) throw new CheckFailed([`${label} must be a JSON object.`]);
  return v;
}

function str(o: Record<string, unknown>, k: string): string | undefined {
  const v = own(o, k);
  return typeof v === "string" ? v : undefined;
}

function commonArgs(a: { slug: string; environment: string; account: string }): string[] {
  const problems: string[] = [];
  const sp = slugProblem(a.slug, "--slug");
  if (sp) problems.push(sp);
  if (!ENV_NAME_RE.test(a.environment)) problems.push("--environment must be an environment name.");
  if (!ACCOUNT_RE.test(a.account)) problems.push("--account must be the website's live storage account by naming (delivery-names.bicep websiteStorageAccount).");
  return problems;
}

// ------------------------------------------------------------------------------------------
// website-record: what the live publish job keeps
// ------------------------------------------------------------------------------------------

export interface WebsiteRecordPlan {
  schemaVersion: 1;
  action: "write" | "refresh" | "none";
  /** Why, in plain words. */
  reason: string;
  slug: string;
  environment: string;
  /** This run: whose record a write keeps. */
  runId: number;
  /** refresh: the run going back published again, whose record is renewed; otherwise null. */
  sourceRunId: number | null;
  storageAccount: string;
  /** write: the files in `out`, in the order they go up, record.json last. */
  files: { name: string; contentType: string }[];
}

export interface WebsiteRecordPlanArgs {
  /** website-deploy.sh's release-result.json of this job. */
  result: string;
  /** The release manifest and site-files.json this job published (saf-out/release-manifest). */
  manifest: string;
  siteFiles: string;
  /** The content this job published (saf-out/site/site.tar). */
  site: string;
  slug: string;
  environment: string;
  /** The website's live account by naming (delivery-names.bicep websiteStorageAccount). */
  account: string;
  /** An empty folder: a write copies the record's files there, with record.json. */
  out: string;
  /** A going back's job: the run it went back to (sourceRunId); a going back's result must name it. */
  sourceRunId?: string;
}

/**
 * `website-record`: after website-deploy.sh, whether this publish keeps a release record. Refuses (exit 1) what doesn't
 * add up: a result of another website, environment, account or run, a manifest or file list of other content. A write
 * copies the exact bytes of the four files into `out` and writes record.json there from the copies. A going back to run
 * N that succeeded is a refresh of run N's record; one that failed leaves no release-result.json and renews nothing.
 */
export function websiteRecordPlan(a: WebsiteRecordPlanArgs, env: NodeJS.ProcessEnv): WebsiteRecordPlan {
  const problems = commonArgs(a);
  const runVar = runIdVariable(env);
  const thisRun = parseRunId(env[runVar] ?? "");
  if (thisRun === undefined) problems.push(`${runVar} must be this run's ID.`);
  if (problems.length || thisRun === undefined) throw new CheckFailed(problems);
  const resultBytes = readCapped(a.result, LIMITS["release-result.json"], "release-result.json", { noFollow: true });
  const r = objectOf(resultBytes, "release-result.json");
  if (own(r, "kind") !== "website") problems.push("release-result.json is not a website's (kind website).");
  if (str(r, "slug") !== a.slug) problems.push("release-result.json is another website's.");
  if (str(r, "environment") !== a.environment) problems.push("release-result.json is another environment's.");
  if (str(r, "runId") !== String(thisRun)) problems.push("release-result.json is not this run's.");
  const target = str(r, "target");
  if (target !== "live" && target !== "draft") problems.push("release-result.json has no valid target (live or draft).");
  const action = str(r, "action");
  if (action !== "deliver" && action !== "redeploy") problems.push("release-result.json has no valid action (deliver or redeploy).");
  const result = str(r, "result") ?? "";
  if (!/^[a-z][a-z-]{0,39}$/.test(result)) problems.push("release-result.json has no valid result.");
  if (problems.length) throw new CheckFailed(problems);

  const plan: WebsiteRecordPlan = { schemaVersion: 1, action: "none", reason: "", slug: a.slug, environment: a.environment, runId: thisRun, sourceRunId: null, storageAccount: a.account, files: [] };
  if (target === "draft") {
    plan.reason = "a draft keeps no record";
    return plan;
  }
  if (result !== "succeeded") {
    plan.reason = `this publish published nothing (${result}): no record`;
    return plan;
  }
  if (action === "redeploy") {
    // A going back to run N that went live: run N's record is renewed, so its 365 days start again.
    const from = parseRunId(str(r, "imageRunId") ?? "");
    const asked = parseRunId(a.sourceRunId ?? "");
    if (str(r, "storageAccount") !== a.account) problems.push(`release-result.json names another storage account than the website's live account by naming (${a.account}).`);
    if (from === undefined || from === thisRun) problems.push("release-result.json of a going back names no earlier run's content.");
    else if (asked !== from) problems.push(`this going back published run ${from}'s record, not the run it was asked for (--source-run-id ${(a.sourceRunId ?? "").slice(0, 20) || "missing"}).`);
    if (problems.length || from === undefined) throw new CheckFailed(problems);
    plan.action = "refresh";
    plan.sourceRunId = from;
    plan.reason = `going back published the record of run ${from} again: its 365 days start again; no new record`;
    return plan;
  }

  // A live publish of this run's content: the record.
  if (str(r, "storageAccount") !== a.account) problems.push(`release-result.json names another storage account than the website's live account by naming (${a.account}).`);
  if (str(r, "imageRunId") !== String(thisRun)) problems.push("release-result.json of a publish names another run's content.");
  if (existsSync(a.out) && readdirSync(a.out).length) problems.push("--out must be an empty folder.");
  if (problems.length) throw new CheckFailed(problems);
  for (const [label, path] of [["the release manifest", a.manifest], ["site-files.json", a.siteFiles], ["site.tar", a.site]] as const) {
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new CheckFailed([`${label} of this publish is missing or not a regular file.`]);
  }
  mkdirSync(a.out, { recursive: true });
  const manifestBytes = readCapped(a.manifest, LIMITS["release-manifest.json"], "the release manifest", { noFollow: true });
  const siteFilesBytes = readCapped(a.siteFiles, LIMITS["site-files.json"], "site-files.json", { noFollow: true });
  writeFileSync(join(a.out, "release-manifest.json"), manifestBytes);
  writeFileSync(join(a.out, "site-files.json"), siteFilesBytes);
  writeFileSync(join(a.out, "release-result.json"), resultBytes);
  copyFileSync(a.site, join(a.out, "site.tar"), fsc.COPYFILE_EXCL);

  // What goes up is what is checked: the copies.
  const m = objectOf(manifestBytes, "the release manifest");
  const facts = websiteManifestFacts(m, "the release manifest", a.slug, thisRun);
  const siteFiles = readSiteFiles(join(a.out, "site-files.json"));
  if (siteFiles.contentHash !== facts.contentHash) problems.push("site-files.json is not the content the release manifest names (content hash).");
  if (str(r, "digest") !== facts.contentHash) problems.push("release-result.json names other content than the release manifest.");
  if (str(r, "commit") !== facts.commit) problems.push("release-result.json names another commit than the release manifest.");
  if (problems.length) throw new CheckFailed(problems);
  const files = {} as Record<WebsiteRecordFile, { sha256: string; size: number }>;
  for (const f of WEBSITE_RECORD_FILES) files[f] = hashFile(join(a.out, f), LIMITS[f], f);
  writeJson(join(a.out, WEBSITE_RECORD_MANIFEST), {
    schemaVersion: 1,
    kind: WEBSITE_RECORD_KIND,
    slug: a.slug,
    environment: a.environment,
    storageAccount: a.account,
    target: "live",
    runId: thisRun,
    commit: facts.commit,
    appRef: facts.appRef,
    contentHash: facts.contentHash,
    files,
  });
  plan.action = "write";
  plan.reason = `run ${thisRun} published ${facts.contentHash} to the live website: keep its record`;
  const order: (WebsiteRecordFile | typeof WEBSITE_RECORD_MANIFEST)[] = [...WEBSITE_RECORD_FILES, WEBSITE_RECORD_MANIFEST];
  plan.files = order.map((name) => ({ name, contentType: CONTENT_TYPES[name] }));
  return plan;
}

interface ManifestFacts {
  commit: string;
  appRef: string;
  contentHash: string;
}

/** The fields of a website's live release manifest a record relies on (website.ts websiteReleaseManifest writes it). */
function websiteManifestFacts(m: Record<string, unknown>, label: string, slug: string, runId: number): ManifestFacts {
  const problems: string[] = [];
  if (own(m, "schemaVersion") !== 1) problems.push(`${label} has an unsupported schemaVersion.`);
  if (own(m, "kind") !== "website") problems.push(`${label} is not a website's (kind website).`);
  if (own(m, "target") !== "live") problems.push(`${label} was made for the draft, not the live website.`);
  if (own(m, "slug") !== slug) problems.push(`${label} is another website's.`);
  if (own(m, "runId") !== runId) problems.push(`${label} names run ${String(own(m, "runId")).slice(0, 20)}, not run ${runId}.`);
  const commit = str(m, "commit");
  if (!commit || !COMMIT_RE.test(commit)) problems.push(`${label} has no valid commit.`);
  const appRef = str(m, "appRef");
  if (!appRef || !REF_RE.test(appRef) || appRef.length > 1024) problems.push(`${label} has no valid appRef.`);
  const contentHash = str(m, "contentHash");
  if (!contentHash || !DIGEST_RE.test(contentHash)) problems.push(`${label} has no valid content hash.`);
  else if (own(m, "digest") !== contentHash) problems.push(`${label}'s digest is not its content hash.`);
  if (problems.length) throw new CheckFailed(problems);
  return { commit: commit as string, appRef: appRef as string, contentHash: contentHash as string };
}

export function formatWebsiteRecordPlan(p: WebsiteRecordPlan): string {
  const run = p.action === "refresh" ? p.sourceRunId : p.runId;
  return `${p.action.toUpperCase()}  release record of run ${run} of the website ${p.slug} in ${p.environment}: ${p.reason}\n`;
}

// ------------------------------------------------------------------------------------------
// website-record-check: going back reads run N's record
// ------------------------------------------------------------------------------------------

export interface WebsiteRecordCheckArgs {
  /** runs/{N}/record.json as the job downloaded it. */
  record: string;
  runId: string;
  slug: string;
  environment: string;
  /** The website's live account by naming: the record must be its own. */
  account: string;
  defaultBranch: string;
  /**
   * Required without `files`: the folder's listing, `az storage blob list --prefix runs/{N}/` as `[{name, size}]`, so a
   * file the lifecycle rule deleted, or one of another size, is refused before any other file is downloaded.
   */
  listing?: string;
  /** The downloaded files: without it only record.json and the listing are checked, before any other file is read. */
  files?: string;
}

export interface WebsiteRecordSource {
  runId: number;
  commit: string;
  appRef: string;
  path: "rollback";
}

export type WebsiteRecordCheck =
  | { stage: "record"; runId: number; files: WebsiteRecordFile[] }
  | { stage: "files"; runId: number; source: WebsiteRecordSource };

interface RecordFacts {
  commit: string;
  appRef: string;
  contentHash: string;
  files: Record<WebsiteRecordFile, { sha256: string; size: number }>;
}

/**
 * `website-record-check`: may run N's record go live again in this website's environment? Without `files`, record.json
 * only (before any other file is downloaded): a record of this website, environment, live account and run, of the
 * default branch, naming exactly the four files with bounded sizes. With `files`, also the downloaded files: exactly the
 * four regular files, each with the hash and size record.json names; a live release manifest of run N with the record's
 * commit, branch and content; site-files.json of that content; the release result of run N's own live publish in this
 * account. Writes source.json then (path rollback, as verify-source-run on Azure DevOps), which website-deploy.sh reads
 * for a going back. Every refusal says what is wrong, so the job stops before any write.
 */
export function websiteRecordCheck(a: WebsiteRecordCheckArgs): WebsiteRecordCheck {
  const problems = commonArgs(a);
  const runId = parseRunId(a.runId);
  if (runId === undefined) problems.push("--run-id must be a positive run id.");
  if (!a.defaultBranch.startsWith("refs/heads/") || a.defaultBranch === "refs/heads/" || !REF_RE.test(a.defaultBranch)) problems.push('--default-branch must be a branch ref starting with "refs/heads/".');
  if (problems.length || runId === undefined) throw new CheckFailed(problems);
  const damaged = (what: string): string => `the release record of run ${runId} is damaged: ${what}.`;
  const rec = recordFacts(a, runId, damaged);
  if (a.files === undefined) {
    if (a.listing === undefined) throw new CheckFailed(["--listing (the record folder's blob list) is required without --files."]);
    listedFiles(a.listing, a.environment, runId, rec, damaged);
    return { stage: "record", runId, files: [...WEBSITE_RECORD_FILES] };
  }

  // The downloaded files: exactly the four regular files, each the bytes record.json names.
  const names = readdirSync(a.files).sort();
  if (names.join(" ") !== [...WEBSITE_RECORD_FILES].sort().join(" ")) throw new CheckFailed([damaged(`the download holds ${names.length} file(s), not exactly ${WEBSITE_RECORD_FILES.join(", ")}`)]);
  for (const f of WEBSITE_RECORD_FILES) {
    const got = hashFile(join(a.files, f), LIMITS[f], f);
    if (got.sha256 !== rec.files[f].sha256 || got.size !== rec.files[f].size) throw new CheckFailed([damaged(`${f} is not the file record.json names`)]);
  }
  let m: ManifestFacts;
  let r: Record<string, unknown>;
  let siteHash: string;
  try {
    m = websiteManifestFacts(objectOf(readCapped(join(a.files, "release-manifest.json"), LIMITS["release-manifest.json"], "release-manifest.json", { noFollow: true }), "release-manifest.json"), "its release manifest", a.slug, runId);
    siteHash = readSiteFiles(join(a.files, "site-files.json")).contentHash;
    r = objectOf(readCapped(join(a.files, "release-result.json"), LIMITS["release-result.json"], "release-result.json", { noFollow: true }), "release-result.json");
  } catch (e) {
    if (e instanceof CheckFailed) throw new CheckFailed(e.problems.map((p) => damaged(p.replace(/\.$/, ""))));
    throw e;
  }
  if (m.commit !== rec.commit || m.appRef !== rec.appRef || m.contentHash !== rec.contentHash) problems.push(damaged("its release manifest names another commit, branch or content than record.json"));
  if (siteHash !== rec.contentHash) problems.push(damaged("its site-files.json is not the content record.json names"));
  if (own(r, "kind") !== "website" || str(r, "target") !== "live" || str(r, "result") !== "succeeded" || str(r, "action") !== "deliver") {
    problems.push(damaged("its release result is not a live publish that succeeded"));
  }
  if (str(r, "slug") !== a.slug || str(r, "environment") !== a.environment || str(r, "storageAccount") !== a.account) {
    problems.push(damaged("its release result is another website's, environment's or account's"));
  }
  if (str(r, "runId") !== String(runId) || str(r, "imageRunId") !== String(runId)) problems.push(damaged(`its release result is not run ${runId}'s own publish`));
  if (str(r, "digest") !== rec.contentHash || str(r, "commit") !== rec.commit) problems.push(damaged("its release result names other content than record.json"));
  if (problems.length) throw new CheckFailed(problems);
  return { stage: "files", runId, source: { runId, commit: rec.commit, appRef: rec.appRef, path: "rollback" } };
}

/** record.json: this website's, environment's, account's and run's, of the default branch, naming the four files. */
function recordFacts(a: WebsiteRecordCheckArgs, runId: number, damaged: (what: string) => string): RecordFacts {
  let rec: Record<string, unknown>;
  try {
    rec = objectOf(readCapped(a.record, MAX_RECORD, "record.json", { noFollow: true }), "record.json");
  } catch (e) {
    if (e instanceof CheckFailed) throw new CheckFailed(e.problems.map((p) => damaged(p.replace(/\.$/, ""))));
    throw e;
  }
  const shape = exactKeys(rec, RECORD_KEYS, "record.json");
  if (shape.length || own(rec, "schemaVersion") !== 1 || own(rec, "kind") !== WEBSITE_RECORD_KIND) {
    throw new CheckFailed([damaged(`record.json is not a website's release record (schemaVersion 1, kind ${WEBSITE_RECORD_KIND}${shape.length ? `; ${(shape[0] ?? "").replace(/\.$/, "")}` : ""})`)]);
  }
  // Whose record it is, in plain words: these refusals are no damage, the record is another one's.
  const owner: string[] = [];
  if (own(rec, "slug") !== a.slug) owner.push(`the release record of run ${runId} is another website's, not ${a.slug}'s.`);
  if (own(rec, "environment") !== a.environment) owner.push(`the release record of run ${runId} is another environment's, not ${a.environment}'s.`);
  if (own(rec, "storageAccount") !== a.account) owner.push(`the release record of run ${runId} was kept for another storage account, not the website's live account ${a.account}.`);
  if (own(rec, "runId") !== runId) owner.push(`the release record in the folder of run ${runId} is not run ${runId}'s.`);
  if (owner.length) throw new CheckFailed(owner);
  const problems: string[] = [];
  if (own(rec, "target") !== "live") problems.push(damaged("it is not a live publish's (a draft keeps no record)"));
  const commit = str(rec, "commit");
  if (!commit || !COMMIT_RE.test(commit)) problems.push(damaged("it has no valid commit"));
  const appRef = str(rec, "appRef");
  if (!appRef || !REF_RE.test(appRef) || appRef.length > 1024) problems.push(damaged("it has no valid appRef"));
  const contentHash = str(rec, "contentHash");
  if (!contentHash || !DIGEST_RE.test(contentHash)) problems.push(damaged("it has no valid content hash"));
  const files = {} as Record<WebsiteRecordFile, { sha256: string; size: number }>;
  const list = own(rec, "files");
  if (!isObject(list) || Object.keys(list).sort().join(" ") !== [...WEBSITE_RECORD_FILES].sort().join(" ")) {
    problems.push(damaged(`it must name exactly the files ${WEBSITE_RECORD_FILES.join(", ")}`));
  } else {
    for (const f of WEBSITE_RECORD_FILES) {
      const e = own(list, f);
      const sha256 = isObject(e) ? own(e, "sha256") : undefined;
      const size = isObject(e) ? own(e, "size") : undefined;
      if (!isObject(e) || Object.keys(e).sort().join(" ") !== "sha256 size" || typeof sha256 !== "string" || !DIGEST_RE.test(sha256)) {
        problems.push(damaged(`${f} has no valid sha256`));
      } else if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 2 || size > LIMITS[f]) {
        problems.push(damaged(`${f} has no size up to ${LIMITS[f]} bytes`));
      } else files[f] = { sha256, size };
    }
  }
  if (problems.length) throw new CheckFailed(problems);
  if (appRef !== a.defaultBranch) {
    throw new CheckFailed([`run ${runId} was published from ${appRef as string}, not from the website's default branch ${a.defaultBranch}: only the default branch goes live.`]);
  }
  return { commit: commit as string, appRef: appRef as string, contentHash: contentHash as string, files };
}

/**
 * The folder's listing against record.json: every file it names is there, with the size it names. A file that is gone
 * is a missing record, in plain words (the lifecycle rule deletes a record blob by blob); another size is damage.
 */
function listedFiles(path: string, environment: string, runId: number, rec: RecordFacts, damaged: (what: string) => string): void {
  const v = jsonOf(readCapped(path, MAX_LISTING, "the record's listing", { noFollow: true }), "the record's listing");
  if (!Array.isArray(v)) throw new CheckFailed(["the record's listing must be a JSON array (az storage blob list)."]);
  const prefix = `runs/${runId}/`;
  const sizes = new Map<string, unknown>();
  for (const e of v) {
    const name = isObject(e) ? own(e, "name") : undefined;
    if (!isObject(e) || typeof name !== "string") throw new CheckFailed(["the record's listing has an entry without a name."]);
    if (!name.startsWith(prefix)) throw new CheckFailed([`the record's listing names ${name.slice(0, 80)}, outside ${prefix}.`]);
    sizes.set(name.slice(prefix.length), own(e, "size"));
  }
  const gone = WEBSITE_RECORD_FILES.filter((f) => !sizes.has(f));
  if (gone.length) {
    throw new CheckFailed([
      `there is no complete release record of run ${runId} in ${environment}, so the website can't go back to it: ${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} gone, as the lifecycle rule deletes a record 365 days after it was kept or last renewed by a going back.`,
    ]);
  }
  const problems = WEBSITE_RECORD_FILES.filter((f) => sizes.get(f) !== rec.files[f].size).map((f) =>
    damaged(`${f} is ${String(sizes.get(f)).slice(0, 20)} bytes in the record's folder, not the ${rec.files[f].size} bytes record.json names`),
  );
  if (problems.length) throw new CheckFailed(problems);
}

export function formatWebsiteRecordCheck(a: WebsiteRecordCheckArgs, c: WebsiteRecordCheck): string {
  if (c.stage === "record") return `OK  the release record of run ${c.runId} is ${a.slug}'s in ${a.environment}; reading its files\n`;
  return `OK  run ${c.runId} (${c.source.commit}, ${c.source.appRef}) may go live again in ${a.environment}: its release record is sound\n`;
}
