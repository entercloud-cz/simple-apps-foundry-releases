import { writeFileSync } from "node:fs";
import { isMap, isPair, isScalar, parseDocument } from "yaml";
import type { Scalar } from "yaml";
import { azureNamesOf } from "../hosts-apps.js";
import { CheckFailed, KiB, MiB, UsageError, isObject, own, readJson, readText } from "../pipeline/common.js";
import { provisioningHostEnvironment } from "../provisioning/generate.js";
import { instanceEnv, parseInstanceText } from "../provisioning/model.js";
import { parseCheckedInstanceText } from "./checked.js";
import type { Instance } from "../provisioning/model.js";
import { demoEntraDeployment, portalDeployment, portalEntraDeployment } from "../naming.js";
import { demoEnabled, demoEnvironment } from "../environment/demo.js";
import { portalHost } from "../environment/portal-host.js";
import { bootstrapDeployment } from "./facts.js";
import { loadState } from "./inputs.js";
import type { InstanceState, StateFiles } from "./inputs.js";

/**
 * `platform instance sync` (ADR-0066 decision 5): the values instance.yaml takes from the instance's
 * state, for the pull request that records them:
 *
 *   identities.entraProvisioningPrincipalId  the host's bootstrap output entraProvisioningIdentity.principalId
 *   portal.identityPrincipalId               the host's bootstrap output portalIdentity.principalId
 *   portal.clientId                          the registration's output clientId (entra-portal for a host in the role convention,
 *                                            entra-portal-{host} for a legacy one, ADR-0084 section 9)
 *   portal.cliClientId                       the registration's output cliClientId: the platform CLI (ADR-0075)
 *   portal.apiBaseUrl                        https:// + the portal's own host name through Front Door
 *                                            (ADR-0071), known from instance.yaml before any portal
 *                                            deployment; without one the portal deployment's output portalUrl
 *                                            (portal-{prefix}-{host}; https:// + portalFqdn from deployments
 *                                            before portalUrl). Only while it is not set or is still the
 *                                            Container App's address: another value set by hand is kept
 *   demo.clientId                            the hosted demo registration's output clientId
 *                                            (entra-portal-{demo environment}--demo, ADR-0079); only with that registration's
 *                                            outputs or the demo turned on
 *
 * With --github-apps <file> instead (a GitHub instance, ADR-0081 section 6; `instance.sh github-apps`): the --output of
 * `platform github apps create`, both Apps' IDs, and nothing else:
 *
 *   scm.github.apps.automation.appId, .clientId, .slug    the automation App's ID, client ID and slug
 *   scm.github.apps.portal.appId, .clientId, .slug        the portal App's (its slug names its bot account, the one
 *                                                         whose dispatches delivery accepts, ADR-0081 section 5)
 *
 * Present values are replaced in the source text; a missing `apps:` block is added at the end of scm.github, at the
 * indentation of its keys (an `apps:` block without a slug, written before slugs were kept, is rewritten with the
 * document API). Client IDs and slugs compare case-sensitively (they are GitHub's, not GUIDs).
 *
 * Without --write it only says what would change. With --write it edits the file in place and keeps
 * everything else byte for byte (comments, alignment, quoting): an existing value is replaced in the
 * source text, a missing key is added as the first entry of its section (a missing section at the end).
 * The result must still pass the schema, else nothing is written. GUIDs compare case-insensitively.
 */

type Path = [string, string];

export interface SyncChange {
  path: string;
  from: string | null;
  to: string | null;
  /** Why `to` is null: the state doesn't have the value yet. */
  missing?: string;
  /** A fill-only value instance.yaml already has: what sync would have written (`to` is `from`). */
  kept?: string;
  /** Compared case-sensitively (a GitHub App's client ID); the others are GUIDs or URLs. */
  exact?: true;
}

export type GithubAppRole = "automation" | "portal";
export type GithubApps = Record<GithubAppRole, { appId: number; clientId: string; slug: string }>;
const GITHUB_APP_ROLES: readonly GithubAppRole[] = ["automation", "portal"];
const APP_KEYS = ["appId", "clientId", "slug"] as const;
/** instance.schema.json scm.github.apps.*.clientId */
const CLIENT_ID_RE = /^Iv[0-9A-Za-z._-]{6,40}$/;
/** instance.schema.json scm.github.apps.*.slug */
const APP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The value instance.yaml has at a two-level path, as text, or null. */
function current(text: string, path: Path): string | null {
  const v = parseDocument(text).getIn(path);
  return v === undefined || v === null ? null : String(v);
}

/** Sets a two-level scalar, editing only the source text it touches. */
export function setScalar(text: string, path: Path, value: string): string {
  const doc = parseDocument(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const node = doc.getIn(path, true);
  let out: string | undefined;
  if (isScalar(node) && node.range && node.range[1] > node.range[0]) {
    const [start, end] = node.range;
    const q = node.type === "QUOTE_DOUBLE" ? '"' : node.type === "QUOTE_SINGLE" ? "'" : "";
    out = text.slice(0, start) + q + value + q + text.slice(end);
  } else if (node === undefined && isMap(doc.contents)) {
    const pair = doc.contents.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === path[0]);
    const parent = pair?.value;
    if (!pair) {
      const base = text.length === 0 || text.endsWith("\n") ? text : text + eol;
      out = `${base}${path[0]}:${eol}  ${path[1]}: ${value}${eol}`;
    } else if (isMap(parent) && !parent.flow && parent.items.length > 0 && isScalar(pair.key) && pair.key.range) {
      const first = parent.items[0]!.key;
      const lineEnd = text.indexOf("\n", pair.key.range[1]);
      if (isScalar(first) && first.range && lineEnd >= 0) {
        const indent = first.range[0] - (text.lastIndexOf("\n", first.range[0] - 1) + 1);
        out = `${text.slice(0, lineEnd + 1)}${" ".repeat(indent)}${path[1]}: ${value}${eol}${text.slice(lineEnd + 1)}`;
      }
    }
  }
  if (out === undefined) {
    // A shape the edit above doesn't handle (a flow or empty section, an empty value): the document API,
    // which keeps the comments but may realign them.
    doc.setIn(path, value);
    out = doc.toString({ lineWidth: 0 });
  }
  if (current(out, path) !== value) throw new Error(`instance sync: setting ${path.join(".")} did not take.`);
  return out;
}

export function syncChanges(inst: Instance, text: string, state: InstanceState): SyncChange[] {
  const host = provisioningHostEnvironment(inst);
  // The deployments' names (ADR-0084 section 5): the host's own follow its naming input, the portal's its token, the
  // registrations the host's convention.
  const hostNaming = azureNamesOf(instanceEnv(inst, host));
  const registrationDeployment = portalEntraDeployment(hostNaming);
  const portalDeploymentName = portalDeployment(inst.naming.prefix, hostNaming.token);
  const demoRegistrationDeployment = demoEntraDeployment(demoEnvironment(inst), hostNaming);
  const outputs = Object.hasOwn(state.outputs, host) ? state.outputs[host] : undefined;
  if (!outputs) throw new CheckFailed([`sync needs the bootstrap outputs of the portal host environment ${host} (--outputs ${host}=<file>, deployment ${bootstrapDeployment(inst.naming.prefix, hostNaming)}).`]);
  const registration = state.registration ? own(state.registration, "clientId") : undefined;
  if (state.registration && (typeof registration !== "string" || !GUID_RE.test(registration))) {
    throw new CheckFailed([`--registration has no clientId (a GUID): it must be the outputs of ${registrationDeployment}.`]);
  }
  const cliRegistration = state.registration ? own(state.registration, "cliClientId") : undefined;
  if (cliRegistration !== undefined && (typeof cliRegistration !== "string" || !GUID_RE.test(cliRegistration))) {
    throw new CheckFailed([`--registration has a cliClientId that is not a GUID: it must be the outputs of ${registrationDeployment}.`]);
  }
  const fqdn = state.portal ? own(state.portal, "portalFqdn") : undefined;
  if (state.portal && (typeof fqdn !== "string" || !fqdn.trim())) {
    throw new CheckFailed([`--portal-outputs has no portalFqdn: it must be the outputs of ${portalDeploymentName}.`]);
  }
  const demoClientId = state.demoRegistration ? own(state.demoRegistration, "clientId") : undefined;
  if (state.demoRegistration && (typeof demoClientId !== "string" || !GUID_RE.test(demoClientId))) {
    throw new CheckFailed([`--demo-registration has no clientId (a GUID): it must be the outputs of ${demoRegistrationDeployment}.`]);
  }
  const containerAppUrl = typeof fqdn === "string" ? `https://${fqdn.trim().toLowerCase()}` : undefined;
  const portalUrl = state.portal ? own(state.portal, "portalUrl") : undefined;
  const ownHostName = portalHost(inst).host.hostName;
  const publicUrl = ownHostName ? `https://${ownHostName}` : typeof portalUrl === "string" && portalUrl.trim() ? portalUrl.trim().toLowerCase() : containerAppUrl;
  const wanted: { path: Path; value: string | undefined; missing: string; fillOnly?: boolean; replaces?: string }[] = [
    {
      path: ["identities", "entraProvisioningPrincipalId"],
      value: outputs.entraProvisioningIdentity?.principalId,
      missing: `the bootstrap outputs of ${host} have no entraProvisioningIdentity (run its bootstrap with this core version)`,
    },
    {
      path: ["portal", "identityPrincipalId"],
      value: outputs.portalIdentity?.principalId,
      missing: `the bootstrap outputs of ${host} have no portalIdentity (run its bootstrap with this core version)`,
    },
    {
      path: ["portal", "clientId"],
      value: typeof registration === "string" ? registration : undefined,
      missing: `no portal registration yet (deployment ${registrationDeployment}, --registration)`,
    },
    {
      path: ["portal", "cliClientId"],
      value: typeof cliRegistration === "string" ? cliRegistration : undefined,
      missing: state.registration
        ? `the portal registration has no platform CLI yet (re-run ${registrationDeployment} with this core version)`
        : `no portal registration yet (deployment ${registrationDeployment}, --registration)`,
    },
    {
      path: ["portal", "apiBaseUrl"],
      value: publicUrl,
      missing: `no portal deployment yet (deployment ${portalDeploymentName}, --portal-outputs)`,
      fillOnly: true,
      // The Container App's own address is what sync wrote before the portal had a host name of its own.
      ...(containerAppUrl ? { replaces: containerAppUrl } : {}),
    },
    // The hosted demo (ADR-0079): only for an instance that has one, or its registration.
    ...(state.demoRegistration || demoEnabled(inst)
      ? [
          {
            path: ["demo", "clientId"] as Path,
            value: typeof demoClientId === "string" ? demoClientId : undefined,
            missing: `no hosted demo registration yet (deployment ${demoRegistrationDeployment}, --demo-registration)`,
          },
        ]
      : []),
  ];
  return wanted.map((w) => {
    const from = current(text, w.path);
    const to = w.value === undefined ? null : w.value.toLowerCase();
    if (w.fillOnly && from !== null && to !== null && from.toLowerCase() !== w.replaces) return { path: w.path.join("."), from, to: from, kept: to };
    return { path: w.path.join("."), from, to, ...(to === null ? { missing: w.missing } : {}) };
  });
}

const changed = (c: SyncChange): boolean => c.to !== null && (c.exact ? (c.from ?? "") !== c.to : (c.from ?? "").toLowerCase() !== c.to);

export function formatSync(file: string, changes: SyncChange[], written: boolean): string {
  const lines = [`platform instance sync: ${file}`];
  const width = Math.max(...changes.map((c) => c.path.length));
  for (const c of changes) {
    const label = `  ${c.path.padEnd(width)}  `;
    if (c.to === null) lines.push(`${label}not available: ${c.missing ?? "no value"}${c.from ? ` (keeps ${c.from})` : ""}`);
    else if (c.kept !== undefined && c.kept !== (c.from ?? "").toLowerCase()) lines.push(`${label}kept ${c.from} (set by hand; the portal's own host name is ${c.kept})`);
    else if (!changed(c)) lines.push(`${label}unchanged (${c.from ?? ""})`);
    else lines.push(`${label}${c.from ?? "(not set)"} -> ${c.to}`);
  }
  const n = changes.filter(changed).length;
  if (n === 0) lines.push("OK  instance.yaml already has these values.");
  else if (written) lines.push(`${n} value${n === 1 ? "" : "s"} written to ${file}: commit it in a pull request to platform-config.`);
  else lines.push(`${n} value${n === 1 ? "" : "s"} would change: write ${n === 1 ? "it" : "them"} with --write (instance.sh sync --apply), then commit instance.yaml in a pull request.`);
  return lines.join("\n") + "\n";
}

/**
 * The --output of `platform github apps create` ({apps: [{role, id, clientId, slug, installation}]}): both roles, each
 * once, with an ID (a positive safe integer), a client ID and a slug of the schema's form.
 */
export function parseGithubApps(v: unknown, label: string): GithubApps {
  const list = isObject(v) ? own(v, "apps") : undefined;
  if (!Array.isArray(list)) throw new CheckFailed([`${label} has no apps: it must be the --output of platform github apps create.`]);
  const problems: string[] = [];
  const out: Partial<GithubApps> = {};
  const seen = new Set<string>();
  for (const a of list) {
    const role = isObject(a) ? own(a, "role") : undefined;
    if (role !== "automation" && role !== "portal") {
      problems.push(`${label}: an App with the role ${JSON.stringify(role) ?? "undefined"}, not automation or portal.`);
      continue;
    }
    if (seen.has(role)) {
      problems.push(`${label}: the ${role} App is listed twice.`);
      continue;
    }
    seen.add(role);
    const id = own(a as Record<string, unknown>, "id");
    const clientId = own(a as Record<string, unknown>, "clientId");
    const slug = own(a as Record<string, unknown>, "slug");
    const idOk = typeof id === "number" && Number.isSafeInteger(id) && id >= 1;
    const clientOk = typeof clientId === "string" && CLIENT_ID_RE.test(clientId);
    const slugOk = typeof slug === "string" && APP_SLUG_RE.test(slug);
    if (!idOk) problems.push(`${label}: the ${role} App's id must be a positive integer.`);
    if (!clientOk) problems.push(`${label}: the ${role} App's clientId must match ${CLIENT_ID_RE.source}.`);
    if (!slugOk) problems.push(`${label}: the ${role} App's slug must match ${APP_SLUG_RE.source}.`);
    if (idOk && clientOk && slugOk) out[role] = { appId: id, clientId, slug };
  }
  for (const role of GITHUB_APP_ROLES) if (!seen.has(role)) problems.push(`${label} has no ${role} App.`);
  if (problems.length) throw new CheckFailed(problems);
  return out as GithubApps;
}

/** The rows of --github-apps: scm.github.apps.{role}.{appId,clientId,slug}, compared exactly. */
export function githubAppsChanges(text: string, apps: GithubApps): SyncChange[] {
  const doc = parseDocument(text);
  const rows: SyncChange[] = [];
  for (const role of GITHUB_APP_ROLES) {
    for (const key of APP_KEYS) {
      const v = doc.getIn(["scm", "github", "apps", role, key]);
      rows.push({ path: `scm.github.apps.${role}.${key}`, from: v === undefined || v === null ? null : String(v), to: String(apps[role][key]), exact: true });
    }
  }
  return rows;
}

/**
 * Sets scm.github.apps, editing only the source text it touches: each present scalar in place, else the whole block
 * added at the end of scm.github with the indentation of its keys. Another shape (a flow mapping, a partial block): the
 * document API, which keeps the comments but may realign them.
 */
export function setGithubApps(text: string, apps: GithubApps): string {
  const doc = parseDocument(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let out: string | undefined;
  const scalars = GITHUB_APP_ROLES.flatMap((role) => APP_KEYS.map((key) => ({ node: doc.getIn(["scm", "github", "apps", role, key], true), value: String(apps[role][key]) })));
  const github = doc.getIn(["scm", "github"], true);
  const appsNode = doc.getIn(["scm", "github", "apps"], true);
  const placed = (n: unknown): n is Scalar => isScalar(n) && n.range !== undefined && n.range !== null && n.range[1] > n.range[0];
  // A block written before slugs were kept: appId and clientId in place, a slug line added after each clientId.
  const slugless = scalars.every((s, i) => placed(s.node) || (APP_KEYS[i % APP_KEYS.length] === "slug" && s.node === undefined));
  if (slugless) {
    const edits: { at: number; end: number; text: string }[] = [];
    for (const s of scalars) {
      if (!placed(s.node)) continue;
      const q = s.node.type === "QUOTE_DOUBLE" ? '"' : s.node.type === "QUOTE_SINGLE" ? "'" : "";
      edits.push({ at: s.node.range![0], end: s.node.range![1], text: q + s.value + q });
    }
    for (const role of GITHUB_APP_ROLES) {
      if (doc.getIn(["scm", "github", "apps", role, "slug"], true) !== undefined) continue;
      const map = doc.getIn(["scm", "github", "apps", role], true);
      const pair = isMap(map) && !map.flow ? map.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === "clientId") : undefined;
      const key = pair && isScalar(pair.key) ? pair.key : undefined;
      const value = pair && placed(pair.value) ? pair.value : undefined;
      if (!key?.range || !value) {
        edits.length = 0;
        break;
      }
      const lineEnd = text.indexOf("\n", value.range![1]);
      const at = lineEnd < 0 ? text.length : text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
      const col = key.range[0] - (text.lastIndexOf("\n", key.range[0] - 1) + 1);
      edits.push({ at, end: at, text: `${eol}${" ".repeat(col)}slug: ${apps[role].slug}` });
    }
    if (edits.length) {
      out = text;
      // From the last to the first, so the earlier ranges stay valid.
      for (const e of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, e.at) + e.text + out.slice(e.end);
    }
  } else if (appsNode === undefined && isMap(github) && !github.flow && github.items.length > 0 && github.range) {
    const first = github.items[0]!.key;
    const scm = doc.getIn(["scm"], true);
    const githubKey = isMap(scm) ? scm.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === "github")?.key : undefined;
    if (isScalar(first) && first.range && isScalar(githubKey) && githubKey.range) {
      const col = (at: number): number => at - (text.lastIndexOf("\n", at - 1) + 1);
      const indent = col(first.range[0]);
      const step = Math.max(2, indent - col(githubKey.range[0]));
      const pad = (n: number): string => " ".repeat(indent + n * step);
      const lines = [`${pad(0)}apps:`];
      for (const role of GITHUB_APP_ROLES) {
        lines.push(`${pad(1)}${role}:`, `${pad(2)}appId: ${apps[role].appId}`, `${pad(2)}clientId: ${apps[role].clientId}`, `${pad(2)}slug: ${apps[role].slug}`);
      }
      const at = github.range[2];
      out = text.slice(0, at) + (at > 0 && text[at - 1] !== "\n" ? eol : "") + lines.join(eol) + eol + text.slice(at);
    }
  }
  if (out === undefined) {
    doc.setIn(["scm", "github", "apps"], { automation: { ...apps.automation }, portal: { ...apps.portal } });
    out = doc.toString({ lineWidth: 0 });
  }
  const after = parseDocument(out);
  for (const role of GITHUB_APP_ROLES) {
    for (const key of APP_KEYS) {
      if (String(after.getIn(["scm", "github", "apps", role, key])) !== String(apps[role][key])) throw new Error(`instance sync: setting scm.github.apps.${role}.${key} did not take.`);
    }
  }
  return out;
}

export function instanceSyncFiles(args: { instance: string; write: boolean; githubApps?: string } & StateFiles): string {
  if (args.federation !== undefined || args.platformOutputs !== undefined) {
    throw new UsageError("sync takes --outputs, --registration, --portal-outputs, --demo-registration and --github-apps only.");
  }
  const text = readText(args.instance, 4 * MiB, "instance.yaml");
  const inst = parseCheckedInstanceText(text);
  let changes: SyncChange[];
  let next = text;
  if (args.githubApps !== undefined) {
    if ((args.outputs?.length ?? 0) > 0 || args.registration !== undefined || args.portalOutputs !== undefined || args.demoRegistration !== undefined) {
      throw new UsageError("--github-apps takes no other state: run sync once with it, and once with --outputs and the rest.");
    }
    if (inst.scm.provider !== "github") throw new CheckFailed(["--github-apps is for an instance on GitHub (instance.yaml scm.provider github, ADR-0081)."]);
    const apps = parseGithubApps(readJson(args.githubApps, 256 * KiB, "--github-apps"), "--github-apps");
    changes = githubAppsChanges(text, apps);
    if (changes.some(changed)) next = setGithubApps(text, apps);
  } else {
    changes = syncChanges(inst, text, loadState(inst, args));
    for (const c of changes) if (changed(c)) next = setScalar(next, c.path.split(".") as Path, c.to!);
  }
  if (next !== text) {
    try {
      parseInstanceText(next);
    } catch (e) {
      if (e instanceof CheckFailed) throw new CheckFailed(["the synced instance.yaml would not be valid, nothing written:", ...e.problems]);
      throw e;
    }
    if (args.write) writeFileSync(args.instance, next, "utf8");
  }
  return formatSync(args.instance, changes, args.write && next !== text);
}
