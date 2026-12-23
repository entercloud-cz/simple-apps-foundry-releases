import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { FORBIDDEN_DIR_NAMES } from "../files.js";
import { githubCallerFile } from "../github/names.js";
import { hostsApps } from "../hosts-apps.js";
import { join, resolve } from "node:path";
import { CheckFailed, UsageError } from "../pipeline/common.js";
import { appResultLines, instanceEnvironmentsOrdered, parseInstanceText } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { parseYaml, schemaDir } from "../schema.js";
import { describedRoles } from "../roles.js";
import type { DescribedRole } from "../roles.js";
import { THEME_CUSTOM, THEME_NONE, customThemePlaceholder, themeByIdFor, themeChoicesFor, themeJson, themeSeedCss } from "../themes.js";
import type { AppTheme } from "../themes.js";
import { APP_KINDS, REPOSITORY_TEMPLATES, UNSAFE_TEXT, appKind, instanceProblems, repositoryTemplate, validateAppText } from "../validate-app.js";
import type { AppData, AppKind, RepositoryTemplate } from "../validate-app.js";
import { toolVersion } from "../version.js";
import { cliInstallCommand, cliReleasesValue } from "./cli-install.js";
import { isLinesPlaceholder, stackPlaceholders, stackValueProblems } from "./commands.js";
import type { StackValue } from "./commands.js";

/**
 * `platform repo render` (ADR-0039): the starter of an app repository, rendered from the template
 * manifest (templates/app/manifest.json, format in templates/README.md) and the app's stack.
 *
 * - A stack (node-ts, python-fastapi, dotnet): every file of templates/stacks/<stack>/ (mode
 *   create), then every `files` entry of the manifest. Provisioning pushes the result as the one
 *   commit that creates `main` of an empty repository.
 * - byo: only the manifest entries whose target is listed in `onboarding` (agent files and
 *   platform.yaml), applied to the repository's current files. Provisioning proposes the result in
 *   a pull request; it never pushes to the default branch.
 * - No repository.template: unmanaged (definitions from before ADR-0039). There is nothing to
 *   render; it is an error unless `template` is given explicitly.
 *
 * Modes are applied against `existing` (the target repository's current files): `create` never
 * overwrites, `managed` always writes (`preserveBlock` keeps the block of the existing file),
 * `mergeLines` appends the missing lines, `mirror` makes the target a copy of its source in the
 * result. The result lists only the files that change. The output is deterministic: the same
 * inputs, date and templates give the same bytes, sorted by path.
 *
 * The app's theme (ADR-0044, app.yaml `ui.theme`, or `theme` in the options): entries with
 * `"when": "theme"` are written only for an offered theme or `custom`, never for `none` (or no
 * `ui`). Their `generate` content comes from themes.ts: theme/theme.css and theme/theme.json with
 * the theme's tokens, or for `custom` the first built-in theme's tokens marked as placeholders.
 *
 * The app's kind (ADR-0080, app.yaml `kind`): an entry with `"kind": "app"` or `"kind": "website"` is
 * written only for that kind, an entry without one for both. A public website gets its own AGENTS.md,
 * skills, platform.yaml, README and theme location (public/theme/theme.css, published with the site); an
 * app's set is exactly what it was before websites. The website stack is `static` (its stack entry says
 * `"kind": "website"`); `byo` serves both kinds.
 */

export interface RepoRenderOptions {
  /** templates/ of the core release (holds app/manifest.json and stacks/). Default: defaultTemplatesDir(). */
  templatesDir?: string;
  /** CREATED_DATE, YYYY-MM-DD. Default: today (UTC). */
  date?: string;
  /** Override of the app's repository.template, e.g. "byo" to onboard a repository that already has content. */
  template?: RepositoryTemplate;
  /**
   * The repository's current files below repoRenderScope() (POSIX paths relative to the repository
   * root). Absent paths count as missing. Default: an empty repository.
   */
  existing?: ReadonlyMap<string, Buffer>;
  /** Path of the app definition, for messages and the slug == directory check. Default apps/<slug>/app.yaml. */
  appPath?: string;
  /** Override of the app's ui.theme: a theme id the instance offers, `none` or `custom`. */
  theme?: string;
  /**
   * A website's draft address (https://{host}/), for AGENTS.md: provisioning reads it from the landing zone's output
   * draftWebEndpointHost when it seeds the repository (ADR-0080 amended 2026-11-30). Without it, AGENTS.md points to the portal.
   */
  draftUrl?: string;
}

export interface RenderedFile {
  /** POSIX path relative to the repository root. */
  path: string;
  /** add = new file, edit = changes an existing file, delete = removed (only in a mirror target). */
  change: "add" | "edit" | "delete";
  /** The new content (empty for delete). */
  content: Buffer;
}

export interface RepoRender {
  slug: string;
  template: RepositoryTemplate;
  /** The theme written (a theme id or `custom`), or `none`: no theme, or a template without theme files (byo). */
  theme: string;
  /** The kind the files are for (ADR-0080): app or website. */
  kind: AppKind;
  /** The files that change, sorted by path. */
  files: RenderedFile[];
}

export interface RepoRenderScope {
  /** Single files the render writes or reads. */
  files: string[];
  /** Folders whose whole content the render reads (skills and their mirrors). */
  dirs: string[];
}

interface ManifestEntry {
  source?: string;
  target: string;
  from?: string;
  mode?: "create" | "managed" | "mergeLines" | "mergeJson";
  type?: "dir" | "mirror";
  preserveBlock?: string;
  /** Written only when the condition holds: `theme` = the app has a theme (an offered one or custom). */
  when?: "theme";
  /**
   * A managed agent file that `platform agent-files update` writes only where the repository has this other path: the
   * dev container's install script where `.devcontainer/devcontainer.json` is (restored there when it is missing; a
   * repository without a dev container gets none). Creation writes it like any entry.
   */
  ifPresent?: string;
  /** Written only for this kind of app (ADR-0080); absent = for every kind. */
  kind?: AppKind;
  /** Content made by the CLI instead of a source file (needs `when: theme`). */
  generate?: (typeof GENERATORS)[number];
}

/** The `generate` values: the theme of the app (themes.ts). */
const GENERATORS = ["themeCss", "themeJson"] as const;

interface Manifest {
  placeholders: Record<string, { from: "app" | "stack" | "instance" | "core" }>;
  files: ManifestEntry[];
  onboarding: string[];
  /** The agent files: what `platform sync-agent-files` keeps and `platform agent-files update` renders again (ADR-0076). */
  syncAgentFiles: string[];
  /**
   * Skills the platform no longer ships (ADR-0080 amended 2026-11-30): `platform agent-files update` removes a skill of that
   * name from `.agents/skills` (and so its mirror) when its frontmatter says it is that skill, for the kind named.
   */
  retiredSkills?: { name: string; kind?: AppKind }[];
  /** `kind`: the kind the stack is for (absent: byo, both); `websiteValues`: byo's values for a website (ADR-0080). */
  stacks: Record<string, { source: string | null; values: Record<string, StackValue>; kind?: AppKind; websiteValues?: Record<string, StackValue> }>;
}

const MANIFEST = "app/manifest.json";
const PATH_RE = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._/-]+$/;
/** A path of the target repository: relative, no `.`/`..` segment, no backslash or NUL. */
const REPO_PATH_RE = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\\\0]+$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_]+)\}\}/g;
const MERGE_HEADER = "# Added by the platform template";
/** Shown where the instance has no value yet (portal.apiBaseUrl). */
export const NOT_CONFIGURED = "not configured yet";
/** PLATFORM_DOCS_URL: the instance schema has no documentation link (yet). */
export const DOCS_FALLBACK = "ask the platform team";

/** templates/ next to the CLI in a core checkout (tools/platform-cli/dist/src/repo -> repo root). */
export function defaultTemplatesDir(): string | undefined {
  const dir = resolve(import.meta.dirname, "..", "..", "..", "..", "..", "templates");
  return existsSync(join(dir, MANIFEST)) ? dir : undefined;
}

/**
 * The app templates bundled into the CLI package (dist/templates: app/manifest.json and app/agent-files only, copied by
 * scripts/copy-schemas.mjs), for `platform agent-files update` and its check in an app repository (ADR-0076).
 */
export function bundledTemplatesDir(): string | undefined {
  const dir = resolve(import.meta.dirname, "..", "..", "templates");
  return existsSync(join(dir, MANIFEST)) ? dir : undefined;
}

/** The templates the agent files come from: the core checkout's, else the bundled ones. */
export function agentTemplatesDir(opts: { templatesDir?: string } = {}): string | undefined {
  return opts.templatesDir ?? defaultTemplatesDir() ?? bundledTemplatesDir();
}

function templatesDirOf(opts: { templatesDir?: string }): string {
  const dir = opts.templatesDir ?? defaultTemplatesDir();
  if (!dir) throw new UsageError("the app templates were not found next to the CLI; pass --templates <core checkout>/templates.");
  if (!existsSync(join(dir, MANIFEST))) throw new UsageError(`${dir} has no ${MANIFEST}: --templates must be the templates/ folder of a core checkout.`);
  return dir;
}

function bad(msg: string): never {
  throw new CheckFailed([`templates/${MANIFEST}: ${msg}`]);
}

/** Reads and checks the parts of manifest.json (formatVersion 1) the renderer uses. */
export function loadManifest(templatesDir: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(templatesDir, MANIFEST), "utf8"));
  } catch (e) {
    bad(`cannot be read (${(e as Error).message}).`);
  }
  const m = raw as Record<string, unknown>;
  if (!m || typeof m !== "object" || m.formatVersion !== 1) bad("formatVersion must be 1.");
  if (!m.placeholders || typeof m.placeholders !== "object") bad('"placeholders" must be an object.');
  if (!Array.isArray(m.files)) bad('"files" must be an array.');
  if (!Array.isArray(m.onboarding) || !m.onboarding.every((t) => typeof t === "string")) bad('"onboarding" must be a list of targets.');
  if (!m.stacks || typeof m.stacks !== "object") bad('"stacks" must be an object.');
  if (m.retiredSkills !== undefined && !(Array.isArray(m.retiredSkills) && m.retiredSkills.every((r) => r && typeof r === "object" && /^[a-z][a-z0-9-]{0,63}$/.test(String((r as { name?: unknown }).name)))))
    bad('"retiredSkills" must be a list of { name, kind? }.');
  const files = (m.files as ManifestEntry[]).map((e, i) => {
    if (!e || typeof e !== "object" || typeof e.target !== "string" || !PATH_RE.test(e.target)) bad(`files[${i}] needs a relative "target".`);
    if (e.when !== undefined && e.when !== "theme") bad(`files[${i}] has an unknown "when" ${JSON.stringify(e.when)} (theme).`);
    if (e.ifPresent !== undefined && (typeof e.ifPresent !== "string" || !PATH_RE.test(e.ifPresent) || e.ifPresent === e.target || e.mode !== "managed" || e.type !== undefined || e.generate !== undefined || e.when !== undefined)) {
      bad(`files[${i}]: "ifPresent" names another file of the repository, for a single managed file without "when".`);
    }
    if (e.kind !== undefined && !(APP_KINDS as readonly string[]).includes(e.kind)) bad(`files[${i}] has an unknown "kind" ${JSON.stringify(e.kind)} (${APP_KINDS.join(", ")}).`);
    if (e.type === "mirror") {
      if (typeof e.from !== "string" || !PATH_RE.test(e.from)) bad(`files[${i}] (mirror) needs a relative "from".`);
      if (e.when !== undefined) bad(`files[${i}]: a mirror can't have "when".`);
      if (e.kind !== undefined) bad(`files[${i}]: a mirror serves every kind; it can't have "kind".`);
    } else if (e.generate !== undefined) {
      if (!GENERATORS.includes(e.generate)) bad(`files[${i}] has an unknown "generate" ${JSON.stringify(e.generate)} (${GENERATORS.join(", ")}).`);
      if (e.source !== undefined || e.type !== undefined || e.preserveBlock !== undefined) bad(`files[${i}]: a generated file has no "source", "type" or "preserveBlock".`);
      if (e.when !== "theme") bad(`files[${i}]: a generated theme file needs "when": "theme".`);
      if (!["create", "managed"].includes(String(e.mode))) bad(`files[${i}]: a generated file needs mode create or managed.`);
    } else {
      if (typeof e.source !== "string" || !PATH_RE.test(e.source)) bad(`files[${i}] needs a relative "source".`);
      if (!["create", "managed", "mergeLines", "mergeJson"].includes(String(e.mode))) bad(`files[${i}] has an unknown mode ${JSON.stringify(e.mode)}.`);
      if (e.type === "dir" && (e.mode === "mergeLines" || e.mode === "mergeJson")) bad(`files[${i}]: a dir entry can't use ${e.mode}.`);
      if (e.preserveBlock !== undefined && (e.mode !== "managed" || !/^[a-z][a-z0-9-]*$/.test(e.preserveBlock))) bad(`files[${i}]: preserveBlock needs mode managed and an id.`);
    }
    return e;
  });
  // One entry per target and kind: two entries for the same target must be of different kinds (ADR-0080). Entries that
  // only add (mergeJson) may share a target: an app's .claude/settings.json adds `platform app roles` to the common one
  // (ADR-0080 amended 2026-11-30).
  for (const kind of APP_KINDS) {
    const seen = new Map<string, ManifestEntry>();
    for (const e of files.filter((x) => x.kind === undefined || x.kind === kind)) {
      if (e.type === "mirror") continue;
      const first = seen.get(e.target);
      if (first && !(first.mode === "mergeJson" && e.mode === "mergeJson")) bad(`two entries write ${e.target} for kind ${kind}; give them different "kind"s.`);
      if (!first) seen.set(e.target, e);
    }
  }
  const targets = new Set(files.map((e) => e.target));
  for (const t of m.onboarding as string[]) if (!targets.has(t)) bad(`onboarding target ${t} is not a target of "files".`);
  if (!Array.isArray(m.syncAgentFiles) || !m.syncAgentFiles.every((t) => typeof t === "string" && targets.has(t))) bad('"syncAgentFiles" must be a list of targets of "files".');
  for (const e of files) if (e.ifPresent !== undefined && !(m.syncAgentFiles as string[]).includes(e.target)) bad(`${e.target} has "ifPresent", which only "syncAgentFiles" entries can have.`);
  const stacks = m.stacks as Manifest["stacks"];
  for (const id of REPOSITORY_TEMPLATES) {
    const st = stacks[id];
    if (!st || typeof st.values !== "object") bad(`stacks.${id} is missing.`);
    for (const p of stackValueProblems(st.values)) bad(`stacks.${id}.values: ${p}`);
    if ((id === "byo") !== (st.source === null)) bad(`stacks.${id}.source must be ${id === "byo" ? "null" : "a folder"}.`);
    if (st.source !== null && !PATH_RE.test(st.source)) bad(`stacks.${id}.source must be a relative folder.`);
    if (st.kind !== undefined && !(APP_KINDS as readonly string[]).includes(st.kind)) bad(`stacks.${id}.kind must be one of ${APP_KINDS.join(", ")}.`);
    if (st.websiteValues !== undefined && (typeof st.websiteValues !== "object" || st.kind !== undefined)) bad(`stacks.${id}.websiteValues is only for a stack of both kinds (byo).`);
    if (st.websiteValues !== undefined) for (const p of stackValueProblems(st.websiteValues)) bad(`stacks.${id}.websiteValues: ${p}`);
  }
  return { placeholders: m.placeholders as Manifest["placeholders"], files, onboarding: m.onboarding as string[], syncAgentFiles: m.syncAgentFiles as string[], stacks, ...(m.retiredSkills ? { retiredSkills: m.retiredSkills as Manifest["retiredSkills"] } : {}) };
}

/**
 * Files of a template folder, sorted, POSIX paths relative to it. Symbolic links are refused. Build output and
 * downloaded dependencies (FORBIDDEN_DIR_NAMES: bin/, obj/, node_modules/) are skipped: they are git-ignored, never
 * part of a template, and an editor that restores a stack in place (the C# extension in a core checkout) creates them.
 */
function listTemplateDir(root: string, label: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) throw new CheckFailed([`${label}/${child} is a symbolic link, which is not allowed in templates.`]);
      if (e.isDirectory() && (FORBIDDEN_DIR_NAMES as readonly string[]).includes(e.name)) continue;
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) out.push(child);
    }
  };
  if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new CheckFailed([`${label} is not a folder.`]);
  walk("");
  return out.sort();
}

const stripTmpl = (p: string): string => (p.endsWith(".tmpl") ? p.slice(0, -".tmpl".length) : p);

/** The kind a stack is for (ADR-0080): its `kind` in the manifest; `byo` (no kind) serves both, an app by default. */
export function stackKind(m: Pick<Manifest, "stacks">, template: RepositoryTemplate): AppKind | undefined {
  return m.stacks[template]?.kind;
}

/** The entries of a render: the kind's (and every kind's), and for byo only the onboarding set. Undefined kind = all. */
function entriesFor(m: Manifest, template: RepositoryTemplate, kind?: AppKind): ManifestEntry[] {
  const ofKind = m.files.filter((e) => kind === undefined || e.kind === undefined || e.kind === kind);
  return template === "byo" ? ofKind.filter((e) => m.onboarding.includes(e.target)) : ofKind;
}

/**
 * The paths a render of `template` writes or reads: what provisioning has to fetch from a
 * repository with content (byo) to pass it as `existing`. For byo, the paths of both kinds (an app's and
 * a website's onboarding set, ADR-0080): reading a path a render then doesn't write is harmless.
 */
export function repoRenderScope(template: RepositoryTemplate, opts: { templatesDir?: string } = {}): RepoRenderScope {
  const dir = templatesDirOf(opts);
  const m = loadManifest(dir);
  const files = new Set<string>();
  const dirs = new Set<string>();
  const stack = m.stacks[template]?.source;
  if (template !== "byo" && stack) for (const f of listTemplateDir(join(dir, stack), `templates/${stack}`)) files.add(stripTmpl(f));
  for (const e of entriesFor(m, template, stackKind(m, template))) {
    if (e.type === "dir" || e.type === "mirror") {
      dirs.add(e.target);
      if (e.from) dirs.add(e.from);
    } else files.add(e.target);
  }
  return { files: [...files].sort(), dirs: [...dirs].sort() };
}

function manifestSchemaVersion(): string {
  const schema = JSON.parse(readFileSync(join(schemaDir(), "app-manifest.schema.json"), "utf8")) as { properties?: { schemaVersion?: { const?: unknown } } };
  const v = schema.properties?.schemaVersion?.const;
  if (typeof v !== "string") throw new Error("app-manifest.schema.json has no schemaVersion const");
  return v;
}

function checkDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : undefined;
  if (!m || !d || d.toISOString().slice(0, 10) !== date) throw new UsageError(`--date "${date.slice(0, 40)}" is not a date (YYYY-MM-DD).`);
  return date;
}

/**
 * The app's data services in plain words, for the Data row of AGENTS.md: an agent that doesn't
 * know the app has a database builds browser storage instead (test-02, 2026-11-24).
 */
export function appDataText(app: Pick<AppData, "data">): string {
  const parts: string[] = [];
  const engine = app.data?.database?.engine;
  if (engine === "azureSql") parts.push("Azure SQL database (skill database-sql)");
  else if (engine === "postgres") parts.push("PostgreSQL database (skill database-postgres)");
  if (app.data?.storage) parts.push("Blob Storage for files (skill blob-storage)");
  return parts.length ? parts.join(", ") : "none yet";
}

/** A description as one safe line of the This app table (no line break, backtick, |, < or >). */
const tableText = (s: string | undefined): string | undefined => {
  const t = s?.replace(/[\r\n]+/g, " ").replace(/[`|<>]/g, " ").replaceAll("{{", "{ {").replace(/\s+/g, " ").trim();
  return t ? t : undefined;
};

/**
 * The app's roles and what each may do, for the Roles row of AGENTS.md: "Reader: Can see …; Editor: …", so the
 * agent implements each role as meant (roles.ts; `platform app roles` prints the current ones).
 */
export function rolesText(roles: readonly Pick<DescribedRole, "value" | "description" | "level">[]): string {
  if (roles.length === 0) return "none";
  return roles.map((r) => `${r.value} (level ${r.level ?? "none: no access"}): ${tableText(r.description) ?? "no description yet"}`).join("; ");
}

/** The app's roles as .platform/roles.json (ADR-0078), one line: what the starters' access policy reads. */
export function rolesJson(signIn: boolean, roles: readonly DescribedRole[]): string {
  return JSON.stringify({
    signIn,
    roles: signIn
      ? roles.map((r) => ({
          value: r.value,
          displayName: tableText(r.displayName) ?? r.value,
          ...(tableText(r.description) ? { description: tableText(r.description) } : {}),
          ...(r.level ? { level: r.level } : {}),
        }))
      : [],
  });
}

/** The app definition's roles with their descriptions and levels (roles.ts; the instance's defaults). */
export function appDescribedRoles(app: Pick<AppData, "authentication">, inst: Instance): DescribedRole[] {
  return describedRoles(app.authentication.roles, inst.authentication?.defaultAppRoles ?? ["Reader", "Editor", "Admin"], inst.authentication?.defaultAppRoleDescriptions, inst.authentication?.defaultAppRoleLevels);
}

/** The Roles row of an app definition: its roles or the instance's default roles, with their descriptions. */
export function appRolesText(app: Pick<AppData, "authentication">, inst: Instance): string {
  if (app.authentication.mode !== "required") return "none: the app is public, without sign-in";
  return rolesText(appDescribedRoles(app, inst));
}

/** Every placeholder value (templates/README.md: manifest.json `placeholders`). */
export function placeholderValues(app: AppData, inst: Instance, template: RepositoryTemplate, m: Manifest, date: string, draftUrl?: string): Record<string, string> {
  const stack = m.stacks[template];
  const base = inst.portal?.apiBaseUrl;
  const values: Record<string, string> = {
    ...websiteAddresses(app, draftUrl),
    APP_NAME: app.title,
    APP_SLUG: app.slug,
    APP_DESCRIPTION: app.description?.trim() || "No description yet.",
    APP_DATA: appDataText(app),
    APP_ROLES: appRolesText(app, inst),
    APP_ROLES_JSON: rolesJson(app.authentication.mode === "required", appDescribedRoles(app, inst)),
    CREATED_DATE: date,
    STACK: template,
    ...stackPlaceholders((appKind(app) === "website" && stack?.websiteValues ? stack.websiteValues : stack?.values) ?? {}),
    PORTAL_URL: base ?? NOT_CONFIGURED,
    APP_PORTAL_URL: base ? `${base}/apps/${app.slug}` : NOT_CONFIGURED,
    PLATFORM_DOCS_URL: DOCS_FALLBACK,
    // The environments an app can deploy to: the platform environment (ADR-0084 section 1) hosts no app.
    ENVIRONMENT_NAMES: instanceEnvironmentsOrdered(inst)
      .filter(hostsApps)
      .map((e) => e.name)
      .join(", "),
    DELIVERY_TRIGGER: deliveryTrigger(inst.scm.provider === "github"),
    ...deliveryBranches(),
    TEMPLATE_VERSION: inst.coreVersion,
    PLATFORM_CLI_VERSION: toolVersion(),
    // The agent installs the CLI itself from the instance's releases (ADR-0067): exactly this version.
    PLATFORM_CLI_INSTALL: cliInstallCommand(inst.coreReleases?.repository, toolVersion()),
    // The dev container's install script (ADR-0083 section 7) takes the version of .platform/cli-version from there.
    PLATFORM_CLI_RELEASES: cliReleasesValue(inst.coreReleases?.repository),
    MANIFEST_SCHEMA_VERSION: manifestSchemaVersion(),
  };
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(m.placeholders)) {
    const v = values[name];
    if (v === undefined || v === "") problems.push(`placeholder ${name} has no value.`);
    else if ((isLinesPlaceholder(name) ? /\r|\{\{/ : /[\r\n]|\{\{/).test(v)) problems.push(`the value of ${name} contains a line break or "{{".`);
    else if (spec.from === "app" && UNSAFE_TEXT.test(v)) problems.push(`the value of ${name} contains a backtick, |, < or >.`);
  }
  if (problems.length) throw new CheckFailed(problems);
  return values;
}

/**
 * DELIVERY_TRIGGER, AGENTS.md's Delivery row (a website's Publishing row): what starts a delivery, by the instance's
 * source control. On GitHub a push runs the platform's caller file (ADR-0081 section 5), and the row says the file is
 * the platform's; on Azure DevOps the pipeline is outside the repository, and the row names no file. The row is how
 * `platform check` (PC058) knows a repository is a GitHub instance's, so it reports a missing caller, and how
 * `platform agent-files update` keeps the form (agent-files.ts): from the repository's own files, never from the
 * environment or a git remote.
 */
export const DELIVERY_TRIGGER_GITHUB = `a push starts it through \`${githubCallerFile()}\`, the platform's file: never edit, rename, move or delete it`;
/** DELIVERY_TRIGGER on Azure DevOps. */
export const DELIVERY_TRIGGER_AZURE_DEVOPS = "a push starts it in the platform's pipeline, outside this repository";
/** DELIVERY_TRIGGER of a GitHub instance's repository, or an Azure DevOps instance's. */
export const deliveryTrigger = (github: boolean): string => (github ? DELIVERY_TRIGGER_GITHUB : DELIVERY_TRIGGER_AZURE_DEVOPS);

/** The placeholders that say which pushes deliver (deliveryBranches). */
export type DeliveryBranchesPlaceholder = "DELIVERY_BRANCHES" | "DELIVERY_BRANCHES_SETTING" | "DELIVERY_BRANCHES_COMMENT";
/**
 * Which pushes deliver: the one place the seeded docs say it. DELIVERY_BRANCHES is AGENTS.md's Workflow step and the
 * skill deploy-and-rollback's flow, DELIVERY_BRANCHES_SETTING the skill's Branches, DELIVERY_BRANCHES_COMMENT
 * platform.yaml's comment on `deploy.branches`. The same on both providers (ADR-0091 section 2): every push of a branch
 * that `deploy.branches` matches delivers to the build environments, and only the default branch promotes
 * (release-manifest.sh decide; on GitHub the caller runs on every branch, src/github/caller.ts, and `deliveryRef` in
 * pipeline/delivery-run.ts takes any branch).
 */
export function deliveryBranches(): Record<DeliveryBranchesPlaceholder, string> {
  return {
    DELIVERY_BRANCHES: "Every push to a branch matching `deploy.branches` in `platform.yaml` (default: all) delivers, so nonprod is shared by all branches.",
    DELIVERY_BRANCHES_SETTING: 'To stop some branches from deploying, set `deploy.branches` in `platform.yaml`, e.g. `["main", "feature/*", "fix/*"]`.',
    DELIVERY_BRANCHES_COMMENT: "branches that deploy to nonprod on push (last push wins)",
  };
}

/** Where a website's draft address is when the render doesn't know it (`platform repo render`, an older AGENTS.md). */
export const WEBSITE_DRAFT_UNKNOWN = "on the website's page in the portal, once a draft was published";
/** WEBSITE_URL of an app. */
export const NOT_A_WEBSITE = "none: not a website";
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * DEFAULT_BRANCH, WEBSITE_URL and WEBSITE_DRAFT_URL (ADR-0080, amended 2026-11-30): a website's live address is the company
 * address of its one environment (app.yaml frontDoor.hostName); its draft address is the draft account's web endpoint, which
 * provisioning knows from the landing zone (draftWebEndpointHost) when it seeds the repository.
 */
export function websiteAddresses(app: AppData, draftUrl?: string): { DEFAULT_BRANCH: string; WEBSITE_URL: string; WEBSITE_DRAFT_URL: string } {
  const defaultBranch = app.repository.defaultBranch ?? "main";
  if (appKind(app) !== "website") return { DEFAULT_BRANCH: defaultBranch, WEBSITE_URL: NOT_A_WEBSITE, WEBSITE_DRAFT_URL: NOT_A_WEBSITE };
  const host = Object.values(app.environments ?? {})
    .map((e) => e?.frontDoor?.hostName)
    .find((h): h is string => typeof h === "string" && HOST_RE.test(h));
  const draft = draftUrl && /^https:\/\/[a-z0-9.-]{1,253}\/$/.test(draftUrl) ? draftUrl : WEBSITE_DRAFT_UNKNOWN;
  return { DEFAULT_BRANCH: defaultBranch, WEBSITE_URL: host ? `https://${host}/` : "on the website's page in the portal", WEBSITE_DRAFT_URL: draft };
}

function render(text: string, values: Record<string, string>, m: Manifest, label: string): string {
  return text.replace(PLACEHOLDER_RE, (_all, name: string) => {
    if (!Object.hasOwn(m.placeholders, name)) throw new CheckFailed([`${label} uses {{${name}}}, which manifest.json does not list.`]);
    return values[name] as string;
  });
}

/** A template file as written to the repository: .tmpl rendered (UTF-8 without BOM, LF), anything else byte for byte. */
function produce(abs: string, rel: string, values: Record<string, string>, m: Manifest): Buffer {
  const raw = readFileSync(abs);
  if (!rel.endsWith(".tmpl")) return raw;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw).replace(/^﻿/, "").replace(/\r\n/g, "\n");
  return Buffer.from(render(text, values, m, `templates/${rel}`), "utf8");
}

function mergeLines(current: Buffer, source: Buffer): Buffer {
  const text = current.toString("utf8");
  const have = new Set(text.split("\n").map((l) => l.replace(/\r$/, "")));
  const missing: string[] = [];
  for (const line of source.toString("utf8").split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#") || have.has(line) || missing.includes(line)) continue;
    missing.push(line);
  }
  if (!missing.length) return current;
  const sep = text.length === 0 ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return Buffer.from(`${text}${sep}${MERGE_HEADER}\n${missing.join("\n")}\n`, "utf8");
}

/**
 * A JSON file the team may extend (`.claude/settings.json`): the existing document, with every string the template's
 * arrays hold added to the same array (at the end, once) and every key the template has and the file lacks added.
 * Nothing of the team's is removed or changed. A file that isn't a JSON object is left as it is.
 */
function mergeJson(current: Buffer, source: Buffer): Buffer {
  let have: unknown;
  try {
    have = JSON.parse(current.toString("utf8"));
  } catch {
    return current;
  }
  const want = JSON.parse(source.toString("utf8")) as unknown;
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(have) || !isObj(want)) return current;
  let changed = false;
  const merge = (into: Record<string, unknown>, from: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(from)) {
      const cur = into[k];
      if (cur === undefined) {
        into[k] = v;
        changed = true;
      } else if (Array.isArray(cur) && Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string" && !cur.includes(item)) {
            cur.push(item);
            changed = true;
          }
        }
      } else if (isObj(cur) && isObj(v)) merge(cur, v);
    }
  };
  merge(have, want);
  return changed ? Buffer.from(JSON.stringify(have, null, 2) + "\n", "utf8") : current;
}

/**
 * Managed file with a preserved block: the new text, with the text between `<!-- <id>:start…`
 * (rest of that line included in the marker) and `<!-- <id>:end -->` taken from the existing file.
 * An existing file without the block (a bring-your-own AGENTS.md) moves into the block whole, so
 * nothing the owner wrote is lost.
 */
function preserve(next: Buffer, current: Buffer, id: string, label: string): Buffer {
  const start = `<!-- ${id}:start`;
  const end = `<!-- ${id}:end -->`;
  const region = (t: string): [number, number] | undefined => {
    const s = t.indexOf(start);
    if (s < 0) return undefined;
    const lineEnd = t.indexOf("\n", s);
    const e = lineEnd < 0 ? -1 : t.indexOf(end, lineEnd + 1);
    return e < 0 ? undefined : [lineEnd + 1, e];
  };
  const n = next.toString("utf8");
  const nr = region(n);
  if (!nr) throw new CheckFailed([`${label} has no ${start} ... ${end} block (preserveBlock).`]);
  const c = current.toString("utf8");
  const cr = region(c);
  let kept = cr ? c.slice(cr[0], cr[1]) : c;
  if (kept && !kept.endsWith("\n")) kept += "\n";
  return Buffer.from(n.slice(0, nr[0]) + kept + n.slice(nr[1]), "utf8");
}

/** The theme a render writes (ADR-0044); undefined for `none`. */
interface SeedTheme {
  theme: AppTheme;
  /** custom: the tokens are placeholders for the team's own brand. */
  placeholder: boolean;
  /** A website's theme (ADR-0080): public/theme/theme.css with the website's note. */
  kind: AppKind;
}

/**
 * The app's theme for the seed: `opts.theme`, else app.yaml ui.theme, else none. An id the
 * instance doesn't offer is a usage error for the override and a CheckFailed for the definition
 * (`platform validate app --instance` refuses it too). A website's presets are the website presets
 * (branding.websiteThemes, else the built-in ones; an app theme of a website requested before them still renders).
 */
function seedTheme(app: AppData, inst: Instance, override: string | undefined): { choice: string; seed?: SeedTheme } {
  const kind = appKind(app);
  const choice = override ?? app.ui?.theme ?? THEME_NONE;
  if (choice === THEME_NONE) return { choice };
  if (choice === THEME_CUSTOM) return { choice, seed: { theme: customThemePlaceholder(kind), placeholder: true, kind } };
  const theme = themeByIdFor(kind, inst, choice);
  if (theme) return { choice, seed: { theme, placeholder: false, kind } };
  const msg = `theme "${choice.slice(0, 40)}" is not offered in this instance (${themeChoicesFor(kind, inst).join(", ")}).`;
  if (override !== undefined) throw new UsageError(msg);
  throw new CheckFailed([`app ${app.slug}: ui.theme: ${msg}`]);
}

function generated(kind: NonNullable<ManifestEntry["generate"]>, seed: SeedTheme): Buffer {
  return Buffer.from(kind === "themeCss" ? themeSeedCss(seed.theme, seed.placeholder, seed.kind) : themeJson(seed.theme, seed.placeholder), "utf8");
}

/** The core: the files of the starter for a valid app definition and instance. */
export function renderRepoFiles(app: AppData, inst: Instance, opts: RepoRenderOptions = {}): RepoRender {
  const dir = templatesDirOf(opts);
  const m = loadManifest(dir);
  const template = opts.template ?? repositoryTemplate(app);
  if (template === undefined) {
    throw new CheckFailed([
      `app ${app.slug} has no repository.template, so the platform doesn't manage its repository and there is nothing to render (set ${REPOSITORY_TEMPLATES.join(", ")}, or pass a template explicitly).`,
    ]);
  }
  if (!REPOSITORY_TEMPLATES.includes(template)) throw new UsageError(`unknown template "${String(template).slice(0, 40)}" (${REPOSITORY_TEMPLATES.join(", ")}).`);
  // ADR-0080: an app renders an app's stack, a website the website stack (static); byo serves both.
  const kind = appKind(app);
  const forKind = stackKind(m, template);
  if (forKind !== undefined && forKind !== kind) {
    const msg = `the ${template} starter is for a ${forKind}, and ${app.slug} is ${kind === "website" ? "a website" : "an app"} (app.yaml kind).`;
    if (opts.template !== undefined) throw new UsageError(msg);
    throw new CheckFailed([msg]);
  }
  if (forKind === undefined && template !== "byo" && kind === "website") {
    const msg = `the ${template} starter is for an app, and ${app.slug} is a website (app.yaml kind): use static or byo.`;
    if (opts.template !== undefined) throw new UsageError(msg);
    throw new CheckFailed([msg]);
  }
  const date = checkDate(opts.date ?? new Date().toISOString().slice(0, 10));
  const values = placeholderValues(app, inst, template, m, date, opts.draftUrl);
  const { choice, seed } = seedTheme(app, inst, opts.theme);

  const existing = new Map<string, Buffer>();
  for (const [p, b] of opts.existing ?? []) {
    if (!REPO_PATH_RE.test(p)) throw new CheckFailed([`existing file path "${p.slice(0, 80)}" is not a relative POSIX path.`]);
    existing.set(p, b);
  }
  const tree = new Map(existing);
  const has = (p: string): boolean => tree.has(p);

  // 1. The stack (mode create).
  const stack = m.stacks[template]?.source;
  if (template !== "byo" && stack) {
    for (const rel of listTemplateDir(join(dir, stack), `templates/${stack}`)) {
      const target = stripTmpl(rel);
      if (!has(target)) tree.set(target, produce(join(dir, stack, rel), `${stack}/${rel}`, values, m));
    }
  }

  // 2. The manifest entries of the app's kind, in order; mirrors after all others. Theme entries only with a theme.
  const all = entriesFor(m, template, kind);
  const themed = all.some((e) => e.when === "theme");
  const entries = all.filter((e) => e.when !== "theme" || seed);
  const deleted = applyEntries(tree, entries, dir, m, values, seed);
  return { slug: app.slug, template, kind, theme: themed && seed ? choice : THEME_NONE, files: changes(tree, existing, deleted) };
}

/** Writes the manifest entries into `tree` (mirrors after all others); returns the mirror paths it deleted. */
function applyEntries(tree: Map<string, Buffer>, entries: ManifestEntry[], dir: string, m: Manifest, values: Record<string, string>, seed: SeedTheme | undefined): Set<string> {
  const has = (p: string): boolean => tree.has(p);
  for (const e of entries) {
    if (e.type === "mirror") continue;
    const source = e.source as string;
    if (e.type === "dir") {
      for (const rel of listTemplateDir(join(dir, source), `templates/${source}`)) {
        const target = `${e.target}/${stripTmpl(rel)}`;
        if (e.mode === "managed" || !has(target)) tree.set(target, produce(join(dir, source, rel), `${source}/${rel}`, values, m));
      }
      continue;
    }
    const next = e.generate ? generated(e.generate, seed as SeedTheme) : produce(join(dir, source), source, values, m);
    const current = tree.get(e.target);
    if (e.mode === "create") {
      if (!current) tree.set(e.target, next);
    } else if (e.mode === "mergeLines") {
      tree.set(e.target, current ? mergeLines(current, next) : next);
    } else if (e.mode === "mergeJson") {
      tree.set(e.target, current ? mergeJson(current, next) : next);
    } else {
      tree.set(e.target, current && e.preserveBlock ? preserve(next, current, e.preserveBlock, `templates/${source}`) : next);
    }
  }
  const deleted = new Set<string>();
  for (const e of entries) {
    if (e.type !== "mirror") continue;
    const from = `${e.from as string}/`;
    const to = `${e.target}/`;
    const sources = [...tree.keys()].filter((p) => p.startsWith(from));
    for (const p of [...tree.keys()]) {
      if (p.startsWith(to) && !tree.has(from + p.slice(to.length))) {
        tree.delete(p);
        deleted.add(p);
      }
    }
    for (const p of sources) tree.set(to + p.slice(from.length), tree.get(p) as Buffer);
  }
  return deleted;
}

/**
 * True when a repository's file is the rendered one. Text that differs only in its line endings (CRLF or LF) is the
 * same file: an editor on Windows may save CRLF, and the repository's `.gitattributes` commits LF again, so neither
 * `platform check` (PC057) nor an update should call it a change. Content with a NUL byte is binary: its bytes decide.
 */
export function sameFileContent(before: Buffer, content: Buffer): boolean {
  if (before.equals(content)) return true;
  if (before.includes(0) || content.includes(0)) return false;
  const lf = (b: Buffer): string => b.toString("latin1").replace(/\r\n/g, "\n");
  return lf(before) === lf(content);
}

/** The files of `tree` that differ from `existing` (sameFileContent), sorted by path. */
function changes(tree: Map<string, Buffer>, existing: Map<string, Buffer>, deleted: Set<string>): RenderedFile[] {
  const files: RenderedFile[] = [];
  for (const [path, content] of tree) {
    const before = existing.get(path);
    if (before === undefined) files.push({ path, change: "add", content });
    else if (!sameFileContent(before, content)) files.push({ path, change: "edit", content });
  }
  for (const path of deleted) if (existing.has(path) && !tree.has(path)) files.push({ path, change: "delete", content: Buffer.alloc(0) });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/**
 * The agent files of an app repository rendered again (ADR-0076): only the manifest's `syncAgentFiles` entries and their
 * mirror, with the given placeholder values, against the repository's current files (`existing`, those paths only).
 * Managed files are written again (AGENTS.md keeps its app-notes block), an `ifPresent` one only where `existing` has the
 * path it names, `create` files only when missing, `mergeLines` and `mergeJson` add what's missing. Returns the files that change.
 * Every placeholder those files use must have a value.
 */
export function renderAgentFiles(templatesDir: string, template: RepositoryTemplate, values: Record<string, string>, existing: Map<string, Buffer>, kind: AppKind = "app"): RenderedFile[] {
  const m = loadManifest(templatesDir);
  const sync = new Set(m.syncAgentFiles);
  const entries = entriesFor(m, template, kind).filter((e) => sync.has(e.target) && e.when === undefined && (e.ifPresent === undefined || existing.has(e.ifPresent)));
  const missing = new Set<string>();
  for (const e of entries) {
    if (e.type === "mirror" || !e.source) continue;
    const paths = e.type === "dir" ? listTemplateDir(join(templatesDir, e.source), `templates/${e.source}`).map((r) => join(e.source as string, r)) : [e.source];
    for (const rel of paths.filter((r) => r.endsWith(".tmpl"))) {
      for (const [, name] of readFileSync(join(templatesDir, rel), "utf8").matchAll(PLACEHOLDER_RE)) if (!values[name as string]) missing.add(name as string);
    }
  }
  if (missing.size) throw new CheckFailed([`no value for ${[...missing].sort().join(", ")}.`]);
  const tree = new Map(existing);
  const retired = removeRetiredSkills(tree, m, kind);
  const deleted = applyEntries(tree, entries, templatesDir, m, values, undefined);
  for (const p of retired) deleted.add(p);
  return changes(tree, existing, deleted);
}

/**
 * Removes from `tree` the platform's retired skills of this kind (manifest `retiredSkills`) under `.agents/skills`: only a
 * folder whose SKILL.md names that skill in its frontmatter, so a team's own skill is never touched. The mirror then drops
 * its copy. Returns the removed paths.
 */
function removeRetiredSkills(tree: Map<string, Buffer>, m: Manifest, kind: AppKind): string[] {
  const removed: string[] = [];
  for (const r of m.retiredSkills ?? []) {
    if (r.kind !== undefined && r.kind !== kind) continue;
    const dir = `.agents/skills/${r.name}/`;
    const skill = tree.get(`${dir}SKILL.md`)?.toString("utf8") ?? "";
    if (!new RegExp(`^---\\r?\\n(?:.*\\r?\\n)*?name:\\s*${r.name}\\s*\\r?\\n`).test(skill)) continue;
    for (const p of [...tree.keys()]) {
      if (p.startsWith(dir)) {
        tree.delete(p);
        removed.push(p);
      }
    }
  }
  return removed;
}

/**
 * The manifest's stack values (STACK_LABEL, the commands, ...) of a template as placeholder values, for an app or a
 * website (byo differs). A command comes in its two forms, X_COMMAND and X_COMMAND_LINES (commands.ts).
 */
export function stackValues(templatesDir: string, template: RepositoryTemplate, kind: AppKind = "app"): Record<string, string> {
  const st = loadManifest(templatesDir).stacks[template];
  return stackPlaceholders((kind === "website" && st?.websiteValues) || st?.values || {});
}

/** The kind a template's stack is for (ADR-0080), undefined for byo (both). */
export function templateKind(templatesDir: string, template: RepositoryTemplate): AppKind | undefined {
  return stackKind(loadManifest(templatesDir), template);
}

/**
 * What `platform agent-files update` reads from the repository: the targets it renders (`syncAgentFiles`) and the paths
 * an `ifPresent` entry depends on (`.devcontainer/devcontainer.json`).
 */
export function agentFileTargets(templatesDir: string): string[] {
  const m = loadManifest(templatesDir);
  return [...new Set([...m.syncAgentFiles, ...m.files.flatMap((e) => (e.ifPresent === undefined ? [] : [e.ifPresent]))])];
}

/**
 * renderRepoFiles for definitions given as text. The app must pass `platform validate app
 * --instance` (same code); otherwise CheckFailed with one line per problem.
 */
export function renderAppRepo(instanceYamlText: string, appYamlText: string, opts: RepoRenderOptions = {}): RepoRender {
  const iv = instanceProblems(instanceYamlText);
  if (!iv.data) parseInstanceText(instanceYamlText); // throws CheckFailed with the instance problems
  const slug = (parseYaml(appYamlText).data as { slug?: unknown } | undefined)?.slug;
  const appPath = opts.appPath ?? `apps/${typeof slug === "string" && /^[a-z0-9-]{1,64}$/.test(slug) ? slug : "_"}/app.yaml`;
  const r = validateAppText(appYamlText, { file: appPath, instance: { file: "instance.yaml", data: iv.data as NonNullable<typeof iv.data> } });
  if (!r.ok) throw new CheckFailed(appResultLines(r).map((l) => `${appPath}: ${l}`));
  return renderRepoFiles(parseYaml(appYamlText).data as AppData, parseInstanceText(instanceYamlText), opts);
}
