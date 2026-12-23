import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { azureNamesOf, hostsApps, PLATFORM_ENVIRONMENT } from "../hosts-apps.js";
import type { AzureNames } from "../hosts-apps.js";
import { entraEnvironmentResourceGroup, identitiesResourceGroup, instanceIdentity, nameNaming, provisioningIdentity } from "../naming.js";
import { CheckFailed, COMMIT_RE, ENV_NAME_RE, KiB, MiB, isObject, own, parseJsonText, readText } from "../pipeline/common.js";
import { provisioningHostEnvironment } from "../provisioning/generate.js";
import type { Instance } from "../provisioning/model.js";
import { parseYaml } from "../schema.js";
import type { GithubClient } from "./client.js";
import { githubOidcIssuer } from "./federation.js";
import {
  githubEntraCredential,
  githubEntraEnvironment,
  githubPlatformConfigRepository,
  githubPlatformCredential,
  githubPlatformEnvironment,
  githubPlatformPlanCredential,
  githubPlatformPlanEnvironment,
  githubProvisioningCredential,
  githubProvisioningEnvironment,
} from "./names.js";

/**
 * A removed environment on GitHub (ADR-0092 section 6): what an environment that instance.yaml no longer names leaves
 * behind, and what the owner's commands remove, credentials first:
 *
 * - **The history.** `platform github removed-environments` reads every version of instance.yaml on platform-config's
 *   default branch through GitHub's GraphQL API, a hundred commits a call (never a local clone, which may be shallow,
 *   behind or on another branch): each environment name with every distinct subscription and naming input it held, and
 *   the commits that held each. `current`: every environment name of instance.yaml at the branch's head, read on its own
 *   and leniently (an entry the history can't use still counts); a head that doesn't parse is refused. `removed`: the
 *   names the history holds that neither the default branch's instance.yaml nor the person's own (--instance) names;
 *   `pending`: the names the default branch still has and the person's file doesn't (the pull request that removes them
 *   isn't merged: nothing of them is pruned).
 * - **The credentials.** `platform instance prune` (src/instance/prune.ts) plans from that history and what instance.sh
 *   read in Azure: on a removed environment's provisioning identity github-platform-{env}, github-platform-{env}-plan and
 *   github-provisioning-{env} (`instance.sh bootstrap <env>`), and on the host's Entra provisioning identity every
 *   github-entra-{env} of a removed environment (`instance.sh bootstrap <host>`), only once its records group holds no
 *   entra-{slug}-{env} record; one of a name the history never held stays. Each one is deleted only when its issuer is the instance's GitHub host's and
 *   its expression names this instance's platform-config by its IDs (claimsOf, credentialVerdict); never by its name
 *   alone, since a prefix is unique only within an organisation (ADR-0020).
 * - **Then the GitHub environments.** `platform github bootstrap --phase environments --prune <dir>` deletes every
 *   environment of platform-config whose name has exactly one of the patterns platform-{env}, platform-{env}-plan,
 *   provisioning-{env} and platform-entra-{env} for an environment of `removed`, once no credential read names it
 *   (removedEnvironmentRows in src/github/bootstrap.ts).
 *
 * The state a plan reads is a directory instance.sh writes (PruneState): history.json (this file's EnvironmentHistory),
 * gone.txt (the subscriptions the owner acknowledged as gone, --gone-subscription: not read, each one a removed
 * environment's of the history), credentials/<subscription>_<group>_<identity>.json|.absent|.error (`az rest` GET of
 * the identity's federatedIdentityCredentials), records/groups.txt (the environments whose records group
 * rg-{prefix}-entra-{env} exists) or groups.error, records/deployments/<env>.txt|.error (that group's deployment names).
 */

// ------------------------------------------------------------------------------------------
// The history of instance.yaml
// ------------------------------------------------------------------------------------------

/** One subscription and naming input an environment's name held in platform-config's history. */
export interface HeldEnvironment {
  subscriptionId: string;
  naming: AzureNames;
  /** It offered a network mode in one of those commits (it hosted apps). */
  hostsApps: boolean;
  identitiesResourceGroup: string;
  provisioningIdentity: string;
  /** The commits whose instance.yaml held it, newest first. */
  commits: string[];
}

export interface RemovedEnvironment {
  name: string;
  /** Every distinct subscription and naming input of the name, the most recent first. */
  held: HeldEnvironment[];
}

/** `platform github removed-environments --output`: also a valid --github of `platform instance inputs bootstrap`. */
export interface EnvironmentHistory {
  organization: string;
  /** The organisation's ID (platform-config's owner): repository_owner_id of the credentials. */
  organizationId?: number;
  /** platform-config, null while it doesn't exist. */
  config: { repository: { id: number; name: string; defaultBranch: string } | null };
  /** The default branch's head commit, null when the branch has none (an empty repository). */
  head: string | null;
  /** The commits of instance.yaml read. */
  commits: number;
  /** Every environment name of instance.yaml at the default branch's head (tipEnvironmentNames). */
  current: string[];
  removed: RemovedEnvironment[];
  pending: string[];
  /** What could not be read in a version (its commit and why); that version's other environments still count. */
  notes: string[];
}

/** One version of instance.yaml: its commit, and its text (null: the commit removed the file, or the head has none). */
export interface HistoryVersion {
  sha: string;
  text: string | null;
}

interface VersionEnvironment {
  name: string;
  subscriptionId: string;
  naming: AzureNames;
  hostsApps: boolean;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const short = (sha: string): string => sha.slice(0, 7);

/**
 * An environment's naming input as a version of instance.yaml wrote it, read leniently: an old version may predate a
 * rule of today's validation. A missing azureNames is the legacy convention, whose names carry the environment's name
 * whatever its role; the role convention needs its token and the modes it reads the role from.
 */
function versionNaming(name: string, apps: boolean, setting: unknown, modes: unknown): AzureNames {
  const conv = isObject(setting) ? own(setting, "convention") : undefined;
  if (setting == null || conv === undefined || conv === "legacy") return nameNaming({ convention: "legacy", role: "apps", token: name });
  const token = isObject(setting) ? own(setting, "token") : undefined;
  if (conv !== "role" || typeof token !== "string" || modes === undefined) throw new CheckFailed([`environment ${name}: azureNames it can't read`]);
  return nameNaming({ convention: "role", role: apps ? "apps" : "platform", token });
}

/** The environments one version of instance.yaml names, and what in it could not be read. */
export function versionEnvironments(text: string): { environments: VersionEnvironment[]; problems: string[] } {
  const parsed = parseYaml(text);
  if (!isObject(parsed.data)) return { environments: [], problems: ["instance.yaml doesn't parse"] };
  const list = own(parsed.data, "environments");
  if (!Array.isArray(list)) return { environments: [], problems: ["instance.yaml has no environments list"] };
  const environments: VersionEnvironment[] = [];
  const problems: string[] = [];
  for (const e of list) {
    const name = isObject(e) ? own(e, "name") : undefined;
    const sub = isObject(e) ? own(e, "subscriptionId") : undefined;
    if (typeof name !== "string" || !ENV_NAME_RE.test(name)) {
      problems.push(`an environment without a valid name`);
      continue;
    }
    if (typeof sub !== "string" || !GUID_RE.test(sub.toLowerCase())) {
      problems.push(`environment ${name} has no valid subscriptionId`);
      continue;
    }
    const modes = own(e as Record<string, unknown>, "networkModes");
    const apps = hostsApps({ networkModes: isObject(modes) ? modes : modes === undefined ? undefined : null });
    try {
      environments.push({ name, subscriptionId: sub.toLowerCase(), naming: versionNaming(name, apps, own(e as Record<string, unknown>, "azureNames"), modes), hostsApps: apps });
    } catch (err) {
      problems.push(err instanceof CheckFailed ? err.problems.join(" ") : `environment ${name}: names it can't read`);
    }
  }
  return { environments, problems };
}

/**
 * Every environment name of instance.yaml at the default branch's head (`current`): each entry's name, whatever else in
 * it can't be read, so an entry the history can't use (a subscription still to be filled in) is never taken for a
 * removed environment. A head without instance.yaml, or whose instance.yaml doesn't parse or has no environments list,
 * is refused: nothing can be decided from it.
 */
export function tipEnvironmentNames(tip: HistoryVersion): string[] {
  const where = `instance.yaml at the default branch's head ${short(tip.sha)}`;
  if (tip.text === null) throw new CheckFailed([`${where} doesn't exist: nothing of an environment is removed while the default branch's environments can't be read (ADR-0092 section 6).`]);
  const parsed = parseYaml(tip.text);
  const list = isObject(parsed.data) ? own(parsed.data, "environments") : undefined;
  if (!Array.isArray(list)) throw new CheckFailed([`${where} doesn't parse, or has no environments list: nothing of an environment is removed until it does (ADR-0092 section 6).`]);
  const names = list.map((e) => (isObject(e) ? own(e, "name") : undefined)).filter((n): n is string => typeof n === "string" && ENV_NAME_RE.test(n));
  return [...new Set(names)];
}

/**
 * The history (ADR-0092 section 6): `tip` is instance.yaml at the default branch's head (null: the branch has no
 * commit), `versions` the commits of instance.yaml, newest first. Every name with each distinct subscription and naming
 * input it held, `removed` and `pending` against `local` (the environments of the person's instance.yaml).
 */
export function environmentHistory(
  prefix: string,
  tip: HistoryVersion | null,
  versions: readonly HistoryVersion[],
  local: readonly string[],
  base: Pick<EnvironmentHistory, "organization" | "organizationId" | "config">,
): EnvironmentHistory {
  const held = new Map<string, Map<string, HeldEnvironment>>();
  const notes: string[] = [];
  const current = tip ? tipEnvironmentNames(tip) : [];
  for (const v of versions) {
    if (v.text === null) continue;
    const { environments, problems } = versionEnvironments(v.text);
    for (const p of problems) notes.push(`${short(v.sha)}: ${p}`);
    for (const e of environments) {
      const rg = identitiesResourceGroup(prefix, e.naming);
      const identity = provisioningIdentity(prefix, e.naming);
      const key = `${e.subscriptionId}/${rg}/${identity}`;
      let byName = held.get(e.name);
      if (!byName) held.set(e.name, (byName = new Map()));
      const h = byName.get(key);
      if (h) {
        h.commits.push(v.sha);
        h.hostsApps ||= e.hostsApps;
      } else byName.set(key, { subscriptionId: e.subscriptionId, naming: e.naming, hostsApps: e.hostsApps, identitiesResourceGroup: rg, provisioningIdentity: identity, commits: [v.sha] });
    }
  }
  const localSet = new Set(local);
  const removed: RemovedEnvironment[] = [];
  for (const [name, byName] of [...held].sort(([a], [b]) => a.localeCompare(b))) {
    if (current.includes(name) || localSet.has(name)) continue;
    removed.push({ name, held: [...byName.values()] });
  }
  return {
    ...base,
    head: tip?.sha ?? null,
    commits: versions.length,
    current,
    removed,
    pending: current.filter((n) => !localSet.has(n)),
    notes,
  };
}

const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};
const num = (o: unknown, k: string): number | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
};
const seg = (s: string): string => encodeURIComponent(s);

/** instance.yaml of one commit, as the history's GraphQL query asks for it. */
const FILE_FIELDS = `file(path: "instance.yaml") { object { __typename ... on Blob { text isTruncated isBinary } } }`;
const HISTORY_FIELDS = `pageInfo { hasNextPage endCursor } nodes { oid ${FILE_FIELDS} }`;
/** The first page: the default branch's ref by its full name (never a tag of the same name), its head and instance.yaml there. */
const HISTORY_FIRST = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { __typename ... on Commit { oid ${FILE_FIELDS} history(first: 100, path: "instance.yaml") { ${HISTORY_FIELDS} } } } }
  }
}`;
/** Each further page: the history of the same head commit, so a push between the pages changes nothing read. */
const HISTORY_NEXT = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) { __typename ... on Commit { history(first: 100, after: $after, path: "instance.yaml") { ${HISTORY_FIELDS} } } }
  }
}`;
/** At most this many pages of a hundred commits: beyond, the read stops (fail closed). */
const MAX_HISTORY_PAGES = 50;

/** The text of a commit's instance.yaml (null: no such file); a blob GitHub didn't send whole is refused. */
function blobText(node: unknown, sha: string): string | null {
  const file = isObject(node) ? own(node, "file") : undefined;
  if (file === null || file === undefined) return null;
  const blob = isObject(file) ? own(file, "object") : undefined;
  if (!isObject(blob) || own(blob, "__typename") !== "Blob") throw new CheckFailed([`instance.yaml at ${short(sha)}: not a file in GitHub's answer.`]);
  const text = own(blob, "text");
  if (own(blob, "isTruncated") !== false || own(blob, "isBinary") === true || typeof text !== "string") throw new CheckFailed([`instance.yaml at ${short(sha)}: GitHub didn't send its whole text.`]);
  return text;
}

/** One page of Commit.history: its versions, and the cursor of the next page (undefined: the last). */
function historyPage(history: unknown, label: string): { versions: HistoryVersion[]; next?: string } {
  const info = isObject(history) ? own(history, "pageInfo") : undefined;
  const nodes = isObject(history) ? own(history, "nodes") : undefined;
  if (!isObject(info) || !Array.isArray(nodes)) throw new CheckFailed([`${label}: no history of instance.yaml in GitHub's answer.`]);
  const versions = nodes.map((n) => {
    const sha = str(n, "oid");
    if (!sha || !COMMIT_RE.test(sha)) throw new CheckFailed([`${label}: a commit without a valid oid.`]);
    return { sha, text: blobText(n, sha) };
  });
  const cursor = str(info, "endCursor");
  if (own(info, "hasNextPage") !== true) return { versions };
  if (!cursor) throw new CheckFailed([`${label}: a next page without its cursor.`]);
  return { versions, next: cursor };
}

/**
 * Reads platform-config's history of instance.yaml through GitHub (ADR-0092 section 6): the repository (its IDs and
 * default branch, one REST read), then the default branch's history of instance.yaml through GraphQL, a hundred commits
 * a call, each commit with instance.yaml's text (Commit.history with Commit.file), and instance.yaml at the branch's
 * head. The branch is resolved by its full ref name (refs/heads/...), and every page reads the same head commit. All
 * reads. Verify in sandbox: GH-50 (the GraphQL fields and their answers).
 */
export async function readEnvironmentHistory(client: GithubClient, inst: Instance): Promise<EnvironmentHistory> {
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github: a removed environment's history is read on GitHub (ADR-0092 section 6)."]);
  const org = gh.organization;
  const repoName = githubPlatformConfigRepository(inst.naming.prefix);
  const local = inst.environments.map((e) => e.name);
  const path = `/repos/${seg(org)}/${seg(repoName)}`;
  const repo = await client.find(path);
  if (!isObject(repo)) return environmentHistory(inst.naming.prefix, null, [], local, { organization: org, config: { repository: null } });
  const id = num(repo, "id");
  const ownerId = num(own(repo, "owner"), "id");
  const branch = str(repo, "default_branch");
  if (id === undefined || ownerId === undefined || !branch) throw new CheckFailed([`GET ${path}: no id, owner.id or default_branch in GitHub's answer.`]);
  const base = { organization: org, organizationId: ownerId, config: { repository: { id, name: repoName, defaultBranch: branch } } };
  const label = `the history of instance.yaml on ${repoName}'s ${branch}`;
  const first = await client.graphql(HISTORY_FIRST, { owner: org, name: repoName, ref: `refs/heads/${branch}` });
  const repository = own(first, "repository");
  if (!isObject(repository)) throw new CheckFailed([`${label}: GitHub's GraphQL answer has no repository ${repoName}.`]);
  const ref = own(repository, "ref");
  // An empty repository has no branch yet: nothing was ever removed through it.
  if (ref === null) return environmentHistory(inst.naming.prefix, null, [], local, base);
  const target = isObject(ref) ? own(ref, "target") : undefined;
  const head = str(target, "oid");
  if (!isObject(target) || own(target, "__typename") !== "Commit" || !head || !COMMIT_RE.test(head)) throw new CheckFailed([`${label}: refs/heads/${branch} doesn't point to a commit in GitHub's answer.`]);
  const tip: HistoryVersion = { sha: head, text: blobText(target, head) };
  let page = historyPage(own(target, "history"), label);
  const versions = [...page.versions];
  for (let n = 1; page.next !== undefined; n++) {
    if (n >= MAX_HISTORY_PAGES) throw new CheckFailed([`${label}: more than ${MAX_HISTORY_PAGES * 100} commits; nothing is decided from part of it.`]);
    const next = await client.graphql(HISTORY_NEXT, { owner: org, name: repoName, oid: head, after: page.next });
    const object = isObject(own(next, "repository")) ? own(own(next, "repository") as Record<string, unknown>, "object") : undefined;
    if (!isObject(object) || own(object, "__typename") !== "Commit") throw new CheckFailed([`${label}: the head commit ${short(head)} is missing from GitHub's answer.`]);
    page = historyPage(own(object, "history"), label);
    versions.push(...page.versions);
  }
  return environmentHistory(inst.naming.prefix, tip, versions, local, base);
}

/** What `platform github removed-environments` prints. */
export function formatHistory(h: EnvironmentHistory): string {
  const repo = h.config.repository;
  if (!repo) return `${h.organization} has no platform-config yet: no environment was removed through it.\n`;
  const lines = [`${h.organization}/${repo.name}, branch ${repo.defaultBranch}: ${h.commits} commit(s) of instance.yaml read${h.head ? `, the last ${short(h.head)}` : ""}.`];
  for (const r of h.removed) {
    for (const x of r.held) {
      const n = x.commits.length;
      const span = n === 1 ? short(x.commits[0]!) : `${short(x.commits[n - 1]!)} to ${short(x.commits[0]!)}`;
      lines.push(`removed  ${r.name}: subscription ${x.subscriptionId}, ${x.provisioningIdentity} in ${x.identitiesResourceGroup} (in ${n} commit(s): ${span})`);
    }
  }
  for (const p of h.pending) lines.push(`pending  ${p}: your instance.yaml doesn't name it, but the default branch's still does: complete that pull request first; nothing of it is removed before.`);
  for (const n of h.notes) lines.push(`note     ${n}`);
  if (!h.removed.length && !h.pending.length) lines.push("No environment was removed from instance.yaml.");
  return lines.join("\n") + "\n";
}

/**
 * Reads `platform github removed-environments --output` back (prune state's history.json). The group and identity names
 * come from each naming input again, with the instance's prefix, never from the file: a name that isn't the instance's
 * own can't be read or deleted through it.
 */
export function parseEnvironmentHistory(v: unknown, label: string, prefix: string): EnvironmentHistory {
  const bad = (what: string): CheckFailed => new CheckFailed([`${label}: ${what}: it must be the --output of platform github removed-environments.`]);
  if (!isObject(v)) throw bad("not an object");
  const config = own(v, "config");
  const repo = isObject(config) ? own(config, "repository") : undefined;
  if (repo !== null && !isObject(repo)) throw bad("no config.repository");
  const names = (k: string): string[] => {
    const a = own(v, k);
    if (!Array.isArray(a) || a.some((x) => typeof x !== "string" || !ENV_NAME_RE.test(x))) throw bad(`no ${k} list`);
    return a as string[];
  };
  const removedRaw = own(v, "removed");
  if (!Array.isArray(removedRaw)) throw bad("no removed list");
  const removed: RemovedEnvironment[] = removedRaw.map((r) => {
    const name = str(r, "name");
    const held = isObject(r) ? own(r, "held") : undefined;
    if (!name || !ENV_NAME_RE.test(name) || !Array.isArray(held) || !held.length) throw bad("a removed environment without its name or what it held");
    return {
      name,
      held: held.map((x) => {
        const sub = str(x, "subscriptionId");
        const naming = isObject(x) ? own(x, "naming") : undefined;
        const commits = isObject(x) ? own(x, "commits") : undefined;
        if (!sub || !GUID_RE.test(sub) || !isObject(naming) || !Array.isArray(commits) || commits.some((c) => typeof c !== "string" || !COMMIT_RE.test(c))) throw bad(`${name}: a subscription or naming input it can't read`);
        let n: AzureNames;
        try {
          n = nameNaming({ convention: str(naming, "convention") as AzureNames["convention"], role: str(naming, "role") as AzureNames["role"], token: str(naming, "token") ?? "" });
        } catch {
          throw bad(`${name}: a naming input it can't read`);
        }
        return {
          subscriptionId: sub,
          naming: n,
          hostsApps: own(x, "hostsApps") === true,
          identitiesResourceGroup: identitiesResourceGroup(prefix, n),
          provisioningIdentity: provisioningIdentity(prefix, n),
          commits: commits as string[],
        };
      }),
    };
  });
  const orgId = num(v, "organizationId");
  return {
    organization: str(v, "organization") ?? "",
    ...(orgId !== undefined ? { organizationId: orgId } : {}),
    config: {
      repository: isObject(repo) ? { id: num(repo, "id") ?? 0, name: str(repo, "name") ?? "", defaultBranch: str(repo, "defaultBranch") ?? "" } : null,
    },
    head: str(v, "head") ?? null,
    commits: typeof own(v, "commits") === "number" ? (own(v, "commits") as number) : 0,
    current: names("current"),
    removed,
    pending: names("pending"),
    notes: Array.isArray(own(v, "notes")) ? (own(v, "notes") as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 300)) : [],
  };
}

// ------------------------------------------------------------------------------------------
// The credentials and their claims
// ------------------------------------------------------------------------------------------

/** What a credential's claimsMatchingExpression names, in the form infra/platform/bootstrap.bicep writes. */
export interface CredentialClaims {
  organization: string;
  ownerId: string;
  repository: string;
  repositoryId: string;
  environment: string;
  workflow: string;
}

const EXPRESSION_RE =
  /^claims\['sub'\] eq 'repo:([^'@/:\s]+)@(\d{1,20})\/([^'@/:\s]+)@(\d{1,20}):environment:([^'\s]+)' and claims\['job_workflow_ref'\] matches '([^'\s@]+)@refs\/tags\/v\*' and claims\['repository_id'\] eq '(\d{1,20})' and claims\['repository_owner_id'\] eq '(\d{1,20})'$/;

/** The claims of an expression in bootstrap.bicep's form (githubPlatformExpression), with its IDs consistent; else undefined. */
export function claimsOf(expression: string): CredentialClaims | undefined {
  const m = EXPRESSION_RE.exec(expression);
  if (!m || m[2] !== m[8] || m[4] !== m[7]) return undefined;
  return { organization: m[1]!, ownerId: m[2]!, repository: m[3]!, repositoryId: m[4]!, environment: m[5]!, workflow: m[6]! };
}

/** One federated credential as ARM lists it (name, issuer, the expression, or a fixed subject). */
export interface FederatedCredential {
  name: string;
  issuer?: string;
  expression?: string;
  subject?: string;
}

/**
 * The credentials of an ARM list answer ({value: [...]}); undefined when it isn't one, or when it has a further page
 * (nextLink): instance.sh reads one page, so a list with more is refused, never taken for all (fail closed). Verify in
 * sandbox: GH-50.
 */
export function credentialsOf(answer: unknown): FederatedCredential[] | undefined {
  const value = isObject(answer) ? own(answer, "value") : undefined;
  if (!Array.isArray(value)) return undefined;
  const next = isObject(answer) ? own(answer, "nextLink") : undefined;
  if (next !== undefined && next !== null && next !== "") return undefined;
  const out: FederatedCredential[] = [];
  for (const c of value) {
    // ARM's name of a child resource may carry its parent's ("identity/credential"): the last segment, as of its id.
    const raw = str(c, "id")?.split("/").pop() || str(c, "name")?.split("/").pop();
    if (!raw) return undefined;
    const p = isObject(c) ? own(c, "properties") : undefined;
    const cme = isObject(p) ? own(p, "claimsMatchingExpression") : undefined;
    const issuer = str(p, "issuer");
    const expression = str(cme, "value");
    const subject = str(p, "subject");
    out.push({ name: raw, ...(issuer !== undefined ? { issuer } : {}), ...(expression !== undefined ? { expression } : {}), ...(subject !== undefined ? { subject } : {}) });
  }
  return out;
}

/** What makes a credential this instance's (ADR-0092 section 6): the host's issuer and platform-config's IDs. */
export interface InstanceClaims {
  issuer: string;
  ownerId: string;
  platformConfigId: string;
}

/** Whether `c` is this instance's credential for the GitHub environment `environment`; else why it stays. */
export function credentialVerdict(c: FederatedCredential, want: InstanceClaims, environment: string): { ours: true } | { ours: false; why: string } {
  if (c.issuer !== want.issuer) return { ours: false, why: `its issuer ${c.issuer ?? "(none)"} is not ${want.issuer}` };
  if (c.expression === undefined) return { ours: false, why: c.subject !== undefined ? `it has a fixed subject, not the platform's claims expression` : "it has no claims expression" };
  const claims = claimsOf(c.expression);
  if (!claims) return { ours: false, why: "its expression is not in the platform's form" };
  if (claims.ownerId !== want.ownerId || claims.repositoryId !== want.platformConfigId) {
    return { ours: false, why: `its expression names repository ${claims.repositoryId} of owner ${claims.ownerId}, not this instance's platform-config (${want.platformConfigId} of ${want.ownerId})` };
  }
  if (claims.environment !== environment) return { ours: false, why: `its expression names the environment ${claims.environment}, not ${environment}` };
  return { ours: true };
}

/** Whether a credential names the GitHub environment `environment`: by its own name's pattern, or by its expression's subject. */
export function credentialNames(c: FederatedCredential, environment: string, credentialName: string | undefined): boolean {
  if (credentialName !== undefined && c.name === credentialName) return true;
  return c.expression !== undefined && claimsOf(c.expression)?.environment === environment;
}

// ------------------------------------------------------------------------------------------
// The state instance.sh read (a directory)
// ------------------------------------------------------------------------------------------

/**
 * An identity's federated credentials as instance.sh read them; `skipped`: its subscription was acknowledged as gone
 * (--gone-subscription), so it wasn't read.
 */
export type CredentialsRead =
  | { state: "ok"; credentials: FederatedCredential[] }
  | { state: "absent" }
  | { state: "error"; error: string }
  | { state: "unread" }
  | { state: "skipped" };

/** An identity whose credentials a plan reads: subscription, identities group and name. */
export interface IdentityRef {
  subscriptionId: string;
  resourceGroup: string;
  identity: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

/** The file stem of an identity's credentials in the state directory: <subscription>_<group>_<identity>. */
export function identityKey(i: IdentityRef): string {
  if (!GUID_RE.test(i.subscriptionId) || !NAME_RE.test(i.resourceGroup) || !NAME_RE.test(i.identity)) {
    throw new CheckFailed([`internal: ${i.subscriptionId} ${i.resourceGroup} ${i.identity} is not an identity's subscription, group and name.`]);
  }
  return `${i.subscriptionId}_${i.resourceGroup}_${i.identity}`;
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

/** The records groups and their deployments as instance.sh read them (the Entra provisioning identity's prune). */
export interface RecordsRead {
  /** The environments whose records group exists; undefined when the list couldn't be read (error). */
  groups?: string[];
  error?: string;
  /** Per environment with a group: its deployment names, or the error of the read; absent: not read. */
  deployments: Record<string, { names: string[] } | { error: string }>;
}

/** The state directory of a prune (ADR-0092 section 6): the history, the identities' credentials and the records. */
export interface PruneState {
  history: EnvironmentHistory;
  /** The subscriptions acknowledged as gone (--gone-subscription): their identities aren't read. */
  gone: string[];
  credentials(i: IdentityRef): CredentialsRead;
  records: RecordsRead;
}

/**
 * The subscriptions the owner acknowledged as gone (gone.txt, instance.sh --gone-subscription), each checked: a
 * subscription the history names for a removed environment, and none of an environment instance.yaml names (the host's,
 * where the Entra provisioning identity is, among them). Any other is refused, so the way out of an unreadable
 * subscription can't skip a read the plan needs.
 */
function goneSubscriptions(dir: string, inst: Instance, history: EnvironmentHistory): string[] {
  const file = join(dir, "gone.txt");
  if (!existsSync(file)) return [];
  const named = new Set(history.removed.flatMap((r) => r.held.map((h) => h.subscriptionId)));
  const used = new Set(inst.environments.map((e) => e.subscriptionId.toLowerCase()));
  const gone: string[] = [];
  for (const raw of lines(readText(file, 64 * KiB, "gone.txt"))) {
    const sub = raw.toLowerCase();
    if (!GUID_RE.test(sub)) throw new CheckFailed([`--gone-subscription ${raw.slice(0, 40)} is not a subscription ID.`]);
    if (used.has(sub)) throw new CheckFailed([`--gone-subscription ${sub}: an environment of instance.yaml is in it, so it isn't gone.`]);
    if (!named.has(sub)) throw new CheckFailed([`--gone-subscription ${sub}: platform-config's history names no removed environment in it, so there is nothing of it to skip.`]);
    if (!gone.includes(sub)) gone.push(sub);
  }
  return gone;
}

/** Reads the state directory instance.sh wrote, for the instance `inst`. */
export function readPruneState(dir: string, inst: Instance): PruneState {
  const prefix = inst.naming.prefix;
  const historyFile = join(dir, "history.json");
  if (!existsSync(historyFile)) throw new CheckFailed([`${dir} has no history.json: instance.sh reads platform-config's history first (platform github removed-environments --output).`]);
  const history = parseEnvironmentHistory(parseJsonText(readText(historyFile, 4 * MiB, "history.json"), "history.json"), "history.json", prefix);
  const gone = goneSubscriptions(dir, inst, history);
  const credentials = (i: IdentityRef): CredentialsRead => {
    if (gone.includes(i.subscriptionId)) return { state: "skipped" };
    const stem = join(dir, "credentials", identityKey(i));
    if (existsSync(`${stem}.absent`)) return { state: "absent" };
    if (existsSync(`${stem}.error`)) return { state: "error", error: oneLine(readText(`${stem}.error`, 64 * KiB)) || "the read failed" };
    if (!existsSync(`${stem}.json`)) return { state: "unread" };
    const list = credentialsOf(parseJsonText(readText(`${stem}.json`, MiB), `${i.identity}'s credentials`));
    if (!list) return { state: "error", error: `${i.identity}'s credentials: not an ARM list answer of one page (an answer with nextLink isn't followed)` };
    return { state: "ok", credentials: list };
  };
  const records: RecordsRead = { deployments: {} };
  const rdir = join(dir, "records");
  if (existsSync(join(rdir, "groups.error"))) records.error = oneLine(readText(join(rdir, "groups.error"), 64 * KiB)) || "the list failed";
  else if (existsSync(join(rdir, "groups.txt"))) records.groups = lines(readText(join(rdir, "groups.txt"), MiB)).filter((e) => ENV_NAME_RE.test(e));
  // Each group's deployments in a directory of their own: an environment may be named groups.
  const ddir = join(rdir, "deployments");
  if (existsSync(ddir)) {
    for (const f of readdirSync(ddir)) {
      const m = /^([a-z][a-z0-9]{1,7})\.(txt|error)$/.exec(f);
      if (!m) continue;
      const text = readText(join(ddir, f), MiB);
      records.deployments[m[1]!] = m[2] === "error" ? { error: oneLine(text) || "the read failed" } : { names: lines(text) };
    }
  }
  return { history, gone, credentials, records };
}

const lines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

// ------------------------------------------------------------------------------------------
// The plans
// ------------------------------------------------------------------------------------------

/** What a prune does with one credential. */
export type PruneAction = "delete" | "gone" | "keep" | "wait" | "unread";

export interface PruneRow {
  action: PruneAction;
  /** environment: a removed environment's own credential; entra: the Entra provisioning identity's. */
  scope: "environment" | "entra";
  /** The removed environment. */
  env: string;
  /** The credential's name. */
  credential: string;
  /** The GitHub environment its expression names (the one the environments phase deletes after it). */
  environment: string;
  target: IdentityRef;
  detail: string;
}

/** The instance's claims: the host's issuer and platform-config's IDs as the history read them. */
export function instanceClaims(inst: Instance, history: EnvironmentHistory): InstanceClaims {
  const repo = history.config.repository;
  if (!repo || !history.organizationId) throw new CheckFailed(["platform-config doesn't exist, so no credential names it: nothing to remove."]);
  return { issuer: githubOidcIssuer(inst.scm.github?.host ?? "github.com"), ownerId: String(history.organizationId), platformConfigId: String(repo.id) };
}

/** A removed environment's own credentials (ADR-0092 section 6): their names and the GitHub environment each names. */
export function environmentCredentials(env: string): { credential: string; environment: string }[] {
  return [
    { credential: githubPlatformCredential(env), environment: githubPlatformEnvironment(env) },
    { credential: githubPlatformPlanCredential(env), environment: githubPlatformPlanEnvironment(env) },
    { credential: githubProvisioningCredential(env), environment: githubProvisioningEnvironment(env) },
  ];
}

/** The identities a removed environment held: its provisioning identity in each subscription and naming of its history. */
export function heldIdentities(prefix: string, r: RemovedEnvironment): IdentityRef[] {
  return r.held.map((h) => heldIdentity(prefix, h));
}

function heldIdentity(prefix: string, h: HeldEnvironment): IdentityRef {
  return { subscriptionId: h.subscriptionId, resourceGroup: identitiesResourceGroup(prefix, h.naming), identity: provisioningIdentity(prefix, h.naming) };
}

/** The host's Entra provisioning identity (instanceIdentity entra-provisioning, in the host's identities group). */
export function entraIdentity(inst: Instance): IdentityRef {
  const host = provisioningHostEnvironment(inst);
  const env = inst.environments.find((e) => e.name === host)!;
  return { subscriptionId: env.subscriptionId.toLowerCase(), resourceGroup: identitiesResourceGroup(inst.naming.prefix, azureNamesOf(env)), identity: instanceIdentity(inst.naming.prefix, "entra-provisioning") };
}

/** The removed environment `env` of the history, or the refusal that says why there is nothing to prune. */
export function removedEnvironment(inst: Instance, history: EnvironmentHistory, env: string): RemovedEnvironment {
  if (inst.environments.some((e) => e.name === env)) throw new CheckFailed([`instance.yaml still names the environment ${env}: a removed environment's credentials are pruned only once it is gone (ADR-0092 section 6).`]);
  if (history.current.includes(env)) {
    throw new CheckFailed([
      `instance.yaml on ${history.config.repository?.name ?? "platform-config"}'s default branch still names ${env}: complete the pull request that removes it first, so provisioning no longer runs there; nothing of it is removed before (ADR-0092 section 6).`,
    ]);
  }
  const r = history.removed.find((x) => x.name === env);
  if (!r) throw new CheckFailed([`platform-config's history of instance.yaml never names an environment ${env}: there is nothing of it to remove (the name?).`]);
  return r;
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The rows of one identity's credentials among `wanted` (each with the GitHub environment it must name). */
function credentialRows(
  scope: PruneRow["scope"],
  env: string,
  target: IdentityRef,
  read: CredentialsRead,
  wanted: readonly { credential: string; environment: string }[],
  claims: InstanceClaims,
  commits?: readonly string[],
): PruneRow[] {
  const where = `${target.identity} in ${target.resourceGroup}, subscription ${target.subscriptionId}`;
  const held = commits?.length ? `; ${env} held it in ${commits.length} ${plural(commits.length, "commit", "commits")} of instance.yaml (${commits.map(short).slice(0, 3).join(", ")}${commits.length > 3 ? ", ..." : ""})` : "";
  const row = (action: PruneAction, w: { credential: string; environment: string }, detail: string): PruneRow => ({ action, scope, env, credential: w.credential, environment: w.environment, target, detail: `${detail}${held}` });
  if (read.state === "unread" || read.state === "error") {
    const why = read.state === "error" ? read.error : "not read";
    return wanted.map((w) => row("unread", w, `the credentials of ${where} could not be read (${why}): the plan needs Reader on ${target.resourceGroup}`));
  }
  if (read.state === "absent") return wanted.map((w) => row("gone", w, `${where} doesn't exist`));
  if (read.state === "skipped") return wanted.map((w) => row("gone", w, `${where} not read: subscription ${target.subscriptionId} acknowledged as gone (--gone-subscription)`));
  return wanted.map((w) => {
    const c = read.credentials.find((x) => x.name === w.credential);
    if (!c) return row("gone", w, `${where} has no credential ${w.credential}`);
    const v = credentialVerdict(c, claims, w.environment);
    if (!v.ours) return row("keep", w, `on ${where}, kept: ${v.why}, so it isn't this instance's`);
    return row("delete", w, `on ${where}: it trusts ${w.environment} of this instance's platform-config`);
  });
}

/**
 * `instance.sh bootstrap <env>` for an environment instance.yaml no longer names (ADR-0092 section 6): its own
 * credentials on its provisioning identity of every subscription and naming input its name held.
 */
export function planEnvironmentPrune(inst: Instance, state: PruneState, env: string): PruneRow[] {
  const r = removedEnvironment(inst, state.history, env);
  const claims = instanceClaims(inst, state.history);
  const wanted = environmentCredentials(env);
  return r.held.flatMap((h) => {
    const target = heldIdentity(inst.naming.prefix, h);
    return credentialRows("environment", env, target, state.credentials(target), wanted, claims, h.commits);
  });
}

const ENTRA_CREDENTIAL_RE = /^github-entra-([a-z][a-z0-9]{1,7})$/;

/**
 * The host's `instance.sh bootstrap <host>` (ADR-0092 section 6): every github-entra-{env} of the Entra provisioning
 * identity outside the environments that host apps, deleted only for an environment of the history's `removed`, and only
 * once rg-{prefix}-entra-{env} holds no entra-{slug}-{env} record (provisioning still needs it to delete an app's
 * registration there). One of a name the default branch still has, or the history never held (an environment
 * bootstrapped from a branch that never merged), stays with a warning.
 */
export function planEntraPrune(inst: Instance, state: PruneState): PruneRow[] {
  // Without platform-config no credential names it.
  if (!state.history.config.repository) return [];
  const target = entraIdentity(inst);
  const read = state.credentials(target);
  if (read.state !== "ok") {
    if (read.state === "absent" || read.state === "skipped") return [];
    const why = read.state === "error" ? read.error : "not read";
    return [
      {
        action: "unread",
        scope: "entra",
        env: "",
        credential: "github-entra-*",
        environment: "platform-entra-*",
        target,
        detail: `the credentials of ${target.identity} in ${target.resourceGroup}, subscription ${target.subscriptionId}, could not be read (${why}): the plan needs Reader on ${target.resourceGroup}`,
      },
    ];
  }
  const apps = new Set(inst.environments.filter((e) => hostsApps(e)).map((e) => e.name));
  const claims = instanceClaims(inst, state.history);
  const rows: PruneRow[] = [];
  for (const c of read.credentials) {
    const m = ENTRA_CREDENTIAL_RE.exec(c.name);
    if (!m || apps.has(m[1]!) || m[1] === PLATFORM_ENVIRONMENT) continue;
    const env = m[1]!;
    const w = { credential: githubEntraCredential(env), environment: githubEntraEnvironment(env) };
    if (state.history.current.includes(env)) {
      rows.push({ action: "keep", scope: "entra", env, ...w, target, detail: `the default branch's instance.yaml still names ${env}: complete the pull request that removes it first` });
      continue;
    }
    if (!state.history.removed.some((r) => r.name === env)) {
      rows.push({
        action: "keep",
        scope: "entra",
        env,
        ...w,
        target,
        detail: `kept: platform-config's history of instance.yaml never names ${env} (an environment bootstrapped from a branch that never merged?), so it isn't a removed environment's (ADR-0092 section 6; US16.29)`,
      });
      continue;
    }
    const [row] = credentialRows("entra", env, target, read, [w], claims);
    if (row!.action !== "delete") {
      rows.push(row!);
      continue;
    }
    const group = entraEnvironmentResourceGroup(inst.naming.prefix, env);
    const records = state.records;
    if (!records.groups) {
      rows.push({ ...row!, action: "unread", detail: `the records groups of subscription ${target.subscriptionId} could not be listed (${records.error ?? "not read"}): it waits for that` });
      continue;
    }
    if (!records.groups.includes(env)) {
      rows.push({ ...row!, detail: `${row!.detail}; ${group} doesn't exist, so no app's registration waits for it` });
      continue;
    }
    const d = records.deployments[env];
    if (!d || "error" in d) {
      rows.push({ ...row!, action: "unread", detail: `the records of ${group} could not be read (${d && "error" in d ? d.error : "not read"}): the plan needs Reader on it` });
      continue;
    }
    const left = d.names.filter((n) => n.startsWith("entra-") && n.endsWith(`-${env}`) && n.length > `entra--${env}`.length);
    if (left.length) {
      rows.push({
        ...row!,
        action: "wait",
        detail: `${group} still holds ${left.length} ${plural(left.length, "record", "records")} (${left.slice(0, 5).join(", ")}${left.length > 5 ? ", ..." : ""}): provisioning still needs the credential to delete those apps' registrations; it and ${w.environment} stay until they are gone (US17.41)`,
      });
      continue;
    }
    rows.push({ ...row!, detail: `${row!.detail}; ${group} holds no app's record` });
  }
  return rows;
}

/** The identities whose credentials a prune of `scope` reads (instance.sh reads each with az rest). */
export function pruneReads(inst: Instance, state: Pick<PruneState, "history" | "gone">, scope: { env: string } | "entra" | "all"): IdentityRef[] {
  const history = state.history;
  const out: IdentityRef[] = [];
  const add = (i: IdentityRef): void => {
    if (state.gone.includes(i.subscriptionId)) return;
    if (!out.some((x) => identityKey(x) === identityKey(i))) out.push(i);
  };
  if (scope === "entra" || scope === "all") add(entraIdentity(inst));
  if (typeof scope === "object") for (const i of heldIdentities(inst.naming.prefix, removedEnvironment(inst, history, scope.env))) add(i);
  if (scope === "all") for (const r of history.removed) for (const i of heldIdentities(inst.naming.prefix, r)) add(i);
  return out;
}

/** A prune's rows as items of a plan (src/scm/items.ts formatItems): a delete is `extra`, a wait or a kept one `warn`. */
export function pruneItemStatus(a: PruneAction): "extra" | "ok" | "warn" | "blocked" {
  return a === "delete" ? "extra" : a === "gone" ? "ok" : a === "unread" ? "blocked" : "warn";
}

// ------------------------------------------------------------------------------------------
// The GitHub environments
// ------------------------------------------------------------------------------------------

/** The patterns of a removed environment's GitHub environments in platform-config. */
const ENVIRONMENT_PATTERNS: readonly [RegExp, (env: string) => string][] = [
  [/^platform-([a-z][a-z0-9]{1,7})$/, githubPlatformEnvironment],
  [/^platform-([a-z][a-z0-9]{1,7})-plan$/, githubPlatformPlanEnvironment],
  [/^provisioning-([a-z][a-z0-9]{1,7})$/, githubProvisioningEnvironment],
  [/^platform-entra-([a-z][a-z0-9]{1,7})$/, githubEntraEnvironment],
];

/** The names a prune never deletes, whatever they match: the platform environment's and the automation App's. */
const NEVER_DELETED = new Set(["platform", "platform-plan", "github"]);

/**
 * The environment a GitHub environment's name is of, when the name has exactly one of the patterns (each checked against
 * its naming function): undefined for any other name, `ambiguous` with the candidates when two patterns fit.
 */
export function environmentOfName(name: string): { env: string } | { ambiguous: string[] } | undefined {
  if (NEVER_DELETED.has(name)) return undefined;
  const fits: string[] = [];
  for (const [re, make] of ENVIRONMENT_PATTERNS) {
    const m = re.exec(name);
    if (!m || m[1] === PLATFORM_ENVIRONMENT) continue;
    try {
      if (make(m[1]!) === name) fits.push(m[1]!);
    } catch {
      // not a name the function makes
    }
  }
  if (fits.length === 1) return { env: fits[0]! };
  return fits.length ? { ambiguous: fits } : undefined;
}

/** What the environments phase does with a GitHub environment of platform-config that the instance doesn't name. */
export type EnvironmentVerdict =
  | { action: "delete"; env: string; detail: string }
  | { action: "keep"; detail: string }
  | { action: "wait"; detail: string }
  | { action: "unread"; detail: string }
  | { action: "skip" };

/**
 * The verdict on one GitHub environment of platform-config (ADR-0092 section 6): `skip` for a name outside the patterns
 * or of an environment the instance names; a delete only for an environment of the history's `removed` once every
 * identity it may be named by was read and no credential there names it.
 */
export function environmentVerdict(inst: Instance, state: PruneState | undefined, name: string): EnvironmentVerdict {
  const of = environmentOfName(name);
  if (!of) return { action: "skip" };
  if ("ambiguous" in of) {
    if (of.ambiguous.every((e) => inst.environments.some((x) => x.name === e))) return { action: "skip" };
    return { action: "keep", detail: `kept: the name fits the patterns of ${of.ambiguous.join(" and ")}, so it isn't one removed environment's (ADR-0092 section 6)` };
  }
  const env = of.env;
  if (inst.environments.some((e) => e.name === env)) return { action: "skip" };
  if (!state) return { action: "keep", detail: `not checked: instance.yaml doesn't name ${env}; instance.sh github environments reads platform-config's history and the identities' credentials first, then deletes it (ADR-0092 section 6)` };
  const h = state.history;
  if (h.current.includes(env)) return { action: "keep", detail: `kept: the default branch's instance.yaml still names ${env}; complete the pull request that removes it first` };
  const r = h.removed.find((x) => x.name === env);
  if (!r) return { action: "keep", detail: `kept: platform-config's history of instance.yaml never names ${env}, so it isn't the instance's (ADR-0092 section 6)` };
  const identities = [...heldIdentities(inst.naming.prefix, r), entraIdentity(inst)];
  const credentialName = environmentCredentials(env).find((w) => w.environment === name)?.credential ?? (name === githubEntraEnvironment(env) ? githubEntraCredential(env) : undefined);
  for (const i of identities) {
    const read = state.credentials(i);
    if (read.state === "absent" || read.state === "skipped") continue;
    if (read.state !== "ok") {
      const why = read.state === "error" ? read.error : "not read";
      return { action: "unread", detail: `the credentials of ${i.identity} in ${i.resourceGroup} (subscription ${i.subscriptionId}) could not be read (${why}): it is deleted only once no credential names it (Reader on that group)` };
    }
    const named = read.credentials.filter((c) => credentialNames(c, name, credentialName));
    if (named.length) {
      const entra = i.identity === entraIdentity(inst).identity && i.resourceGroup === entraIdentity(inst).resourceGroup;
      const run = entra ? `instance.sh bootstrap ${provisioningHostEnvironment(inst)} --apply` : `instance.sh bootstrap ${env} --apply`;
      return { action: "wait", detail: `${named.map((c) => c.name).join(", ")} on ${i.identity} still ${named.length === 1 ? "names" : "name"} it: ${run} removes ${named.length === 1 ? "it" : "them"} first (ADR-0092 section 6)` };
    }
  }
  return { action: "delete", env, detail: `${env} is no longer in instance.yaml and no credential of the instance names it (ADR-0092 section 6)` };
}
