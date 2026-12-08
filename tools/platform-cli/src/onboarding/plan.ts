/**
 * The onboarding plan of an instance (ADR-0072): one machine-readable definition of every step, read by
 * `platform instance plan|status` (instance.sh plan|status), the runbook's step-by-step checklist
 * (docs/runbooks/onboard-instance.md, generated from it), the AI guide that `platform generate` writes into
 * platform-config, and the portal's setup wizard (package.json exports "./onboarding").
 *
 * Two phases:
 *   base   the base deployment, run with instance.sh by the platform team and the other teams
 *          (docs/runbooks/onboard-instance.md steps 1 to 10);
 *   setup  the initial platform configuration after it: the portal's setup wizard (Settings > Platform setup,
 *          ADR-0073), or an AI chat that follows the same steps. Its changes go into one pull request to
 *          instance.yaml at the end: the email of S01 and the settings of S02 to S05 together, with the steps
 *          confirmed or skipped (instance.yaml `setup`, SETUP_PROGRESS_KEYS). Only S01's test mail waits for the
 *          merge (and for Exchange).
 *
 * Step IDs (B01, S01, ...) are stable: they are never reused or renumbered, and the order is data (the list
 * order), so a step can move without a new ID. A test checks the IDs, the dependencies (they exist and come
 * earlier), the runbook anchors and that every title has English and Czech.
 *
 * Browser-safe on purpose: no Node imports (the portal bundles it). Keep it that way.
 */

export type Lang = "en" | "cs";
export const LANGS: readonly Lang[] = ["en", "cs"];

/** A text in the two shipped languages (English is the source). */
export interface Text {
  en: string;
  cs: string;
}

export const PLAN_FORMAT_VERSION = 1;

export type PhaseId = "base" | "setup";

export interface Phase {
  id: PhaseId;
  title: Text;
  description: Text;
}

export const PHASES: readonly Phase[] = [
  {
    id: "base",
    title: { en: "Base deployment", cs: "Základní nasazení" },
    description: {
      en: "instance.sh, step by step, by the platform team with the other teams",
      cs: "instance.sh krok za krokem, platformní tým spolu s ostatními týmy",
    },
  },
  {
    id: "setup",
    title: { en: "Initial platform configuration", cs: "Počáteční nastavení platformy" },
    description: {
      en: "after the base deployment: the portal's setup wizard, or an AI chat that follows the same steps; one pull request to instance.yaml at the end",
      cs: "po základním nasazení: průvodce nastavením v portálu, nebo chat s AI, který jde po stejných krocích; na konci jeden pull request do instance.yaml",
    },
  },
];

/** Who acts in a step. */
export type ActorId = "platformTeam" | "securityTeam" | "subscriptionOwners" | "networkTeam" | "identityTeam" | "adoAdmins" | "githubOwners" | "dnsTeam" | "exchangeAdmins";

export const ACTORS: Readonly<Record<ActorId, Text>> = {
  platformTeam: { en: "platform team", cs: "platformní tým" },
  securityTeam: { en: "security team", cs: "bezpečnostní tým" },
  subscriptionOwners: { en: "subscription owners", cs: "vlastníci předplatných" },
  networkTeam: { en: "network team", cs: "síťový tým" },
  identityTeam: { en: "identity team", cs: "tým identit" },
  adoAdmins: { en: "Azure DevOps organisation admins", cs: "správci organizace Azure DevOps" },
  githubOwners: { en: "GitHub organisation owners", cs: "vlastníci organizace GitHub" },
  dnsTeam: { en: "DNS team", cs: "tým DNS" },
  exchangeAdmins: { en: "Exchange admins", cs: "správci Exchange" },
};

/** What a step needs besides running its commands: a person approves or reviews. */
export type Gate = "pullRequest" | "pipelineApproval" | "adminConsent";

export const GATES: Readonly<Record<Gate, Text>> = {
  pullRequest: { en: "a pull request to platform-config, reviewed and completed", cs: "pull request do platform-config, zkontrolovaný a dokončený" },
  pipelineApproval: { en: "an approval of the pipeline run", cs: "schválení běhu pipeline" },
  adminConsent: { en: "the tenant's admin consent", cs: "souhlas správce za celý tenant" },
};

/** A condition under which a step applies at all; otherwise it is done ("not needed"). */
export type Condition = "managedNetwork" | "severalEnvironments" | "azureDnsZones" | "entraChangesPullRequest" | "portalWithoutHostName";

export const CONDITIONS: Readonly<Record<Condition, Text>> = {
  managedNetwork: {
    en: "only when an environment uses the managed network variant, the default of networkModes.externalOnly.network",
    cs: "jen když některé prostředí používá variantu sítě managed, tedy výchozí networkModes.externalOnly.network",
  },
  severalEnvironments: { en: "only when the instance has more than one environment", cs: "jen když má instance víc než jedno prostředí" },
  azureDnsZones: { en: "only when dns.zones has a zone with provider azureDns", cs: "jen když dns.zones obsahuje zónu s provider azureDns" },
  entraChangesPullRequest: {
    en: "only with approvals.entraChanges: pullRequest, the default",
    cs: "jen s approvals.entraChanges: pullRequest, což je výchozí",
  },
  portalWithoutHostName: {
    en: "only when the portal has no host name of its own (ADR-0071: portal.hostName \"\", or no managed Front Door profile or DNS zone for the host environment)",
    cs: "jen když portál nemá vlastní host name (ADR-0071: portal.hostName \"\", nebo hostitelské prostředí nemá spravovaný Front Door profil či DNS zónu)",
  },
};

/** A condition on a task of a step that adds an environment (S06): it holds for that environment. */
export type TaskCondition = "hybridEnvironment" | "azureDnsZone";

export const TASK_CONDITIONS: Readonly<Record<TaskCondition, Text>> = {
  hybridEnvironment: { en: "only when the new environment offers externalHybrid", cs: "jen když nové prostředí nabízí externalHybrid" },
  azureDnsZone: {
    en: "only when the new environment may use a dns.zones zone with provider azureDns",
    cs: "jen když nové prostředí smí používat zónu z dns.zones s provider azureDns",
  },
};

/**
 * How `platform instance status` decides that a step is done (README of the CLI, "platform instance plan and
 * status"). `confirmed`: nothing in Azure, Azure DevOps or instance.yaml records it; the step counts as done once
 * a step that depends on it is done, and until then it waits on its actor while its dependents go on.
 */
export const CHECK_IDS = [
  "instance-valid",
  "confirmed",
  "login",
  "providers",
  "identities-subscription",
  "network-approvals",
  "dns-zones",
  "ado-projects",
  "ado-config",
  "core-tag",
  "github-organization",
  "github-teams",
  "github-core",
  "github-config",
  "github-environments",
  "bootstrap-host",
  "bootstrap-others",
  "dns-roles",
  "instance-principals",
  "deployment-entra-permissions",
  "ado-connections",
  "bootstrap-federation",
  "github-apps",
  "github-signers",
  "deployment-roles",
  "ado-pipeline",
  "ado-grants",
  "ado-policies",
  "entra-pull-request",
  "deployment-platform",
  "deployment-audit-alert",
  "deployment-portal",
  "deployment-portal-registration",
  "instance-portal",
  "portal-app",
  "portal-ready",
  "first-app",
  "email-setting",
  "setup-step",
  "app-environment",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

/** Done when ... (English; the README of the CLI has the same table). */
export const CHECKS: Readonly<Record<CheckId, string>> = {
  "instance-valid": "instance.yaml passes platform validate instance",
  confirmed: "nothing records it: done once a step that depends on it is done; until then it waits on its actor and its dependents go on",
  login: "az is logged in to instance.yaml tenantId, and every environment subscription's resource providers can be read",
  providers: "no environment subscription lacks a resource provider of infra/README.md (subscription prerequisites)",
  "identities-subscription":
    "recommended: each environment subscription holds only this instance's resource groups; or instance.yaml identities.sharedSubscriptions accepts the shared one: the acceptance names everyone whose role lets them use the platform's identities now, and its reviewBy has not passed (ADR-0087); then that instance.yaml is on platform-config's default branch",
  "network-approvals": "portal.network.approvalReference is set, and every externalHybrid environment has egressBaseline.status active",
  "dns-zones": "every dns.zones zone with provider azureDns exists at its azureDnsZoneId",
  "ado-projects": "platform ado bootstrap plan --phase projects shows no create, update or blocked row",
  "ado-config": "platform ado bootstrap plan --phase config shows no create, update or blocked row",
  "core-tag": "platform ado bootstrap plan --phase core shows no create, update or blocked row, and core has the tag coreVersion",
  "github-organization": "platform github bootstrap plan --phase organization shows no create, update or blocked row",
  "github-teams": "platform github bootstrap plan --phase teams shows no create, update or blocked row",
  "github-core": "platform github bootstrap plan --phase core shows no create, update or blocked row, and {prefix}-core has the tag coreVersion",
  "github-config": "platform github bootstrap plan --phase config shows no create, update or blocked row",
  "github-environments": "platform github bootstrap plan --phase environments shows no create, update or blocked row",
  "bootstrap-host": "the deployment bootstrap-{prefix}-{role}-{token} (legacy convention: bootstrap-{prefix}-{host}) succeeded",
  "bootstrap-others": "the deployment bootstrap-{prefix}-{role}-{token} (legacy convention: bootstrap-{prefix}-{env}) succeeded in every other environment",
  "dns-roles": "each allowed environment's provisioning identity holds DNS Zone Contributor, Contributor or Owner on each Azure DNS zone or above",
  "instance-principals":
    "instance.yaml identities.entraProvisioningPrincipalId and portal.identityPrincipalId are the host bootstrap's outputs, and that instance.yaml is on platform-config's default branch",
  "deployment-entra-permissions": "the deployment entra-permissions in rg-{prefix}-entra succeeded",
  "ado-connections": "platform ado bootstrap plan --phase connections shows no create or update row, and reads back every connection's issuer and subject",
  "bootstrap-federation": "each environment's bootstrap was deployed with the federation (parameter federation) its service connections have now",
  "deployment-roles": "the deployment roles-{prefix} succeeded",
  "github-apps": "instance.yaml has scm.github.apps (both Apps created, their keys in the vault), and that instance.yaml is on platform-config's default branch",
  "github-signers": "the host bootstrap's output githubAppKeys says each App key has its signer (signers true)",
  "ado-pipeline":
    "platform ado bootstrap plan --phase pipeline finds every platform pipeline and shows no create, update or extra row (with approvals.entraChanges separate, no blocked row either)",
  "ado-grants": "platform ado bootstrap plan --phase grants shows no create, update or blocked row",
  "ado-policies": "platform ado bootstrap plan --phase policies shows no create, update or blocked row",
  "entra-pull-request": "platform ado bootstrap plan --phase connections and --phase pipeline show no create, update, extra or blocked row",
  "deployment-platform": "the deployment environment-{prefix}-{role}-{token} (legacy convention: platform-{prefix}-{env}) succeeded in every environment",
  "deployment-audit-alert": "the deployment entra-audit-{prefix} next to the host's platform workspace (or instance.sh status --workspace) succeeded",
  "deployment-portal": "the deployment portal-{prefix}-{token of the host} succeeded",
  "deployment-portal-registration": "the deployment entra-portal (a legacy host: entra-portal-{host}) in rg-{prefix}-entra succeeded",
  "instance-portal": "instance.yaml portal.clientId and portal.cliClientId are the registration's clientId and cliClientId, portal.apiBaseUrl is set, and that instance.yaml is on platform-config's default branch",
  "portal-app": "the portal deployment's output containerApp is set (pass 2: the Container App exists)",
  "portal-ready": "the portal answers 200 on /readyz at portal.apiBaseUrl, else at https:// and the portal deployment's portalFqdn",
  "first-app": "platform-config has an app definition apps/{slug}/app.yaml",
  "email-setting": "instance.yaml has notifications.email, and that instance.yaml is on platform-config's default branch",
  "setup-step":
    "instance.yaml setup.confirmed or setup.skipped lists the step (confirmed wins when both do), and that instance.yaml is on platform-config's default branch; a skipped step is done and shown as skipped",
  "app-environment":
    "an environment of instance.yaml offers a network mode (it hosts apps), and that instance.yaml is on platform-config's default branch; each environment added later has its own steps (B13, the platform deploy)",
};

/**
 * A command a person (or the AI guide, for them) runs. Placeholders: <host> (portal.hostEnvironment), <env> (each
 * environment the step names), <platform-env>, <platform-host> (the review environment of that environment's platform deploy:
 * platform-{env}, and platform for the platform environment) and <pipeline-env>, <pipeline-host> (its Azure DevOps pipeline:
 * platform-{env}, and environment for the platform environment; ADR-0084 section 7), <prefix>, <portal-url>, <portal-client-id> and <portal-object-id> (the portal
 * identity's application and object ID), <sender> (the sender mailbox), <scope> (the Exchange management scope's
 * name; PLACEHOLDER_DEFAULTS), <branch> (the pull request's branch of step S06, which adds <env>). `changes`: the
 * command changes something (an --apply, a write); the AI guide runs it only after the person's yes for that step.
 */
export interface Command {
  run: string;
  changes?: true;
}

/**
 * A part of a step with its own actor (the setup phase's email: Exchange, then a pull request, then a test; an app
 * environment: its pull request, then the Owner's commands, then its first platform deploy).
 */
export interface Task {
  /** Stable within its step (S06's tasks: the portal records a person's confirmation by it). */
  id?: string;
  /** Only in the plan of an instance on this provider; without it, in both. */
  provider?: ScmProvider;
  /** Only when the condition holds for the environment the step adds (TASK_CONDITIONS). */
  onlyWhen?: TaskCondition;
  /** Done after the step's pull request is merged, from the default branch. */
  afterMerge?: true;
  title: Text;
  actor: ActorId;
  /** The right the actor needs. */
  needs?: Text;
  commands: readonly Command[];
  gates: readonly Gate[];
  /** The instance.yaml keys the task sets through a pull request (as the portal's Settings would). */
  instanceYaml?: readonly string[];
  /** A pipeline run the person starts and approves (as Step.pipeline). */
  pipeline?: string;
}

/** The portal's Settings sections that a setup step's cards are in, named as the portal names them. */
export type SettingsSectionId = "general" | "access" | "maintenance" | "security" | "notify" | "data" | "newApps" | "costs";

export const SETTINGS_SECTIONS: Readonly<Record<SettingsSectionId, Text>> = {
  general: { en: "General", cs: "Obecné" },
  access: { en: "Access & approvals", cs: "Přístupy a schvalování" },
  maintenance: { en: "Maintenance window", cs: "Okno údržby" },
  security: { en: "Security & scanning", cs: "Bezpečnost a skenování" },
  notify: { en: "Notifications", cs: "Notifikace" },
  data: { en: "Data services", cs: "Datové služby" },
  newApps: { en: "New apps", cs: "Nové aplikace" },
  costs: { en: "Costs & budgets", cs: "Náklady a rozpočty" },
};

/**
 * A card of the portal's Settings that a setup step shows, with the instance.yaml keys it edits (the portal's setting
 * fields, portal/shared/src/settings.ts). The portal's wizard shows the card by its `id`; a portal test checks that it
 * knows every card and that the titles and keys are the portal's. The AI guide shows the same keys with their values
 * and defaults.
 */
export interface SettingsCard {
  id: string;
  section: SettingsSectionId;
  /** The card's title as the portal shows it. */
  title: Text;
  keys: readonly string[];
}

/** The source-control platform of an instance (ADR-0081): its plan has the steps of that provider. */
export type ScmProvider = "azureDevOps" | "github";
export const DEFAULT_PROVIDER: ScmProvider = "azureDevOps";

export interface Step {
  /** Stable: B = base, S = setup; never reused. */
  id: string;
  phase: PhaseId;
  /** Only in the plan of an instance on this provider; without it, in both. */
  provider?: ScmProvider;
  /** An Azure DevOps step's GitHub twin: on GitHub a dependency on this step is one on the twin. */
  twin?: string;
  /** More dependencies on GitHub only (steps earlier in the list). */
  githubDependsOn?: readonly string[];
  title: Text;
  actor: ActorId;
  /** The right the actor needs. */
  needs?: Text;
  commands: readonly Command[];
  /** A pipeline run the person starts in Azure DevOps (Run pipeline, on the default branch), if any. */
  pipeline?: string;
  /** What to do when it is no command (a request to another team, a step in the portal or Azure DevOps). */
  action?: Text;
  gates: readonly Gate[];
  /** The step's commands run once per environment (the portal host first). */
  forEach?: "environment" | "otherEnvironment";
  onlyWhen?: Condition;
  /** The detailed section, from the repository root: docs/runbooks/<file>.md#<anchor>. */
  runbook: string;
  dependsOn: readonly string[];
  done: CheckId;
  /** Whom the step waits on when another team has to act (blocked rows of a plan); default: the actor. */
  waitsOn?: ActorId;
  /** The instance.yaml keys the step sets (through a pull request). */
  instanceYaml?: readonly string[];
  tasks?: readonly Task[];
  /** A setup step: the Settings cards it shows, in order. */
  settings?: readonly SettingsCard[];
  /** A setup step a person may skip (instance.yaml setup.skipped): its values stay as they are. */
  skippable?: true;
}

/** instance.yaml keys of the setup phase's progress (ADR-0073): the IDs of the steps confirmed, and of those skipped. */
export const SETUP_PROGRESS_KEYS = { confirmed: "setup.confirmed", skipped: "setup.skipped" } as const;

/** What a placeholder stands for when nothing fills it: the Exchange management scope's suggested name. */
export const PLACEHOLDER_DEFAULTS: Readonly<Record<string, string>> = { scope: "SAF portal sender mailbox" };

const RUNBOOK = "docs/runbooks/onboard-instance.md";
const c = (run: string): Command => ({ run });
const apply = (run: string): Command => ({ run, changes: true });
/** A preview, then the same command with --apply. */
const previewThenApply = (run: string): Command[] => [c(run), apply(`${run} --apply`)];

const PROJECT_ADMIN: Text = { en: "Project Administrator of the platform project", cs: "Project Administrator platformního projektu" };
const GITHUB_OWNER: Text = {
  en: "an owner of the GitHub organisation, with the GitHub CLI's token (scopes repo, workflow and admin:org)",
  cs: "vlastník organizace na GitHubu, s tokenem GitHub CLI (oprávnění repo, workflow a admin:org)",
};
const OWNER_EACH: Text = { en: "Owner of each environment subscription", cs: "Owner každého předplatného prostředí" };
const SETUP_RUNBOOK = `${RUNBOOK}#11-the-initial-platform-configuration`;

/**
 * The setup step that adds an app environment (ADR-0082 section 3): open at any time, its own pull request, then the
 * commands a person with Owner runs; never part of the setup's one pull request (S01 to S05).
 */
export const APP_ENVIRONMENTS_STEP_ID = "S06";
/** The instance.yaml keys of S06's pull request: the environment's entry, its Front Door profile, the zones it may use. */
export const APP_ENVIRONMENT_KEYS = ["environments", "frontDoor.managed.profiles", "dns.zones"] as const;
const OWNER_NEW: Text = { en: "Owner of the new environment's subscription", cs: "Owner předplatného nového prostředí" };
const OWNER_HOST: Text = { en: "Owner of the host environment's subscription", cs: "Owner předplatného hostitelského prostředí" };
const HOST_BOOTSTRAP_AGAIN: Text = {
  en: "Bootstrap the portal host again, for the new environment's Entra records group",
  cs: "Spusť znovu bootstrap hostitelského prostředí kvůli skupině záznamů Entra nového prostředí",
};

/** What to do in a setup step S02 to S05: the portal's wizard, or the same edit by hand. */
function setupAction(id: string): Text {
  return {
    en: `in the portal: Settings > Platform setup, step ${id}: keep the values (confirm), change them or skip the step; or by hand: the step's keys and ${id} in setup.confirmed or setup.skipped, in the setup's one pull request (S01 to S05)`,
    cs: `v portálu: Nastavení > Nastavení platformy, krok ${id}: hodnoty ponech (potvrď), změň je, nebo krok přeskoč; nebo ručně: klíče kroku a ${id} v setup.confirmed nebo setup.skipped, v jednom pull requestu nastavení (kroky S01 až S05)`,
  };
}

const PLAN_STEPS: Step[] = [
  // --- runbook step 1: decide ----------------------------------------------------------------------
  {
    id: "B01",
    phase: "base",
    title: { en: "Write the decisions into instance.yaml and validate it", cs: "Zapiš rozhodnutí do instance.yaml a ověř ho" },
    actor: "platformTeam",
    action: {
      en: "decide each environment's names in Azure and write them out: the platform environment (no network mode, named platform) and every environment with apps get azureNames { convention: role, token: ... } with the token written out, because a name in Azure never changes; choose naming.prefix too, none of the words that Azure names already contain, such as the short name of the company (ADR-0084)",
      cs: "rozhodni, jak se jmenují prostředky každého prostředí v Azure, a zapiš to výslovně: platformní prostředí (bez síťového režimu, jmenuje se platform) i každé prostředí s aplikacemi dostane azureNames { convention: role, token: ... } s výslovně zapsaným tokenem, protože název v Azure se nikdy nemění; vyber i naming.prefix, který není žádným ze slov, jež názvy v Azure už obsahují, třeba zkratku názvu firmy (ADR-0084)",
    },
    commands: [c("platform validate instance instance.yaml")],
    gates: [],
    runbook: `${RUNBOOK}#1-decide`,
    dependsOn: [],
    done: "instance-valid",
  },
  {
    id: "B02",
    phase: "base",
    title: {
      en: "Get the security team's written decision on the network variant",
      cs: "Získej od bezpečnostního týmu písemné rozhodnutí o variantě sítě",
    },
    actor: "securityTeam",
    action: {
      en: "show them the residual risk of the managed variant (docs/architecture/data-services.md, network access by variant) and record their decision; vnet needs address space instead (B05)",
      cs: "ukaž jim zbytkové riziko varianty managed (docs/architecture/data-services.md, network access by variant) a zapiš jejich rozhodnutí; vnet místo toho potřebuje adresní prostor (B05)",
    },
    commands: [],
    gates: [],
    onlyWhen: "managedNetwork",
    runbook: `${RUNBOOK}#1-decide`,
    dependsOn: ["B01"],
    done: "confirmed",
  },
  // --- runbook step 2: customer prerequisites ------------------------------------------------------
  {
    id: "B03",
    phase: "base",
    title: { en: "Run the read-only preflight and clear what blocks", cs: "Spusť kontrolu předpokladů (jen čte) a odstraň, co blokuje" },
    actor: "platformTeam",
    needs: { en: "Reader on each environment subscription", cs: "Reader na každém předplatném prostředí" },
    commands: [c("instance.sh preflight")],
    gates: [],
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B01"],
    done: "login",
  },
  {
    id: "B04",
    phase: "base",
    title: { en: "Register the resource providers in each environment subscription", cs: "Zaregistruj poskytovatele prostředků v každém předplatném prostředí" },
    actor: "subscriptionOwners",
    needs: { en: "Contributor or Owner on each environment subscription", cs: "Contributor nebo Owner na každém předplatném prostředí" },
    commands: previewThenApply("instance.sh providers"),
    gates: [],
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B03"],
    done: "providers",
  },
  {
    id: "B43",
    phase: "base",
    title: {
      en: "Recommended: a subscription of its own for the platform's identities; or the accepted shared one (the written acceptance recorded)",
      cs: "Doporučeno: vlastní předplatné pro identity platformy; nebo přijaté sdílené (zapsané písemné přijetí rizika)",
    },
    actor: "platformTeam",
    needs: { en: "Reader on each environment subscription", cs: "Reader na každém předplatném prostředí" },
    action: {
      en: "read the end of instance.sh status: per environment subscription, who can attach the platform's identities to a resource of their own, give themselves roles or delete the identities group's lock (ADR-0087); a subscription of its own for each environment is recommended; where the instance chooses one that other services' resource groups share, the person accountable for the instance accepts in writing who that is, recorded in instance.yaml identities.sharedSubscriptions (a pull request); status only, no step waits for it",
      cs: "přečti konec výstupu instance.sh status: pro každé předplatné prostředí, kdo může připojit identity platformy ke svému prostředku, dát si role nebo smazat zámek skupiny identit (ADR-0087); doporučené je vlastní předplatné pro každé prostředí; když instance zvolí předplatné, které sdílejí skupiny prostředků jiných služeb, ten, kdo za instanci odpovídá, písemně přijme, kdo to je, a zapíše se to do instance.yaml identities.sharedSubscriptions (pull request); jen stav, žádný krok na to nečeká",
    },
    commands: [],
    gates: [],
    runbook: `${RUNBOOK}#who-else-can-use-the-platform-identities`,
    dependsOn: ["B03"],
    done: "identities-subscription",
    instanceYaml: ["identities.sharedSubscriptions"],
  },
  {
    id: "B05",
    phase: "base",
    title: {
      en: "Get the network team's approval of the address space, and of the hub connection for hybrid environments",
      cs: "Získej od síťového týmu schválení adresního prostoru a u hybridních prostředí i připojení k hubu",
    },
    actor: "networkTeam",
    action: {
      en: "send them the request (for an externalHybrid environment, the text this command prints) and record their approval references in instance.yaml",
      cs: "pošli jim žádost (pro prostředí externalHybrid text, který vypíše tento příkaz) a jejich čísla schválení zapiš do instance.yaml",
    },
    commands: [c("platform network request --config-dir . --env <env>")],
    gates: [],
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B01"],
    done: "network-approvals",
    instanceYaml: ["portal.network.approvalReference", "environments[].networkModes.externalHybrid.egressBaseline"],
  },
  {
    id: "B06",
    phase: "base",
    title: {
      en: "Ask the identity team for the Graph consent, the portal's consent and the Entra groups",
      cs: "Požádej tým identit o souhlas pro Graph, souhlas pro portál a skupiny v Entra ID",
    },
    actor: "identityTeam",
    action: {
      en: "send the request: the Entra provisioning identity's Graph permissions (B16), the portal's delegated permissions (B28), the groups of platformAdmins and approvals.platformTeam",
      cs: "pošli žádost: oprávnění Graph pro identitu provisioningu v Entra (B16), delegovaná oprávnění portálu (B28), skupiny platformAdmins a approvals.platformTeam",
    },
    commands: [],
    gates: [],
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B01"],
    done: "confirmed",
  },
  {
    id: "B07",
    provider: "azureDevOps",
    twin: "B33",
    phase: "base",
    title: {
      en: "Ask the Azure DevOps organisation admins for the organisation settings and the right to create projects",
      cs: "Požádej správce organizace Azure DevOps o nastavení organizace a právo zakládat projekty",
    },
    actor: "adoAdmins",
    action: {
      en: "send the request: Create new projects for you, the organisation settings, Microsoft-hosted parallelism, classic pipelines off",
      cs: "pošli žádost: právo Create new projects pro tebe, nastavení organizace, paralelní běhy Microsoft-hosted, klasické pipeline vypnout",
    },
    commands: [],
    gates: [],
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B01"],
    done: "confirmed",
  },
  {
    id: "B08",
    phase: "base",
    title: { en: "Create the Azure DNS zones and have them delegated", cs: "Vytvoř zóny Azure DNS a nech je delegovat" },
    actor: "dnsTeam",
    needs: { en: "Contributor on each zone's resource group", cs: "Contributor na skupině prostředků každé zóny" },
    commands: previewThenApply("instance.sh dns"),
    gates: [],
    onlyWhen: "azureDnsZones",
    runbook: `${RUNBOOK}#2-customer-prerequisites`,
    dependsOn: ["B03"],
    done: "dns-zones",
  },
  // --- runbook step 3: the repositories ------------------------------------------------------------
  {
    id: "B09",
    provider: "azureDevOps",
    twin: "B34",
    phase: "base",
    title: { en: "Create the Azure DevOps projects", cs: "Založ projekty v Azure DevOps" },
    actor: "platformTeam",
    needs: { en: "Create new projects in the Azure DevOps organisation", cs: "oprávnění Create new projects v organizaci Azure DevOps" },
    commands: previewThenApply("instance.sh ado projects"),
    gates: [],
    runbook: `${RUNBOOK}#3-the-repositories`,
    dependsOn: ["B07"],
    done: "ado-projects",
    waitsOn: "adoAdmins",
  },
  {
    id: "B10",
    provider: "azureDevOps",
    twin: "B36",
    phase: "base",
    title: { en: "Create platform-config with its first commit", cs: "Založ repozitář platform-config s prvním commitem" },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: [c("platform validate instance instance.yaml"), ...previewThenApply("instance.sh ado config")],
    gates: [],
    runbook: `${RUNBOOK}#3-the-repositories`,
    dependsOn: ["B09"],
    done: "ado-config",
  },
  {
    id: "B11",
    provider: "azureDevOps",
    twin: "B35",
    phase: "base",
    title: { en: "Take the pinned core release into the platform project's core", cs: "Převezmi připnutou verzi core do repozitáře core platformního projektu" },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: previewThenApply("instance.sh core"),
    gates: [],
    runbook: `${RUNBOOK}#3-the-repositories`,
    dependsOn: ["B09"],
    done: "core-tag",
  },
  // --- runbook step 3 on GitHub (ADR-0081 section 10): the organisation's objects ---------------------
  {
    id: "B33",
    phase: "base",
    provider: "github",
    title: {
      en: "Read the GitHub organisation's settings and define the property saf-instance",
      cs: "Přečti nastavení organizace na GitHubu a nadefinuj vlastnost saf-instance",
    },
    actor: "platformTeam",
    needs: GITHUB_OWNER,
    action: {
      en: "read the plan's rows: with the members' base permission at admin the row is blocked, because every member then administers the instance's repositories and could change the rulesets and the environments of platform-config and so reach the provisioning identity's token; an owner lowers it to read in the organisation's Member privileges and runs the phase again (the phase environments stops on it too); at write the row is a warning (a new tag in <prefix>-core is still created only by an owner); the instance never changes it",
      cs: "přečti řádky plánu: se základním oprávněním členů admin je řádek blocked, protože každý člen pak spravuje repozitáře instance a mohl by změnit rulesety a prostředí v platform-config, a tak získat token provisioning identity; vlastník ho sníží na read v Member privileges organizace a spustí fázi znovu (fáze environments se na něm také zastaví); při write je řádek jen varování (nový tag v <prefix>-core přesto vytvoří jen vlastník); instance ho nikdy nemění",
    },
    commands: previewThenApply("instance.sh github organization"),
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B01"],
    done: "github-organization",
    waitsOn: "githubOwners",
  },
  {
    id: "B34",
    phase: "base",
    provider: "github",
    title: { en: "Create the platform team and add its people", cs: "Založ platformní tým a přidej do něj lidi" },
    actor: "platformTeam",
    needs: GITHUB_OWNER,
    action: {
      en: "with people manual, add the platform team's people to <prefix>-platform on GitHub: at least two, because a change needs a reviewer other than its author, unless approvals.allowSelfApproval is true (an instance one person runs alone), where one member is enough because the team's members may merge pull requests without a review; with teamSync or emu, link the team to approvals.platformTeam in its settings",
      cs: "s people manual přidej lidi platformního týmu do <prefix>-platform na GitHubu: aspoň dva, protože změnu musí schválit někdo jiný než její autor, kromě případu approvals.allowSelfApproval true (instance, kterou provozuje jeden člověk sám), kde stačí jeden člen, protože členové týmu smějí pull requesty sloučit bez schválení; s teamSync nebo emu propoj tým s approvals.platformTeam v jeho nastavení",
    },
    commands: previewThenApply("instance.sh github teams"),
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B33"],
    done: "github-teams",
  },
  {
    id: "B35",
    phase: "base",
    provider: "github",
    title: { en: "Take the pinned core release into the organisation's copy of core", cs: "Převezmi připnutou verzi core do kopie core v organizaci" },
    actor: "platformTeam",
    needs: GITHUB_OWNER,
    action: {
      en: "before the push the phase makes two rulesets on every tag, <prefix>-core-tags (nobody updates, deletes or force-pushes a tag) and <prefix>-core-tag-creation (only an organisation owner creates one); nothing is pushed unless both are in place and GitHub stored them as sent; the run warns about a tag of <prefix>-core that the releases repository lacks or has at another commit (find out who made it, run no workflow on it); an existing instance gets the second ruleset with one create row and the first widened to every tag with one update row",
      cs: "před nahráním fáze vytvoří dva rulesety na každý tag, <prefix>-core-tags (nikdo tag nepřepíše, nesmaže ani nepřesune vynuceným pushem) a <prefix>-core-tag-creation (nový tag smí vytvořit jen vlastník organizace); nic se nenahraje, dokud nejsou oba na místě a GitHub je neuložil tak, jak je dostal; běh upozorní na tag v <prefix>-core, který repozitář s vydáními nemá nebo má na jiném commitu (zjisti, kdo ho vytvořil, a nespouštěj na něm žádný workflow); existující instance dostane druhý ruleset jedním řádkem create a první rozšířený na každý tag jedním řádkem update",
    },
    commands: previewThenApply("instance.sh core"),
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B34"],
    done: "github-core",
  },
  {
    id: "B36",
    phase: "base",
    provider: "github",
    title: { en: "Create platform-config with instance.yaml and its rulesets", cs: "Založ platform-config s instance.yaml a jeho rulesety" },
    actor: "platformTeam",
    needs: GITHUB_OWNER,
    commands: [c("platform validate instance instance.yaml"), ...previewThenApply("instance.sh github config")],
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B34"],
    done: "github-config",
  },
  // --- runbook step 4: identities ------------------------------------------------------------------
  {
    id: "B12",
    phase: "base",
    title: { en: "Bootstrap the portal host environment (pass 1)", cs: "Spusť bootstrap hostitelského prostředí portálu (1. průchod)" },
    actor: "platformTeam",
    needs: { en: "Owner of the host environment's subscription", cs: "Owner předplatného hostitelského prostředí" },
    commands: previewThenApply("instance.sh bootstrap <host>"),
    gates: [],
    runbook: `${RUNBOOK}#4-identities-azure-side`,
    dependsOn: ["B04"],
    githubDependsOn: ["B36"],
    done: "bootstrap-host",
  },
  {
    id: "B13",
    phase: "base",
    title: { en: "Bootstrap every other environment (pass 1)", cs: "Spusť bootstrap každého dalšího prostředí (1. průchod)" },
    actor: "platformTeam",
    needs: OWNER_EACH,
    commands: previewThenApply("instance.sh bootstrap <env>"),
    gates: [],
    forEach: "otherEnvironment",
    onlyWhen: "severalEnvironments",
    runbook: `${RUNBOOK}#4-identities-azure-side`,
    dependsOn: ["B12"],
    githubDependsOn: ["B36"],
    done: "bootstrap-others",
  },
  {
    id: "B37",
    phase: "base",
    provider: "github",
    title: {
      en: "Create the platform's environments in platform-config, with each environment's provisioning identity",
      cs: "Založ prostředí platformy v platform-config, s identitou pro provisioning každého prostředí",
    },
    actor: "platformTeam",
    needs: GITHUB_OWNER,
    commands: previewThenApply("instance.sh github environments"),
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B36", "B12", "B13"],
    done: "github-environments",
  },
  {
    id: "B14",
    phase: "base",
    title: {
      en: "Give the provisioning identities DNS Zone Contributor on their Azure DNS zones (custom domains behind Front Door)",
      cs: "Dej identitám provisioningu roli DNS Zone Contributor na jejich zónách Azure DNS (vlastní domény za Front Door)",
    },
    actor: "dnsTeam",
    needs: { en: "Owner or User Access Administrator on the zones", cs: "Owner nebo User Access Administrator na zónách" },
    commands: [c("instance.sh dns")],
    gates: [],
    onlyWhen: "azureDnsZones",
    runbook: `${RUNBOOK}#9-email-dns-and-front-door`,
    dependsOn: ["B08", "B12", "B13"],
    done: "dns-roles",
  },
  {
    id: "B15",
    phase: "base",
    title: { en: "Put the identities' principal IDs into instance.yaml", cs: "Zapiš ID identit do instance.yaml" },
    actor: "platformTeam",
    commands: previewThenApply("instance.sh sync"),
    gates: ["pullRequest"],
    runbook: `${RUNBOOK}#4-identities-azure-side`,
    dependsOn: ["B10", "B12"],
    done: "instance-principals",
    instanceYaml: ["identities.entraProvisioningPrincipalId", "portal.identityPrincipalId"],
  },
  {
    id: "B16",
    phase: "base",
    title: {
      en: "Grant the Entra provisioning identity its Microsoft Graph permissions",
      cs: "Přiděl identitě pro provisioning v Entra její oprávnění v Microsoft Graph",
    },
    actor: "identityTeam",
    needs: { en: "Privileged Role Administrator or Global Administrator", cs: "Privileged Role Administrator nebo Global Administrator" },
    commands: previewThenApply("instance.sh entra-permissions"),
    gates: ["adminConsent"],
    runbook: `${RUNBOOK}#4-identities-azure-side`,
    dependsOn: ["B06", "B12"],
    done: "deployment-entra-permissions",
  },
  // --- runbook step 4 on GitHub: the Apps, their keys and signers (ADR-0081 sections 6 and 10) --------
  {
    id: "B38",
    phase: "base",
    provider: "github",
    title: {
      en: "Create the two GitHub Apps, their keys straight into the host's vault",
      cs: "Vytvoř obě aplikace GitHub, jejich klíče rovnou do trezoru hostitelského prostředí",
    },
    actor: "platformTeam",
    needs: {
      en: "Owner of the host environment's subscription and an owner of the GitHub organisation",
      cs: "Owner předplatného hostitelského prostředí a vlastník organizace na GitHubu",
    },
    action: {
      en: "on the page the command prints, click Create for both Apps (<prefix>-{organisation}-automation and <prefix>-{organisation}-portal), then Install for the portal App only, on <prefix>-platform-config (Only select repositories); don't install the automation App, and never on <prefix>-platform-config or <prefix>-core (ADR-0086); then commit instance.yaml (scm.github.apps) through a pull request",
      cs: "na stránce, kterou příkaz vypíše, klikni u obou aplikací (<prefix>-{organizace}-automation a <prefix>-{organizace}-portal) na Create, pak jen u portálové na Install, do <prefix>-platform-config (Only select repositories); automatizační aplikaci neinstaluj, a nikdy ne do <prefix>-platform-config ani <prefix>-core (ADR-0086); pak instance.yaml (scm.github.apps) zapiš pull requestem",
    },
    commands: previewThenApply("instance.sh github-apps"),
    gates: ["pullRequest"],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B12", "B36"],
    done: "github-apps",
    instanceYaml: ["scm.github.apps"],
  },
  {
    id: "B39",
    phase: "base",
    provider: "github",
    title: { en: "Give each App key its one signer (the host's bootstrap again)", cs: "Dej každému klíči aplikace jeho jediného podepisovatele (znovu bootstrap hostitelského prostředí)" },
    actor: "platformTeam",
    needs: { en: "Owner of the host environment's subscription", cs: "Owner předplatného hostitelského prostředí" },
    commands: [c("instance.sh bootstrap <host>"), apply("instance.sh bootstrap <host> --apply --remove-lock")],
    gates: [],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B38"],
    done: "github-signers",
  },
  {
    id: "B17",
    provider: "azureDevOps",
    phase: "base",
    title: {
      en: "Add the portal identity, and the automation identity, to the Azure DevOps organisation",
      cs: "Přidej identitu portálu a identitu automatizace do organizace Azure DevOps",
    },
    actor: "adoAdmins",
    action: {
      en: "Organization settings > Users > Add users: `id-<prefix>-portal` with Basic (and `id-<prefix>-ado-automation`, unless whoever runs B22 may add users)",
      cs: "Organization settings > Users > Add users: `id-<prefix>-portal` s Basic (a `id-<prefix>-ado-automation`, pokud ten, kdo spouští B22, nesmí přidávat uživatele)",
    },
    needs: { en: "organisation administrator in Azure DevOps", cs: "správce organizace v Azure DevOps" },
    commands: [],
    gates: [],
    runbook: `${RUNBOOK}#4-identities-azure-side`,
    dependsOn: ["B12"],
    done: "confirmed",
  },
  // --- runbook step 5: service connections, then bootstrap pass 2 ---------------------------------
  {
    id: "B18",
    provider: "azureDevOps",
    phase: "base",
    title: {
      en: "Create the service connections and the platform environments in Azure DevOps",
      cs: "Vytvoř v Azure DevOps servisní připojení a platformní prostředí",
    },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: previewThenApply("instance.sh ado connections"),
    gates: [],
    runbook: `${RUNBOOK}#5-service-connections-then-bootstrap-pass-2`,
    dependsOn: ["B10", "B11", "B12", "B13"],
    done: "ado-connections",
  },
  {
    id: "B19",
    provider: "azureDevOps",
    phase: "base",
    title: { en: "Bootstrap pass 2 in every environment, the portal host first", cs: "Spusť 2. průchod bootstrapu ve všech prostředích, hostitelské první" },
    actor: "platformTeam",
    needs: OWNER_EACH,
    commands: [c("instance.sh bootstrap <env> --pass 2"), apply("instance.sh bootstrap <env> --pass 2 --apply --remove-lock")],
    gates: [],
    forEach: "environment",
    runbook: `${RUNBOOK}#5-service-connections-then-bootstrap-pass-2`,
    dependsOn: ["B18"],
    done: "bootstrap-federation",
  },
  // --- runbook step 6: roles, pipelines, grants, policies ------------------------------------------
  {
    id: "B20",
    phase: "base",
    title: { en: "Deploy the custom roles", cs: "Nasaď vlastní role" },
    actor: "platformTeam",
    needs: { en: "Owner or User Access Administrator on every environment subscription", cs: "Owner nebo User Access Administrator na každém předplatném prostředí" },
    commands: previewThenApply("instance.sh roles"),
    gates: [],
    runbook: `${RUNBOOK}#6-roles-pipelines-grants-policies`,
    dependsOn: ["B04"],
    done: "deployment-roles",
  },
  {
    id: "B21",
    provider: "azureDevOps",
    phase: "base",
    title: { en: "Register the platform pipelines", cs: "Zaregistruj platformní pipeline" },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: previewThenApply("instance.sh ado pipeline"),
    gates: [],
    runbook: `${RUNBOOK}#6-roles-pipelines-grants-policies`,
    dependsOn: ["B18"],
    done: "ado-pipeline",
  },
  {
    id: "B22",
    provider: "azureDevOps",
    twin: "B39",
    phase: "base",
    title: {
      en: "Grant the automation and portal identities their Azure DevOps rights",
      cs: "Přiděl identitě automatizace a identitě portálu práva v Azure DevOps",
    },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: previewThenApply("instance.sh ado grants"),
    gates: [],
    runbook: `${RUNBOOK}#6-roles-pipelines-grants-policies`,
    dependsOn: ["B17", "B21"],
    done: "ado-grants",
    waitsOn: "adoAdmins",
  },
  {
    id: "B23",
    provider: "azureDevOps",
    phase: "base",
    title: { en: "Protect platform-config's default branch with branch policies", cs: "Ochraň výchozí větev platform-config zásadami větve" },
    actor: "platformTeam",
    needs: { en: "Edit policies on platform-config", cs: "oprávnění Edit policies na platform-config" },
    commands: previewThenApply("instance.sh ado policies"),
    gates: [],
    runbook: `${RUNBOOK}#6-roles-pipelines-grants-policies`,
    dependsOn: ["B21"],
    done: "ado-policies",
  },
  {
    id: "B24",
    provider: "azureDevOps",
    phase: "base",
    title: {
      en: "Let the reviewed pull request approve Entra changes: the connections and pipelines again",
      cs: "Ať změny v Entra schvaluje zkontrolovaný pull request: znovu připojení a pipeline",
    },
    actor: "platformTeam",
    needs: PROJECT_ADMIN,
    commands: [...previewThenApply("instance.sh ado connections"), ...previewThenApply("instance.sh ado pipeline")],
    gates: [],
    onlyWhen: "entraChangesPullRequest",
    runbook: `${RUNBOOK}#6-roles-pipelines-grants-policies`,
    dependsOn: ["B23"],
    done: "entra-pull-request",
  },
  // --- runbook step 7: the platform environments ---------------------------------------------------
  {
    id: "B25",
    provider: "azureDevOps",
    twin: "B40",
    phase: "base",
    title: {
      en: "Run each environment's platform pipeline, the portal host first, and approve it",
      cs: "Spusť platformní pipeline každého prostředí, hostitelské první, a schval ji",
    },
    actor: "platformTeam",
    action: {
      en: "run the pipeline `\\platform\\<pipeline-env>` on the default branch and approve its run on `<platform-env>`, the portal host first; a second run must say up-to-date",
      cs: "spusť pipeline `\\platform\\<pipeline-env>` na výchozí větvi a schval její běh na `<platform-env>`, hostitelské prostředí první; druhý běh musí říct up-to-date",
    },
    needs: { en: "an approver of <platform-env>, from approvals.platformTeam", cs: "schvalovatel <platform-env>, z approvals.platformTeam" },
    commands: [],
    pipeline: "\\platform\\<pipeline-env>",
    gates: ["pipelineApproval"],
    forEach: "environment",
    runbook: `${RUNBOOK}#7-the-platform-environments`,
    dependsOn: ["B02", "B05", "B15", "B19", "B20", "B21"],
    done: "deployment-platform",
  },
  {
    id: "B40",
    provider: "github",
    phase: "base",
    title: {
      en: "Run each environment's platform workflow, the portal host first, and approve its deploy",
      cs: "Spusť platformní workflow každého prostředí, hostitelské první, a schval jeho nasazení",
    },
    actor: "platformTeam",
    action: {
      en: "in <prefix>-platform-config, Actions > <platform-env> > Run workflow on the default branch (a merge that changes its inputs starts it too), then approve its deploy job on <platform-env>, the portal host first; a second run ends after the plan",
      cs: "v <prefix>-platform-config Actions > <platform-env> > Run workflow na výchozí větvi (spustí ho i merge, který změní jeho vstupy), pak schval jeho job deploy na <platform-env>, hostitelské prostředí první; druhý běh skončí po plánu",
    },
    needs: { en: "an approver of <platform-env>: a member of <prefix>-platform", cs: "schvalovatel <platform-env>: člen <prefix>-platform" },
    commands: [],
    pipeline: ".github/workflows/<platform-env>.yml",
    gates: ["pipelineApproval"],
    forEach: "environment",
    runbook: `${RUNBOOK}#github-instances`,
    // B39 (and so B38): with portal.clientId set the host's run is the portal's pass 2, whose inputs need the portal
    // App's client ID, and the portal signs that App's JWT with its key.
    dependsOn: ["B02", "B05", "B15", "B20", "B37", "B39"],
    done: "deployment-platform",
  },
  {
    id: "B26",
    phase: "base",
    title: { en: "Deploy the Entra audit alert on the Entra provisioning identity", cs: "Nasaď auditní upozornění na identitu pro provisioning v Entra" },
    actor: "identityTeam",
    needs: { en: "Contributor on the workspace's resource group, with the platform team", cs: "Contributor na skupině prostředků pracovního prostoru, spolu s platformním týmem" },
    commands: previewThenApply("instance.sh audit-alert --action-group <the identity team's action group>"),
    gates: [],
    runbook: `${RUNBOOK}#7-the-platform-environments`,
    dependsOn: ["B16", "B25"],
    done: "deployment-audit-alert",
  },
  // --- runbook step 8: the portal ------------------------------------------------------------------
  {
    id: "B27",
    provider: "azureDevOps",
    twin: "B41",
    phase: "base",
    title: {
      en: "Run the host's platform pipeline again: the portal's first pass, for its Container App's address",
      cs: "Spusť platformní pipeline hostitelského prostředí znovu: první průchod portálu kvůli adrese jeho Container App",
    },
    actor: "platformTeam",
    action: {
      en: "run the pipeline `\\platform\\<pipeline-host>` again and approve the portal's pass 1",
      cs: "spusť pipeline `\\platform\\<pipeline-host>` znovu a schval první průchod portálu",
    },
    needs: { en: "an approver of <platform-host>", cs: "schvalovatel <platform-host>" },
    commands: [],
    pipeline: "\\platform\\<pipeline-host>",
    gates: ["pipelineApproval"],
    runbook: `${RUNBOOK}#8-the-portal`,
    dependsOn: ["B25"],
    onlyWhen: "portalWithoutHostName",
    done: "deployment-portal",
  },
  {
    id: "B41",
    provider: "github",
    phase: "base",
    title: {
      en: "Run the host's platform workflow again: the portal's first pass, for its Container App's address",
      cs: "Spusť platformní workflow hostitelského prostředí znovu: první průchod portálu kvůli adrese jeho Container App",
    },
    actor: "platformTeam",
    action: {
      en: "run the workflow <platform-host> again and approve the portal's pass 1 on <platform-host>",
      cs: "spusť workflow <platform-host> znovu a schval první průchod portálu na <platform-host>",
    },
    needs: { en: "an approver of <platform-host>", cs: "schvalovatel <platform-host>" },
    commands: [],
    pipeline: ".github/workflows/<platform-host>.yml",
    gates: ["pipelineApproval"],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B40"],
    onlyWhen: "portalWithoutHostName",
    done: "deployment-portal",
  },
  {
    id: "B28",
    phase: "base",
    title: { en: "Register the portal in Entra ID (the tenant's admin consent)", cs: "Zaregistruj portál v Entra ID (souhlas správce za tenant)" },
    actor: "identityTeam",
    needs: { en: "Cloud Application Administrator or Application Administrator", cs: "Cloud Application Administrator nebo Application Administrator" },
    commands: previewThenApply("instance.sh portal-registration"),
    gates: ["adminConsent"],
    runbook: `${RUNBOOK}#8-the-portal`,
    // With its own host name (ADR-0071) the redirect URI is known from instance.yaml: no portal deployment first.
    dependsOn: ["B06", "B12", "B27"],
    done: "deployment-portal-registration",
  },
  {
    id: "B29",
    phase: "base",
    title: { en: "Put portal.clientId, portal.cliClientId and portal.apiBaseUrl into instance.yaml", cs: "Zapiš portal.clientId, portal.cliClientId a portal.apiBaseUrl do instance.yaml" },
    actor: "platformTeam",
    commands: previewThenApply("instance.sh sync"),
    gates: ["pullRequest"],
    runbook: `${RUNBOOK}#8-the-portal`,
    dependsOn: ["B22", "B28"],
    done: "instance-portal",
    instanceYaml: ["portal.clientId", "portal.cliClientId", "portal.apiBaseUrl"],
  },
  {
    id: "B30",
    provider: "azureDevOps",
    twin: "B42",
    phase: "base",
    title: {
      en: "Approve the host's platform pipeline run that the merge starts: the portal itself",
      cs: "Schval běh platformní pipeline hostitelského prostředí, který merge spustí: samotný portál",
    },
    actor: "platformTeam",
    action: {
      en: "complete the pull request of B29; it starts `\\platform\\<pipeline-host>`: approve its run on `<platform-host>` (a new portal gets pass 1 and pass 2 in it)",
      cs: "dokonči pull request z B29; spustí `\\platform\\<pipeline-host>`: schval jeho běh na `<platform-host>` (nový portál v něm dostane první i druhý průchod)",
    },
    needs: { en: "an approver of <platform-host>", cs: "schvalovatel <platform-host>" },
    commands: [],
    pipeline: "\\platform\\<pipeline-host>",
    gates: ["pipelineApproval"],
    runbook: `${RUNBOOK}#8-the-portal`,
    dependsOn: ["B25", "B29"],
    done: "portal-app",
  },
  {
    id: "B42",
    provider: "github",
    phase: "base",
    title: {
      en: "Approve the host's platform workflow run that the merge starts: the portal itself",
      cs: "Schval běh platformního workflow hostitelského prostředí, který merge spustí: samotný portál",
    },
    actor: "platformTeam",
    action: {
      en: "merge the pull request of B29; it starts the workflow <platform-host>: approve its deploy job on <platform-host> (a new portal gets pass 1 and pass 2 in it)",
      cs: "slouč pull request z B29; spustí workflow <platform-host>: schval jeho job deploy na <platform-host> (nový portál v něm dostane první i druhý průchod)",
    },
    needs: { en: "an approver of <platform-host>", cs: "schvalovatel <platform-host>" },
    commands: [],
    pipeline: ".github/workflows/<platform-host>.yml",
    gates: ["pipelineApproval"],
    runbook: `${RUNBOOK}#github-instances`,
    dependsOn: ["B40", "B29"],
    done: "portal-app",
  },
  {
    id: "B31",
    phase: "base",
    title: { en: "Check that the portal answers at its address", cs: "Ověř, že portál odpovídá na své adrese" },
    actor: "platformTeam",
    commands: [c("curl --fail --silent --show-error <portal-url>/readyz")],
    gates: [],
    runbook: `${RUNBOOK}#8-the-portal`,
    dependsOn: ["B30"],
    done: "portal-ready",
  },
  // --- runbook step 10: the first app --------------------------------------------------------------
  {
    id: "B32",
    phase: "base",
    title: { en: "Request a first app in the portal and follow it to its deployments", cs: "Požádej v portálu o první aplikaci a sleduj ji až k nasazení" },
    actor: "platformTeam",
    action: {
      en: "in the portal: New app, a small one; then its pull request, the provisioning run and its first deployments",
      cs: "v portálu: Nová aplikace, nějaká malá; pak její pull request, běh provisioningu a první nasazení",
    },
    commands: [],
    gates: ["pullRequest", "pipelineApproval"],
    runbook: `${RUNBOOK}#10-the-first-app`,
    dependsOn: ["B31"],
    done: "first-app",
  },
  // --- setup: the portal's setup wizard, or an AI chat ---------------------------------------------
  {
    id: "S01",
    phase: "setup",
    title: { en: "The portal's email: a Microsoft 365 shared mailbox the portal sends as", cs: "E-maily portálu: sdílená schránka Microsoft 365, ze které portál posílá" },
    actor: "platformTeam",
    commands: [],
    gates: ["pullRequest"],
    runbook: "docs/runbooks/portal-email.md#steps",
    dependsOn: ["B31"],
    done: "email-setting",
    instanceYaml: ["notifications.email"],
    tasks: [
      {
        title: {
          en: "Exchange: the sender mailbox, and the portal identity's right to send as it (RBAC for Applications)",
          cs: "Exchange: schránka odesílatele a právo identity portálu odesílat za ni (RBAC for Applications)",
        },
        actor: "exchangeAdmins",
        commands: [
          apply('New-Mailbox -Shared -Name "SAF portal" -PrimarySmtpAddress <sender>'),
          apply('New-ServicePrincipal -AppId <portal-client-id> -ObjectId <portal-object-id> -DisplayName "SAF portal (id-<prefix>-portal)"'),
          apply("New-ManagementScope -Name \"<scope>\" -RecipientRestrictionFilter \"PrimarySmtpAddress -eq '<sender>'\""),
          apply('New-ManagementRoleAssignment -App <portal-client-id> -Role "Application Mail.Send" -CustomResourceScope "<scope>"'),
          c("Test-ServicePrincipalAuthorization -Identity <portal-client-id> -Resource <sender>"),
        ],
        gates: [],
      },
      {
        title: {
          en: "notifications.email in instance.yaml, in the setup's one pull request with S02 to S05 (it doesn't wait for Exchange): Settings > Platform setup (or Settings > Notifications) in the portal, or the same edit by hand",
          cs: "notifications.email v instance.yaml, v jednom pull requestu nastavení spolu s kroky S02 až S05 (na Exchange nečeká): v portálu Nastavení > Nastavení platformy (nebo Nastavení > Notifikace), nebo stejná úprava ručně",
        },
        actor: "platformTeam",
        commands: [c("platform validate instance instance.yaml")],
        gates: ["pullRequest"],
        instanceYaml: ["notifications.email"],
      },
      {
        title: {
          en: "After the merge, send the test mail; only it waits for Exchange (30 minutes to 2 hours after its commands): Settings > Platform setup, or Settings > Notifications > Send a test email",
          cs: "Po merge pošli testovací e-mail; jen ten čeká na Exchange (30 minut až 2 hodiny po jeho příkazech): Nastavení > Nastavení platformy, nebo Nastavení > Notifikace > Poslat testovací e-mail",
        },
        actor: "platformTeam",
        commands: [],
        gates: [],
      },
    ],
    settings: [{ id: "email", section: "notify", title: { en: "How the portal sends email", cs: "Jak portál posílá e-maily" }, keys: ["notifications.email"] }],
  },
  // S02 to S05 (ADR-0073): confirmed as they are, changed, or skipped; one pull request at the end, the email of S01
  // included, which also records the decisions in instance.yaml setup.confirmed and setup.skipped.
  {
    id: "S02",
    phase: "setup",
    title: { en: "Basics and look: the portal's name, languages, currency, logo and colour", cs: "Základy a vzhled: název portálu, jazyky, měna, logo a barva" },
    actor: "platformTeam",
    action: setupAction("S02"),
    commands: [],
    gates: ["pullRequest"],
    runbook: SETUP_RUNBOOK,
    dependsOn: ["B31"],
    done: "setup-step",
    skippable: true,
    settings: [
      { id: "general", section: "general", title: { en: "Name, language and currency", cs: "Název, jazyk a měna" }, keys: ["productName", "locale.defaultLanguage", "locale.languages", "locale.currency"] },
      { id: "branding", section: "general", title: { en: "Logo and brand colour", cs: "Logo a barva značky" }, keys: ["branding.logoUrl", "branding.primaryColor"] },
    ],
  },
  {
    id: "S03",
    phase: "setup",
    title: {
      en: "People and approvals: the platform admins, the platform team (who approves production), how Entra changes are approved",
      cs: "Lidé a schvalování: správci platformy, platformní tým (schvaluje produkci), jak se schvalují změny v Entra",
    },
    actor: "platformTeam",
    action: setupAction("S03"),
    commands: [],
    gates: ["pullRequest"],
    runbook: SETUP_RUNBOOK,
    dependsOn: ["B31"],
    done: "setup-step",
    skippable: true,
    settings: [
      { id: "admins", section: "access", title: { en: "Who manages the platform", cs: "Kdo spravuje platformu" }, keys: ["platformAdmins", "approvals.platformTeam"] },
      { id: "approvals", section: "access", title: { en: "Approvals", cs: "Schvalování" }, keys: ["approvals.entraChanges", "approvals.allowSelfApproval"] },
    ],
  },
  {
    id: "S04",
    phase: "setup",
    title: {
      en: "Operations: the maintenance window, old app images, audit log and monitoring",
      cs: "Provoz: okno údržby, staré obrazy aplikací, auditní záznam a monitorování",
    },
    actor: "platformTeam",
    action: setupAction("S04"),
    commands: [],
    gates: ["pullRequest"],
    runbook: SETUP_RUNBOOK,
    dependsOn: ["B31"],
    done: "setup-step",
    skippable: true,
    settings: [
      { id: "maintenanceWindow", section: "maintenance", title: { en: "When the platform does its maintenance", cs: "Kdy platforma dělá údržbu" }, keys: ["maintenance.window.days", "maintenance.window.start", "maintenance.window.hours"] },
      { id: "maintenanceChecks", section: "maintenance", title: { en: "Checks and upgrades", cs: "Kontroly a aktualizace" }, keys: ["maintenance.driftCheckDays", "maintenance.requiredUpgradeDays", "maintenance.upgrades"] },
      {
        id: "registryRetention",
        section: "maintenance",
        title: { en: "Old app images", cs: "Staré obrazy aplikací" },
        keys: ["maintenance.registryRetention.mode", "maintenance.registryRetention.days", "maintenance.registryRetention.keepLatest"],
      },
      { id: "audit", section: "security", title: { en: "Audit log", cs: "Auditní záznam" }, keys: ["observability.auditRetentionDays"] },
      { id: "monitoring", section: "notify", title: { en: "Monitoring", cs: "Monitorování" }, keys: ["observability.logRetentionDays", "observability.defaultAlerts"] },
    ],
  },
  {
    id: "S05",
    phase: "setup",
    title: {
      en: "What apps are offered: databases and their sizes, backups, the new-app wizard's basic mode, costs and budgets, lifecycle rules",
      cs: "Co se aplikacím nabízí: databáze a jejich velikosti, zálohy, základní režim průvodce novou aplikací, náklady a rozpočty, pravidla životního cyklu",
    },
    actor: "platformTeam",
    action: setupAction("S05"),
    commands: [],
    gates: ["pullRequest"],
    runbook: SETUP_RUNBOOK,
    dependsOn: ["B31"],
    done: "setup-step",
    skippable: true,
    settings: [
      { id: "engines", section: "data", title: { en: "What apps can store", cs: "Co si aplikace mohou ukládat" }, keys: ["data.postgres.enabled", "data.azureSql.enabled", "data.storage.enabled", "data.postgres.cpuCreditAlert"] },
      { id: "sizes", section: "data", title: { en: "Database sizes", cs: "Velikosti databází" }, keys: ["data.postgres.sizes", "data.azureSql.sizes"] },
      { id: "backups", section: "data", title: { en: "Database backups", cs: "Zálohy databází" }, keys: ["data.backup.retentionDaysProd", "data.backup.retentionDaysNonprod", "data.backup.geoRedundantProd"] },
      {
        id: "fileProtection",
        section: "data",
        title: { en: "File storage protection", cs: "Ochrana úložiště souborů" },
        keys: [
          "data.storage.protection.softDeleteDaysProd",
          "data.storage.protection.softDeleteDaysNonprod",
          "data.storage.protection.pointInTimeRestore",
          "data.storage.vaultedBackup.offeredInProd",
          "data.storage.vaultedBackup.retentionDays",
        ],
      },
      { id: "basicMode", section: "newApps", title: { en: "Basic mode of the new-app wizard", cs: "Základní režim průvodce novou aplikací" }, keys: ["newApps.basicMode.enabled"] },
      {
        id: "basicChoices",
        section: "newApps",
        title: { en: "What basic mode sets up", cs: "Co základní režim nastaví" },
        keys: [
          "newApps.basicMode.networkMode",
          "newApps.basicMode.stack",
          "newApps.basicMode.databaseEngine",
          "newApps.basicMode.databaseSize",
          "newApps.basicMode.storage",
          "newApps.basicMode.companyDomain",
        ],
      },
      { id: "capacity", section: "newApps", title: { en: "Default capacity", cs: "Výchozí výkon" }, keys: ["newApps.capacity.size", "newApps.capacity.maxReplicas"] },
      { id: "budgets", section: "costs", title: { en: "Budgets", cs: "Rozpočty" }, keys: ["budgets.mode", "budgets.defaultMonthlyAmount", "budgets.notifyAtPercent", "budgets.forecastNotifyAtPercent"] },
      { id: "costData", section: "costs", title: { en: "Cost data", cs: "Data o nákladech" }, keys: ["costs.enabled", "costs.costType"] },
      { id: "fx", section: "costs", title: { en: "Currency conversion", cs: "Převod měn" }, keys: ["costs.fx"] },
      {
        id: "lifecycle",
        section: "security",
        title: { en: "Lifecycle rules", cs: "Pravidla životního cyklu" },
        keys: ["lifecycle.maxBuildAgeDays", "lifecycle.criticalCveFixDays", "lifecycle.highCveFixDays", "lifecycle.recertificationMonths", "lifecycle.unusedAfterDaysWithoutRequests"],
      },
    ],
  },
  // S06 (ADR-0082 section 3): an app environment, at any time and in its own pull request. A person with Owner runs the
  // Tier-0 commands from a checkout of that pull request's branch; the portal shows each task's state from what it can
  // read with its own rights, and the person confirms the rest. Tasks with the same ID are one task on each provider.
  {
    id: APP_ENVIRONMENTS_STEP_ID,
    phase: "setup",
    title: {
      en: "App environments: where apps run, each added in its own pull request, with the commands a subscription Owner runs",
      cs: "Prostředí pro aplikace: kde aplikace běží; každé přidáš vlastním pull requestem, s příkazy, které spustí Owner předplatného",
    },
    actor: "platformTeam",
    action: {
      en: "in the portal: Settings > Platform setup, step S06 (at any time): the environment's entry in its own pull request, then the tasks below; or by hand: docs/runbooks/add-environment.md",
      cs: "v portálu: Nastavení > Nastavení platformy, krok S06 (kdykoli): záznam prostředí ve vlastním pull requestu, pak úkoly níže; nebo ručně: docs/runbooks/add-environment.md",
    },
    commands: [],
    gates: ["pullRequest", "pipelineApproval"],
    runbook: "docs/runbooks/add-environment.md#steps",
    dependsOn: ["B31"],
    done: "app-environment",
    instanceYaml: APP_ENVIRONMENT_KEYS,
    tasks: [
      {
        id: "entry",
        title: {
          en: "The environment's entry in its own pull request, with its Front Door profile and the DNS zones it may use: Settings > Platform setup, step S06, or the same edit by hand",
          cs: "Záznam prostředí ve vlastním pull requestu, s jeho profilem Front Door a zónami DNS, které smí používat: Nastavení > Nastavení platformy, krok S06, nebo stejná úprava ručně",
        },
        actor: "platformTeam",
        commands: [c("platform validate instance instance.yaml")],
        gates: ["pullRequest"],
        instanceYaml: APP_ENVIRONMENT_KEYS,
      },
      {
        id: "workflow",
        provider: "github",
        title: {
          en: "Push the environment's workflow file to the pull request's branch: the portal's App may not change workflow files",
          cs: "Pushni soubor workflow prostředí do větve pull requestu: aplikace portálu soubory workflow měnit nesmí",
        },
        actor: "platformTeam",
        commands: [
          c("git switch <branch>"),
          c("platform generate --config-dir ."),
          c("platform generate --config-dir . --check"),
          apply("git add .github/workflows/<platform-env>.yml"),
          apply('git commit -m "<platform-env>: its platform workflow"'),
          apply("git push"),
        ],
        gates: [],
      },
      {
        id: "network",
        onlyWhen: "hybridEnvironment",
        title: {
          en: "Send the network team the hub connection request of the new hybrid environment; record its egress baseline in Settings once they confirm",
          cs: "Pošli síťovému týmu žádost o připojení nového hybridního prostředí k hubu; jeho základní odchozí pravidla zapiš v Nastavení, až je potvrdí",
        },
        actor: "networkTeam",
        commands: [c("platform network request --config-dir . --env <env>")],
        gates: [],
      },
      {
        id: "providers",
        title: { en: "Register the resource providers in the new subscription", cs: "Zaregistruj poskytovatele prostředků v novém předplatném" },
        actor: "subscriptionOwners",
        needs: { en: "Contributor or Owner on the new environment's subscription", cs: "Contributor nebo Owner na předplatném nového prostředí" },
        commands: previewThenApply("instance.sh providers"),
        gates: [],
      },
      {
        id: "bootstrap",
        title: { en: "Bootstrap the new environment's subscription (pass 1)", cs: "Spusť bootstrap předplatného nového prostředí (1. průchod)" },
        actor: "subscriptionOwners",
        needs: OWNER_NEW,
        commands: previewThenApply("instance.sh bootstrap <env>"),
        gates: [],
      },
      {
        id: "roles",
        title: { en: "Deploy the custom roles again, with the new subscription as an assignable scope", cs: "Nasaď znovu vlastní role, s novým předplatným mezi obory přiřazení" },
        actor: "subscriptionOwners",
        needs: { en: "Owner or User Access Administrator on every environment subscription", cs: "Owner nebo User Access Administrator na každém předplatném prostředí" },
        commands: previewThenApply("instance.sh roles"),
        gates: [],
      },
      {
        // A GitHub instance's bootstrap has one pass (its federated credentials come with its workflows).
        id: "hostBootstrap",
        provider: "github",
        title: HOST_BOOTSTRAP_AGAIN,
        actor: "subscriptionOwners",
        needs: OWNER_HOST,
        commands: [c("instance.sh bootstrap <host>"), apply("instance.sh bootstrap <host> --apply --remove-lock")],
        gates: [],
      },
      {
        id: "dnsRole",
        onlyWhen: "azureDnsZone",
        title: {
          en: "Give the new environment's provisioning identity DNS Zone Contributor on each Azure DNS zone it may use",
          cs: "Dej identitě provisioningu nového prostředí roli DNS Zone Contributor na každé zóně Azure DNS, kterou smí používat",
        },
        actor: "dnsTeam",
        needs: { en: "Owner or User Access Administrator on the zones", cs: "Owner nebo User Access Administrator na zónách" },
        commands: [c("instance.sh dns")],
        gates: [],
      },
      {
        id: "githubEnvironments",
        provider: "github",
        title: {
          en: "Create the new environment's GitHub environments in platform-config, with its provisioning identity",
          cs: "Založ GitHub prostředí nového prostředí v platform-config, s jeho identitou pro provisioning",
        },
        actor: "platformTeam",
        needs: GITHUB_OWNER,
        commands: previewThenApply("instance.sh github environments"),
        gates: [],
      },
      {
        id: "adoConnections",
        provider: "azureDevOps",
        title: { en: "Create the new environment's service connection and its Azure DevOps environment", cs: "Vytvoř servisní připojení nového prostředí a jeho prostředí v Azure DevOps" },
        actor: "platformTeam",
        needs: PROJECT_ADMIN,
        commands: previewThenApply("instance.sh ado connections"),
        gates: [],
      },
      {
        id: "bootstrapPass2",
        provider: "azureDevOps",
        title: { en: "Bootstrap pass 2 in the new subscription, with its service connection's federation", cs: "Spusť 2. průchod bootstrapu v novém předplatném, s federací jeho servisního připojení" },
        actor: "subscriptionOwners",
        needs: OWNER_NEW,
        commands: [c("instance.sh bootstrap <env> --pass 2"), apply("instance.sh bootstrap <env> --pass 2 --apply --remove-lock")],
        gates: [],
      },
      {
        // On Azure DevOps a re-run takes --pass 2, so the host's federated credentials stay (instance.sh bootstrap).
        id: "hostBootstrap",
        provider: "azureDevOps",
        title: HOST_BOOTSTRAP_AGAIN,
        actor: "subscriptionOwners",
        needs: OWNER_HOST,
        commands: [c("instance.sh bootstrap <host> --pass 2"), apply("instance.sh bootstrap <host> --pass 2 --apply --remove-lock")],
        gates: [],
      },
      {
        id: "merge",
        title: { en: "Review and complete the pull request", cs: "Zkontroluj a dokonči pull request" },
        actor: "platformTeam",
        commands: [],
        gates: ["pullRequest"],
      },
      {
        id: "adoPipeline",
        provider: "azureDevOps",
        afterMerge: true,
        title: {
          en: "Register the new environment's platform pipeline and authorise its connection, from the default branch",
          cs: "Zaregistruj platformní pipeline nového prostředí a autorizuj jeho připojení, z výchozí větve",
        },
        actor: "platformTeam",
        needs: PROJECT_ADMIN,
        commands: previewThenApply("instance.sh ado pipeline"),
        gates: [],
      },
      {
        id: "deploy",
        provider: "azureDevOps",
        afterMerge: true,
        title: {
          en: "Run the new environment's platform pipeline and approve its deploy: the step is done with its first deploy",
          cs: "Spusť platformní pipeline nového prostředí a schval její nasazení: krok je hotový jejím prvním nasazením",
        },
        actor: "platformTeam",
        needs: { en: "an approver of <platform-env>, from approvals.platformTeam", cs: "schvalovatel <platform-env>, z approvals.platformTeam" },
        commands: [],
        pipeline: "\\platform\\<pipeline-env>",
        gates: ["pipelineApproval"],
      },
      {
        id: "deploy",
        provider: "github",
        afterMerge: true,
        title: {
          en: "Approve the deploy of the new environment's platform workflow, which the merge starts: the step is done with its first deploy",
          cs: "Schval nasazení platformního workflow nového prostředí, které merge spustí: krok je hotový jeho prvním nasazením",
        },
        actor: "platformTeam",
        needs: { en: "an approver of <platform-env>: a member of <prefix>-platform", cs: "schvalovatel <platform-env>: člen <prefix>-platform" },
        commands: [],
        pipeline: ".github/workflows/<platform-env>.yml",
        gates: ["pipelineApproval"],
      },
    ],
  },
];

export const STEPS: readonly Step[] = PLAN_STEPS.map(withSetupKeys);

/** A setup step's instance.yaml keys: its cards' keys, and for S02 to S05 the progress (SETUP_PROGRESS_KEYS). */
function withSetupKeys(step: Step): Step {
  if (!step.settings || step.done !== "setup-step") return step;
  return { ...step, instanceYaml: [...step.settings.flatMap((card) => card.keys), SETUP_PROGRESS_KEYS.confirmed, SETUP_PROGRESS_KEYS.skipped] };
}

/**
 * A setup step's title in two parts, "name: what": the name for a short list (the portal's wizard), the rest for its
 * page. Every setup step's title has both (a test checks it).
 */
export function titleParts(step: Step, lang: Lang): { name: string; detail: string } {
  const t = step.title[lang];
  const i = t.indexOf(": ");
  return i > 0 ? { name: t.slice(0, i), detail: t.slice(i + 2) } : { name: t, detail: "" };
}

/** The steps a person confirms or skips (check setup-step), in plan order: S02 to S05. */
export function setupDecisionSteps(): Step[] {
  return STEPS.filter((s) => s.done === "setup-step");
}

export function stepById(id: string): Step | undefined {
  return STEPS.find((s) => s.id === id);
}

/** A step's dependencies on a provider: on GitHub an Azure DevOps step with a twin stands for its twin. */
export function dependenciesOf(step: Step, provider: ScmProvider = DEFAULT_PROVIDER): string[] {
  return provider === "azureDevOps" ? [...step.dependsOn] : [...step.dependsOn.map((d) => stepById(d)?.twin ?? d), ...(step.githubDependsOn ?? [])];
}

/**
 * The plan of an instance on `provider`, in plan order: the steps of both providers and of this one. A step that
 * depends on a step of the other provider without a twin isn't in it yet either: on GitHub, the platform workflow
 * and the portal get their steps with their stories (US16.10, US16.11), and what follows them waits for those.
 */
export function stepsFor(provider: ScmProvider = DEFAULT_PROVIDER): Step[] {
  const out: Step[] = [];
  const ids = new Set<string>();
  for (const s of STEPS) {
    if (s.provider && s.provider !== provider) continue;
    if (!dependenciesOf(s, provider).every((d) => ids.has(d))) continue;
    out.push(s);
    ids.add(s.id);
  }
  return out;
}

export function stepsOf(phase: PhaseId, provider: ScmProvider = DEFAULT_PROVIDER): Step[] {
  return stepsFor(provider).filter((s) => s.phase === phase);
}

export function phaseById(id: PhaseId): Phase {
  return PHASES.find((p) => p.id === id)!;
}

/** Everyone who acts in a step: its actor, then its tasks' actors (on `provider`, else on either), each once. */
export function actorsOf(step: Step, provider?: ScmProvider): ActorId[] {
  const out: ActorId[] = [step.actor];
  for (const t of provider ? stepTasks(step, provider) : (step.tasks ?? [])) if (!out.includes(t.actor)) out.push(t.actor);
  return out;
}

/** A step's tasks on an instance on `provider`, in order: those of both providers and of this one. */
export function stepTasks(step: Step, provider: ScmProvider = DEFAULT_PROVIDER): Task[] {
  return (step.tasks ?? []).filter((t) => !t.provider || t.provider === provider);
}

/** S06's tasks on `provider` (ADR-0082 section 3): the pull request, the Owner's commands, then the first deploy. */
export function appEnvironmentTasks(provider: ScmProvider = DEFAULT_PROVIDER): Task[] {
  const step = stepById(APP_ENVIRONMENTS_STEP_ID);
  return step ? stepTasks(step, provider) : [];
}

/** The steps that depend on `id`, directly or through others, in the plan of `provider`. */
export function dependentsOf(id: string, provider: ScmProvider = DEFAULT_PROVIDER): Step[] {
  const steps = stepsFor(provider);
  const out: Step[] = [];
  const seen = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of steps) {
      if (!seen.has(s.id) && dependenciesOf(s, provider).some((d) => seen.has(d))) {
        seen.add(s.id);
        out.push(s);
        grew = true;
      }
    }
  }
  return steps.filter((s) => out.includes(s));
}
