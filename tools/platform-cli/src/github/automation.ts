import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { WaitingFor } from "../scm/items.js";
import { KeyVaultAppJwt } from "./app-jwt.js";
import type { AppJwtSigner } from "./app-jwt.js";
import { automationReach } from "./app-reach.js";
import type { GithubHost, VaultToken } from "./apps.js";
import { GithubClient, GithubPacer } from "./client.js";
import type { GithubAnswer } from "./client.js";
import { githubApp, githubAppKey } from "./names.js";

/**
 * The automation App in a provisioning job (ADR-0090 section 5): its JWT, signed through Key Vault by the job's identity
 * (id-{prefix}-github-automation, the key's one signer, ADR-0081 section 6); its installation in the organisation; an
 * installation token per scope; and the reach check of ADR-0086 section 3, before the unit's first call into a
 * repository.
 *
 * - **Tokens:** each scoped to the repositories and permissions of the calls it serves (ADR-0081 section 6, GH-7); the
 *   unit says which (src/github/app-unit.ts). A token is minted again when under five minutes of its hour are left.
 *   GitHub's 422 to a mint (a repository the installation doesn't reach, or a permission the App lacks) throws
 *   MintRefused, so the caller can tell it from the other answers.
 * - **The JWT:** a JWT GitHub answers 401 makes the signer read the key's version again and sign once more (a rotated
 *   key, as the portal does it, US17.21); a second 401 fails.
 * - **Limits:** the JWT's calls keep a pacer of their own (the App's limit, not the installation's), with no gap and no
 *   reserve: an answer of a rate limit stops them as waiting (LimitStop), as on the installation's calls.
 *
 * Sources (read 2026-12-10): docs.github.com REST "Get an organization installation for the authenticated app",
 * "Create an installation access token for an app" (`repositories`, `permissions`), "List repositories accessible to
 * the app installation". GH-36 tested the reach read with each App's own token.
 */

/** An installation token's permission, as GitHub names it in the App's settings and in the mint call. */
export type Permissions = Readonly<Record<string, "read" | "write">>;

export interface TokenScope {
  permissions: Permissions;
  /** The repositories' names; absent: every repository of the installation (the reach read, a create call). */
  repositories?: readonly string[];
}

/**
 * GitHub answered a token's mint with 422: a repository the installation doesn't reach, or a permission the App lacks.
 * `permissions`: GitHub said the latter ("The permissions requested are not granted to this installation.", GH-39),
 * which an organisation owner's acceptance of the App's permissions on the installation ends.
 */
export class MintRefused extends CheckFailed {
  constructor(
    problems: string[],
    readonly permissions = false,
  ) {
    super(problems);
  }
}

/** GitHub's limit of repositories in one installation token. */
export const MAX_TOKEN_REPOSITORIES = 500;
const TOKEN_RE = /^[\x21-\x7e]{20,2000}$/;
/** A token is minted again this long before GitHub's expiry. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/** A repository of the installation, as its list names it. */
export interface ReachedRepository {
  id: number;
  name: string;
  /** The organisation's ID: the federated credential's repository_owner_id (ADR-0090 section 11). */
  ownerId: number;
  defaultBranch: string;
  archived: boolean;
}

/**
 * What the reach check found (ADR-0086 section 3, ADR-0090 section 6):
 *
 * - `none`: the automation App isn't installed in the organisation, or its installation holds no repository (an
 *   installation without repositories counts as none, GH-36: the App can't create one then). Every app waits for an
 *   organisation owner's first repository and its installation (B47): exit 3.
 * - `forbidden`: the installation reaches all repositories, platform-config or core. The unit calls nothing: exit 1.
 * - `ok`: the installation's repositories, by their lowercase names.
 */
export type Reach =
  | { state: "none"; detail: string }
  | { state: "forbidden"; detail: string }
  | { state: "ok"; installationId: number; repositories: ReadonlyMap<string, ReachedRepository> };

export interface AutomationAppOptions {
  host: GithubHost;
  organization: string;
  prefix: string;
  /** scm.github.apps.automation.clientId: the JWT's issuer. */
  clientId: string;
  signer: AppJwtSigner;
  /** The run's pacer, shared by every installation token's client (ADR-0090 section 16). */
  pacer: GithubPacer;
  /** plan: the installation tokens' clients refuse every write. */
  readOnly: boolean;
  now?: () => number;
}

/** The automation App's JWT signer: its key github-app-automation in the vault, a token from az or AZURE_KEYVAULT_TOKEN. */
export function automationSigner(vault: string, token: VaultToken): AppJwtSigner {
  return new KeyVaultAppJwt({
    vault,
    keyName: githubAppKey("automation"),
    getToken: (renew) => token.get(renew),
    renewable: token.renewable,
    error: (message) => new CheckFailed([`${message}.`]),
  });
}

const num = (o: unknown, k: string): number | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
};
const str = (o: unknown, k: string): string | undefined => {
  const v = isObject(o) ? own(o, k) : undefined;
  return typeof v === "string" ? v : undefined;
};
const seg = (s: string): string => encodeURIComponent(s);

export class AutomationApp {
  private readonly jwtPacer = new GithubPacer({ writeGapMs: 0, reserve: 0 });
  private readonly now: () => number;
  private installation: { id: number; selection: string; settingsUrl: string } | null | undefined;
  private readonly tokens = new Map<string, { client: GithubClient; expiresAt: number }>();

  constructor(private readonly o: AutomationAppOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Where an organisation owner installs the automation App (and selects a repository). */
  get installPage(): string {
    return `${this.o.host.web}/apps/${seg(githubApp(this.o.organization, this.o.prefix, "automation"))}/installations/new`;
  }

  /** A call with the App's JWT; a 401 signs once more with the key's current version. */
  private async jwtCall(method: "GET" | "POST", path: string, body: unknown, allow: number[]): Promise<GithubAnswer> {
    for (let attempt = 0; ; attempt++) {
      const client = new GithubClient(this.o.host, await this.o.signer.jwt(this.o.clientId), false, this.jwtPacer);
      const a = method === "GET" ? await client.getAnswer(path, {}, [401, ...allow]) : await client.writeAnswer("POST", path, body, [401, ...allow]);
      if (a.status !== 401) return a;
      this.o.signer.invalidate();
      if (attempt === 1) {
        throw new CheckFailed([
          `GitHub refused the automation App's JWT twice (${method} ${path}, HTTP 401): instance.yaml's scm.github.apps.automation.clientId and the key ${githubAppKey("automation")} in the vault must be the same App's (instance.sh github-apps).`,
        ]);
      }
    }
  }

  /** The App's installation in the organisation, or null; read once. */
  private async findInstallation(): Promise<{ id: number; selection: string; settingsUrl: string } | null> {
    if (this.installation !== undefined) return this.installation;
    const a = await this.jwtCall("GET", `/orgs/${seg(this.o.organization)}/installation`, undefined, [404]);
    if (a.status === 404) return (this.installation = null);
    const id = num(a.json, "id");
    if (id === undefined) throw new CheckFailed([`GET /orgs/${this.o.organization}/installation: no installation ID in the answer.`]);
    const html = str(a.json, "html_url");
    const settingsUrl = html?.startsWith(`${this.o.host.web}/`) ? html : `${this.o.host.web}/organizations/${seg(this.o.organization)}/settings/installations/${id}`;
    return (this.installation = { id, selection: str(a.json, "repository_selection") ?? "unknown", settingsUrl });
  }

  /**
   * A client with an installation token of this scope: the cached one while it has five minutes left. A paced client
   * of the run; read-only in plan. The installation must have been found (reach).
   */
  async client(scope: TokenScope): Promise<GithubClient> {
    const inst = await this.findInstallation();
    if (!inst) throw new WaitingFor([`the automation App isn't installed in ${this.o.organization} (${this.installPage}).`]);
    const repositories = scope.repositories ? [...new Set(scope.repositories)].sort() : undefined;
    if (repositories && (repositories.length === 0 || repositories.length > MAX_TOKEN_REPOSITORIES)) {
      throw new CheckFailed([`internal: an installation token holds 1 to ${MAX_TOKEN_REPOSITORIES} repositories, not ${repositories.length}.`]);
    }
    const permissions = Object.fromEntries(Object.entries(scope.permissions).sort(([a], [b]) => a.localeCompare(b)));
    const key = JSON.stringify([repositories ?? null, permissions]);
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - this.now() > TOKEN_MARGIN_MS) return cached.client;
    const path = `/app/installations/${inst.id}/access_tokens`;
    const a = await this.jwtCall("POST", path, { permissions, ...(repositories ? { repositories } : {}) }, [404, 422]);
    if (a.status === 404) {
      this.installation = undefined;
      throw new WaitingFor([`the automation App's installation in ${this.o.organization} is gone (POST ${path}, HTTP 404): an organisation owner installs it again on the app repositories (${this.installPage}).`]);
    }
    if (a.status === 422) {
      const asked = Object.entries(permissions)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      // GH-39: "The permissions requested are not granted to this installation." A repository it doesn't reach answers
      // another message.
      if (/permissions requested are not granted/i.test(str(a.json, "message") ?? "")) {
        throw new MintRefused(
          [
            `POST ${path} answered HTTP 422: the automation App's installation hasn't granted a permission of this token (${asked}). The App's permissions are core's (platform github apps create); when core adds one, such as actions_variables for the platform data (ADR-0090 section 8), an organisation owner accepts it on the installation's page (${inst.settingsUrl}), and the next run goes on.`,
          ],
          true,
        );
      }
      throw new MintRefused([
        `POST ${path} answered HTTP 422: ${repositories ? "a repository the installation doesn't reach, or " : ""}a permission the automation App doesn't have (${asked}). The App's permissions are core's (platform github apps create); an organisation owner accepts a change of them on the installation's page.`,
      ]);
    }
    const token = str(a.json, "token");
    const expiresAt = Date.parse(str(a.json, "expires_at") ?? "");
    if (!token || !TOKEN_RE.test(token)) throw new CheckFailed([`POST ${path}: no token in the answer.`]);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) throw new CheckFailed([`POST ${path}: no future expiry in the answer.`]);
    const client = new GithubClient(this.o.host, token, this.o.readOnly, this.o.pacer);
    this.tokens.set(key, { client, expiresAt });
    return client;
  }

  /**
   * The reach check (ADR-0086 section 3, ADR-0090 section 6): the installation and its repositories, read once per run
   * with a metadata-read token. Never ok on all repositories, platform-config or core.
   */
  async reach(): Promise<Reach> {
    const org = this.o.organization;
    const first = `the first app or website repository is an organisation owner's step: instance.sh github repository <slug>, then with --apply, and the automation App's installation on that repository only (${this.installPage}; B47, ADR-0090 section 6). The App creates every later one itself.`;
    const inst = await this.findInstallation();
    if (!inst) return { state: "none", detail: `the automation App isn't installed in ${org}: ${first}` };
    if (inst.selection !== "selected") return { state: "forbidden", detail: automationReach(this.o.prefix, org, { selection: inst.selection, settingsUrl: inst.settingsUrl }).detail };
    const repositories = await this.repositories();
    const verdict = automationReach(this.o.prefix, org, { selection: inst.selection, repositories: [...repositories.values()].map((r) => r.name), settingsUrl: inst.settingsUrl });
    if (verdict.status === "blocked") return { state: "forbidden", detail: verdict.detail };
    // GH-36: an installation outlives its last repository, and a token is still issued for it, but its create call is
    // refused (403): it counts as none.
    if (!repositories.size) return { state: "none", detail: `the automation App's installation in ${org} holds no repository, and an installation without repositories counts as none (GH-36): ${first}` };
    return { state: "ok", installationId: inst.id, repositories };
  }

  /**
   * The installation's repositories by their lowercase names, read now (GET /installation/repositories, metadata read
   * over the whole installation): the reach's list, and again when a token's mint says one of them left.
   */
  async repositories(): Promise<Map<string, ReachedRepository>> {
    const client = await this.client({ permissions: { metadata: "read" } });
    const listed = (await client.listIn("/installation/repositories", "repositories")) ?? [];
    const repositories = new Map<string, ReachedRepository>();
    for (const r of listed) {
      const id = num(r, "id");
      const name = str(r, "name");
      const ownerId = num(isObject(r) ? own(r, "owner") : undefined, "id");
      if (id === undefined || !name || ownerId === undefined) throw new CheckFailed(["GET /installation/repositories: a repository without its ID, name or owner."]);
      repositories.set(name.toLowerCase(), { id, name, ownerId, defaultBranch: str(r, "default_branch") ?? "", archived: isObject(r) && own(r, "archived") === true });
    }
    return repositories;
  }
}
