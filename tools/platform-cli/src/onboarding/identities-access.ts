/**
 * Who else can use the platform's identities (ADR-0087). The identities group of each environment
 * (`rg-{prefix}-identities-{env}`) is under a ReadOnly lock, which stops a change to an identity but not someone with
 * `Microsoft.ManagedIdentity/userAssignedIdentities/assign/action` there (Contributor, Owner) attaching it to a resource
 * of their own and acting as it (PORTAL-1). So `platform instance status` lists, per environment subscription, every
 * principal whose role there lets it:
 *   attach   attach the identities to a resource of its own (assign/action),
 *   grant    give itself any role, that one included (roleAssignments/write),
 *   unlock   delete the identities group's lock, then change the identities (locks/delete),
 *   sign     sign with the GitHub Apps' keys in the host's App keys vault (a GitHub instance's host only; keys/sign/action),
 * from the role assignments that apply to the identities group: at the tenant root, a management group, the
 * subscription, the identities group or one of its resources, active or eligible (Privileged Identity Management).
 * Roles are judged by their definitions (actions minus notActions, wildcards as Azure matches them), so a custom role
 * counts as well as Owner and Contributor; a role whose definition wasn't read is listed as unknown.
 *
 * A subscription is shared when it holds resource groups that aren't this instance's (`rg-{prefix}-...`, the
 * Container Apps infrastructure groups `ME_..._rg-{prefix}-..._...`, Azure's own NetworkWatcherRG and
 * DefaultResourceGroup-*), or when instance.yaml has an acceptance for it. A shared subscription is ready only with an
 * acceptance (instance.yaml `identities.sharedSubscriptions`) that names every principal who can use the identities
 * now (by principal ID and role) and whose review date hasn't passed. The platform's own identities need no acceptance.
 *
 * Pure and browser-safe like the rest of src/onboarding: no imports at all.
 */

export const IDENTITIES_ACCESS_ADR = "ADR-0087";

/**
 * One role assignment as instance.sh status reads it: `az role assignment list --all` (active), or an eligible one of
 * Privileged Identity Management (roleEligibilityScheduleInstances at or above the subscription; `eligible`).
 */
export interface RoleAssignmentRead {
  principalId: string;
  principalName?: string | null;
  principalType?: string | null;
  roleDefinitionId: string;
  roleDefinitionName?: string | null;
  scope: string;
  condition?: string | null;
  eligible?: boolean;
}

/** One role definition (`az role definition list`: the roles the assignments name). */
export interface RoleDefinitionRead {
  /** The definition's GUID. */
  name: string;
  roleName?: string | null;
  permissions?: { actions?: string[] | null; notActions?: string[] | null; dataActions?: string[] | null; notDataActions?: string[] | null }[] | null;
}

/** What instance.sh status read in one subscription; `error`: a read that failed; `eligibleError`: the eligible ones weren't read. */
export interface SubscriptionAccessRead {
  assignments?: RoleAssignmentRead[];
  roles?: RoleDefinitionRead[];
  groups?: string[];
  error?: string;
  eligibleError?: string;
}

export type AccessRight = "attach" | "grant" | "unlock" | "sign";

/** The action behind each right; `sign` is a data action. */
export const ACCESS_ACTIONS: Readonly<Record<AccessRight, string>> = {
  attach: "Microsoft.ManagedIdentity/userAssignedIdentities/assign/action",
  grant: "Microsoft.Authorization/roleAssignments/write",
  unlock: "Microsoft.Authorization/locks/delete",
  sign: "Microsoft.KeyVault/vaults/keys/sign/action",
};

const RIGHT_TEXT: Readonly<Record<AccessRight, string>> = {
  attach: "attaches the identities to its own resources",
  grant: "grants roles, to itself too",
  unlock: "deletes the lock",
  sign: "signs with the GitHub Apps' keys",
};

/** instance.yaml `identities.sharedSubscriptions[]`: the written acceptance for one shared subscription (ADR-0087). */
export interface SharedSubscriptionAcceptance {
  subscriptionId: string;
  acceptedBy: string;
  /** YYYY-MM-DD */
  acceptedOn: string;
  /** YYYY-MM-DD: status asks for a new acceptance after this day. */
  reviewBy: string;
  /** Where the written acceptance itself is (a document, a pull request, a ticket). */
  reference?: string;
  /** Who could use the platform's identities on acceptedOn, each with the role that lets them. */
  holders: { principalId: string; role: string; name?: string }[];
}

export interface AccessHolder {
  principalId: string;
  /** The name Azure gave (a user's UPN, a group's display name), the platform identity's name, or the principal ID. */
  name: string;
  type: string;
  role: string;
  scope: string;
  at: "root" | "managementGroup" | "subscription" | "identities";
  rights: AccessRight[];
  /** The role's definition was not read: what it allows is not known, so it is listed. */
  roleUnknown?: true;
  /** The assignment has a condition (it may limit which roles it grants). */
  conditional?: true;
  /** Eligible (Privileged Identity Management): the principal can activate the role at any time. */
  eligible?: true;
  /** One of the platform's own identities: needs no acceptance. */
  platform?: true;
  /** Named by the subscription's acceptance (set only when there is one). */
  accepted?: boolean;
}

/**
 * own          only this instance's resource groups, and no acceptance: the identities have a subscription of their own;
 * accepted     shared, and the acceptance names everyone who can use the identities now, its review date not passed;
 * notAccepted  shared, without an acceptance;
 * changed      shared, and someone who can use the identities isn't in the acceptance;
 * reviewDue    shared, and the acceptance's review date has passed;
 * unknown      not read (the reason in `detail`).
 */
export type SubscriptionAccessState = "own" | "accepted" | "notAccepted" | "changed" | "reviewDue" | "unknown";

export interface SubscriptionAccess {
  subscriptionId: string;
  environments: string[];
  state: SubscriptionAccessState;
  /** What was found, or why it wasn't read (English). */
  detail: string;
  /** The resource groups that aren't this instance's. */
  otherGroups: string[];
  holders: AccessHolder[];
  acceptance?: { acceptedBy: string; acceptedOn: string; reviewBy: string; reference?: string };
}

export interface IdentitiesAccessReport {
  adr: string;
  subscriptions: SubscriptionAccess[];
}

/** What subscriptionAccess needs about one environment subscription. */
export interface SubscriptionAccessInput {
  subscriptionId: string;
  environments: string[];
  /** The identities groups of the environments in it (`rg-{prefix}-identities-{env}`). */
  identitiesGroups: string[];
  prefix: string;
  /** The platform's own identities: principal ID (lower case) -> name. */
  platform: ReadonlyMap<string, string>;
  /** A GitHub instance's host: its identities group holds the App keys vault, so `sign` counts. */
  appKeys: boolean;
  acceptance?: SharedSubscriptionAcceptance;
  read?: SubscriptionAccessRead;
  /** Today, YYYY-MM-DD. */
  today: string;
}

const escapeRe = (s: string): string => s.replace(/[.+?^$|()[\]{}\\]/g, "\\$&");

/**
 * An action pattern of a role definition against an action, case ignored: `*` matches anything, and `/*\/` a single `/`
 * too, since Managed Identity Operator's `userAssignedIdentities/*\/assign/action` is the role that assigns an identity
 * (its built-in description). Matching more lists more principals, never fewer: the safe side here.
 */
export function actionMatches(pattern: string, action: string): boolean {
  const re = pattern
    .split("/*/")
    .map((part) => part.split("*").map(escapeRe).join(".*"))
    .join("/(?:.*/)?");
  return new RegExp("^" + re + "$", "i").test(action);
}

/** The rights a role definition gives (`sign` only when `appKeys`). */
export function rightsOf(def: RoleDefinitionRead, appKeys: boolean): AccessRight[] {
  const perms = def.permissions ?? [];
  const allows = (action: string, data: boolean): boolean =>
    perms.some((p) => {
      const yes = (data ? p.dataActions : p.actions) ?? [];
      const no = (data ? p.notDataActions : p.notActions) ?? [];
      return yes.some((a) => actionMatches(a, action)) && !no.some((a) => actionMatches(a, action));
    });
  const out: AccessRight[] = [];
  for (const r of ["attach", "grant", "unlock"] as const) if (allows(ACCESS_ACTIONS[r], false)) out.push(r);
  if (appKeys && allows(ACCESS_ACTIONS.sign, true)) out.push("sign");
  return out;
}

const norm = (s: string): string => s.toLowerCase().replace(/\/+$/, "");

/** Where an assignment applies to an identities group (at it, above it, or on one of its resources); undefined elsewhere. */
export function scopeKind(scope: string, subscriptionId: string, identitiesGroups: readonly string[]): AccessHolder["at"] | undefined {
  const s = norm(scope);
  if (s === "") return "root";
  if (s.startsWith("/providers/microsoft.management/managementgroups/")) return "managementGroup";
  const sub = `/subscriptions/${subscriptionId.toLowerCase()}`;
  if (s === sub) return "subscription";
  for (const g of identitiesGroups) {
    const rg = `${sub}/resourcegroups/${g.toLowerCase()}`;
    if (s === rg || s.startsWith(`${rg}/`)) return "identities";
  }
  return undefined;
}

/** A resource group of this instance, or Azure's own; anything else means another service uses the subscription. */
export function isInstanceGroup(name: string, prefix: string): boolean {
  const n = name.toLowerCase();
  const own = `rg-${prefix.toLowerCase()}-`;
  if (n.startsWith(own)) return true;
  // A VNet-based Container Apps environment's infrastructure group: ME_{cae}_{its resource group}_{region}.
  if (n.startsWith("me_") && n.includes(`_${own}`)) return true;
  return n === "networkwatcherrg" || n.startsWith("defaultresourcegroup-");
}

const guidOf = (roleDefinitionId: string): string => roleDefinitionId.split("/").pop()!.toLowerCase();
const ROLE_ORDER = ["owner", "user access administrator", "role based access control administrator", "contributor"];
const rank = (role: string): number => {
  const i = ROLE_ORDER.indexOf(role.toLowerCase());
  return i < 0 ? ROLE_ORDER.length : i;
};
const AT_TEXT: Readonly<Record<AccessHolder["at"], string>> = {
  root: "the tenant root",
  managementGroup: "a management group",
  subscription: "the subscription",
  identities: "the identities group",
};

/** Everyone who can use the identities of one subscription, and whether the instance's acceptance covers them. */
export function subscriptionAccess(input: SubscriptionAccessInput): SubscriptionAccess {
  const base = { subscriptionId: input.subscriptionId, environments: [...input.environments] };
  const acc = input.acceptance;
  const acceptance = acc ? { acceptance: { acceptedBy: acc.acceptedBy, acceptedOn: acc.acceptedOn, reviewBy: acc.reviewBy, ...(acc.reference ? { reference: acc.reference } : {}) } } : {};
  const r = input.read;
  if (!r) return { ...base, state: "unknown", detail: "its role assignments and resource groups were not read", otherGroups: [], holders: [], ...acceptance };
  if (r.error || !r.assignments || !r.roles || !r.groups) {
    return { ...base, state: "unknown", detail: `could not read its role assignments, role definitions or resource groups: ${r.error ?? "no answer"}`, otherGroups: [], holders: [], ...acceptance };
  }
  const defs = new Map(r.roles.map((d) => [d.name.toLowerCase(), d]));
  const holders: AccessHolder[] = [];
  const valid = r.assignments.filter((a) => typeof a.principalId === "string" && typeof a.scope === "string" && typeof a.roleDefinitionId === "string");
  // An eligible role a person has activated is also an active assignment: listed once, as active.
  const same = (a: RoleAssignmentRead): string => `${a.principalId}|${guidOf(a.roleDefinitionId)}|${norm(a.scope)}`.toLowerCase();
  const active = new Set(valid.filter((a) => !a.eligible).map(same));
  for (const a of valid) {
    if (a.eligible && active.has(same(a))) continue;
    const at = scopeKind(a.scope, input.subscriptionId, input.identitiesGroups);
    if (!at) continue;
    const def = defs.get(guidOf(a.roleDefinitionId));
    const rights = def ? rightsOf(def, input.appKeys) : [];
    if (def && !rights.length) continue;
    const pid = a.principalId.toLowerCase();
    const platform = input.platform.get(pid);
    holders.push({
      principalId: a.principalId,
      name: platform ?? (a.principalName || a.principalId),
      type: a.principalType || "Unknown",
      role: def?.roleName || a.roleDefinitionName || guidOf(a.roleDefinitionId),
      scope: a.scope,
      at,
      rights,
      ...(def ? {} : { roleUnknown: true as const }),
      ...(a.condition ? { conditional: true as const } : {}),
      ...(a.eligible ? { eligible: true as const } : {}),
      ...(platform !== undefined ? { platform: true as const } : {}),
    });
  }
  holders.sort((x, y) => Number(!!x.platform) - Number(!!y.platform) || rank(x.role) - rank(y.role) || x.role.localeCompare(y.role) || x.name.localeCompare(y.name));
  const otherGroups = r.groups.filter((g) => typeof g === "string" && !isInstanceGroup(g, input.prefix)).sort((x, y) => x.localeCompare(y));
  const people = holders.filter((h) => !h.platform);
  // Without Entra ID P2 (or the right to read them) there are no eligible assignments to read: said, not a failure.
  const note = r.eligibleError ? `; its eligible (PIM) role assignments were not read, so they are not listed (${r.eligibleError})` : "";
  const out = (state: SubscriptionAccessState, detail: string): SubscriptionAccess => ({ ...base, state, detail: detail + note, otherGroups, holders, ...acceptance });
  if (!acc) {
    if (!otherGroups.length) {
      // Several environments of the instance in one subscription: allowed (ADR-0031), named with the recommendation.
      const several = base.environments.length > 1 ? `; it holds ${base.environments.length} of the instance's environments, and a subscription of its own for each is recommended (${IDENTITIES_ACCESS_ADR} section 1)` : "";
      return out("own", `only this instance's resource groups: the identities have a subscription of their own${several}`);
    }
    return out("notAccepted", `shared with other services (${groupsText(otherGroups)}), and instance.yaml identities.sharedSubscriptions has no acceptance for it`);
  }
  const key = (principalId: string, role: string): string => `${principalId.toLowerCase()}|${role.toLowerCase()}`;
  const named = new Set(acc.holders.map((h) => key(h.principalId, h.role)));
  for (const h of people) h.accepted = named.has(key(h.principalId, h.role));
  const shared = otherGroups.length ? `shared with other services (${groupsText(otherGroups)})` : "declared shared";
  const by = `accepted by ${acc.acceptedBy} on ${acc.acceptedOn}, review by ${acc.reviewBy}`;
  const outside = people.filter((h) => !h.accepted);
  if (acc.reviewBy < input.today) return out("reviewDue", `${shared}; ${by}: the review date has passed`);
  if (outside.length) return out("changed", `${shared}; ${by}, but ${outside.length} of those who can use the identities ${outside.length === 1 ? "is" : "are"} not in it`);
  return out("accepted", `${shared}; ${by}, and it names everyone who can use the identities now`);
}

function groupsText(groups: readonly string[]): string {
  const shown = groups.slice(0, 5).join(", ");
  return `${groups.length} other resource group${groups.length === 1 ? "" : "s"}: ${shown}${groups.length > 5 ? ", ..." : ""}`;
}

/** One holder as a line: role, who, where, what it can do, and whether the acceptance names it. */
export function holderLine(h: AccessHolder): string {
  const what = h.roleUnknown ? "its role's definition was not read: check what it allows" : h.rights.map((x) => RIGHT_TEXT[x]).join(", ");
  const who = h.platform ? `${h.name} (the platform's own)` : `${h.name} (${h.type})`;
  const note = h.accepted === undefined || h.platform ? "" : h.accepted ? " [accepted]" : " [not in the acceptance]";
  const how = `${h.eligible ? ", eligible (PIM)" : ""}${h.conditional ? ", with a condition" : ""}`;
  return `${h.role}: ${who} at ${AT_TEXT[h.at]}${h.at === "subscription" || h.at === "root" ? "" : ` (${h.scope})`}${how}: ${what}${note}`;
}

/** The block at the end of `platform instance status`: per environment subscription, its state and its holders. */
export function formatIdentitiesAccess(r: IdentitiesAccessReport | undefined): string {
  if (!r || !r.subscriptions.length) return "";
  const lines = [
    `Who can use the platform's identities (${r.adr}): the ReadOnly lock on the identities group doesn't stop a principal that may attach them to a resource of its own, give itself roles or delete the lock. Recommended: a subscription of its own for each environment; or the accepted shared one (step B43, status only). Per environment subscription:`,
  ];
  for (const s of r.subscriptions) {
    lines.push(`  ${s.subscriptionId} (${s.environments.join(", ")}): ${s.detail}`);
    for (const h of s.holders) lines.push(`    ${holderLine(h)}`);
    if (s.state !== "unknown" && !s.holders.length) lines.push("    nobody (no role assignment there allows it)");
  }
  return lines.join("\n") + "\n";
}
