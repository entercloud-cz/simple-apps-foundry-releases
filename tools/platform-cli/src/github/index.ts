import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { neutralize } from "../neutralize.js";
import { toolVersion } from "../version.js";
import { formatOneAdministrator } from "../onboarding/one-administrator.js";
import { CheckFailed, KiB, SLUG_RE, UsageError, readJson, readText, writeJson } from "../pipeline/common.js";
import { parseBootstrapOutputs } from "../ado/bootstrap.js";
import type { BootstrapOutputs } from "../ado/bootstrap.js";
import { deliveryClientId } from "../ado/index.js";
import { loadAppFile, loadInstanceFile } from "../provisioning/model.js";
import { planRepository } from "./repository.js";
import { appsExitCode, checkNames, createApps, parseGithubHost, parseVaultUri, vaultTokenSource } from "./apps.js";
import { EXIT_WAITING, formatItems, exitCode } from "../scm/items.js";
import { GITHUB_APP_ACTIONS, GITHUB_APP_PHASES, GithubAppUnit } from "./app-unit.js";
import type { GithubAppAction, GithubAppPhase, GithubAppRunResult } from "./app-unit.js";
import { AutomationApp, automationSigner } from "./automation.js";
import { GITHUB_BOOTSTRAP_PHASES, GithubBootstrap } from "./bootstrap.js";
import type { GithubBootstrapPhase } from "./bootstrap.js";
import { AUTOMATION_PACE, GithubClient, GithubPacer, githubToken } from "./client.js";
import { openGithubPullRequest } from "./pull-request.js";
import { formatHistory, readEnvironmentHistory, readPruneState } from "./removed.js";

export const GITHUB_HELP = `platform github apps create --organization <organisation> --prefix <instance prefix> --vault-uri <https://<vault>.vault.azure.net/>
                           [--host github.com|<subdomain>.ghe.com] [--port <n>] [--timeout <minutes>] [--output <file>]
    ADR-0081 section 10: the instance's two GitHub Apps, <prefix>-<org>-automation and <prefix>-<org>-portal, from
    manifests (permissions fixed in core), each private key straight into Key Vault as a non-exportable key
    that may only sign (github-app-automation, github-app-portal; the App's IDs in its tags), never into a
    file. Prints a local page (http://127.0.0.1:<port>/): open it in a browser signed in to GitHub as an
    owner of the organisation, click Create for each App and confirm on GitHub, then install the portal App on
    <prefix>-platform-config (the page links GitHub's install page; Only select repositories). The automation App
    is not installed now: it is installed later on the app repositories only, never on <prefix>-platform-config or
    <prefix>-core (ADR-0086). The command checks every key by signing the App's JWT, waits for the portal App's
    installation and prints the App IDs, slugs, installations and the automation App's reach as JSON (or writes
    --output); it exits 1 while the portal App isn't installed, or when the automation App is installed on
    <prefix>-platform-config, <prefix>-core or all repositories. A re-run resumes: an App whose key is in Key Vault
    is not created again.
    Token: of a person with Key Vault Crypto Officer on the vault. The pipeline commands take their tokens from
    the environment; this human-run command asks az itself, as platform login asks MSAL (az account
    get-access-token --resource https://vault.azure.net: run az login first): it waits up to an hour for the
    clicks and a token from az may live only a few minutes, so it keeps the token in memory, asks again when
    under five minutes are left, and once more, with one retry of the request, after a 401. AZURE_KEYVAULT_TOKEN
    (the token itself, for a pipeline or a test, never in a person's shell) is taken as it is and never renewed.
    --timeout: minutes to wait for the clicks (default 60; GitHub's manifest codes last one hour).

platform github bootstrap plan|apply --instance <instance.yaml> --phase organization|teams|core|config|environments
                               [--identities <env>=<file>]... [--prune <dir>] [--output <file>]
    ADR-0081 section 10: the instance's objects in its GitHub organisation (instance.yaml scm.github), the twin of
    platform ado bootstrap, run by an owner of the organisation with their own token (GITHUB_TOKEN, e.g. gh auth
    token, with the scopes repo, workflow and admin:org). plan only reads; apply creates and updates object by object.
    Repositories are made private and marked with the custom property saf-instance = naming.prefix at once; an
    existing repository or team of the instance's names without that mark stops the phase (it is never taken
    over). Organisation-level changes are listed again on their own below the rows.
      organization  reads the organisation (owner, Actions, retention, OIDC subject, the members' base permission:
                    admin blocks, write or unknown warns; never changed); defines saf-instance, saf-delivery (the
                    mark of the app and website repositories, ADR-0090), saf-website (the mark of the website
                    repositories, which <prefix>-checks excludes, ADR-0091) and saf-platform-view (the SHA-256 of an
                    app's platform data, ADR-0090 section 8); reads where the two Apps are installed
                    (ADR-0086): the automation App on <prefix>-platform-config, <prefix>-core or all repositories
                    blocks; the organisation ruleset <prefix>-workflows (a push ruleset on the repositories marked
                    saf-delivery: nothing changes .github/workflows/** but the automation App, its one bypass actor;
                    a warn row until instance.yaml has scm.github.apps); the organisation ruleset <prefix>-checks (a
                    branch ruleset on their default branch: a pull request merges once <prefix>-core's
                    .github/workflows/saf-checks.yml at coreVersion passed, ADR-0083 section 4; the automation App
                    its one bypass actor; a warn row until <prefix>-core has that release, and for internal
                    repositories)
      teams         the platform team <prefix>-platform; its members (people: manual) or the Entra link to make
      core          <prefix>-core: Actions access organization, the team's read, two rulesets on every tag
                    (<prefix>-core-tags: no update, deletion or force push, no bypass; <prefix>-core-tag-creation:
                    only an organisation owner creates a tag)
      config        <prefix>-platform-config: seeded while empty (instance.yaml, .github/CODEOWNERS), the team's
                    write, GitHub's default OIDC subject, two rulesets on the default branch (the review, which the
                    platform team may bypass with approvals.allowSelfApproval; a pull request, the check validation)
      environments  (stops with the base permission admin) in platform-config, per environment
                    platform-<env>-plan (no review), platform-<env> (the platform team reviews), provisioning-<env>
                    (no review, ADR-0090) and platform-entra-<env> (the Entra job; the platform team reviews with
                    approvals.entraChanges separate; with pullRequest no review, written only while the review
                    ruleset requires the team's review, ADR-0051) (neither for the platform environment, which
                    hosts no app: its are platform-plan and platform, ADR-0084); then github (no review, ADR-0090):
                    deployments from the default branch only, no administrator's bypass; the variables
                    AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID of the identity each signs in as,
                    from the bootstrap outputs (--identities <env>=<file>, az deployment sub show -n
                    bootstrap-<prefix>-<env>): the environment's provisioning identity, for github the portal host's
                    id-<prefix>-github-automation, for platform-entra-<env> the portal host's
                    id-<prefix>-entra-provisioning. With --prune <dir> (what instance.sh github environments read:
                    platform-config's history and the identities' federated credentials, ADR-0092 section 6) also
                    every environment of platform-config whose name has exactly one of the patterns
                    platform-<env>, platform-<env>-plan, provisioning-<env> and platform-entra-<env> of an environment
                    instance.yaml no longer names: plan lists it (extra, kind removed-environment), apply deletes it,
                    once no credential read names it (until then blocked, waiting for the bootstraps that delete
                    them); never platform, platform-plan, github or any other name. Without --prune they are warn rows
    --output: {organization, organizationId, automationAppInstallation, team, core: {repository, cloneUrl, tags},
    config: {repository}} as the phase read them (instance.sh bootstrap reads the IDs for the federated
    credentials; automationAppInstallation: organization, null while the automation App is installed nowhere,
    else {selection, settingsUrl, appRepositories}: the instance's app repositories it reaches, absent when your
    token can't list them; the whole field absent when the installations couldn't be read).

platform github removed-environments --instance <instance.yaml> [--output <file>]
    ADR-0092 section 6: platform-config's history of instance.yaml on its default branch, read through GitHub's API with
    the person's token (GITHUB_TOKEN; read access to platform-config): every environment name with each distinct
    subscription and naming input it held, and the commits that held it; removed = the names the history holds that
    neither the default branch's instance.yaml nor --instance names; pending = the names the default branch still has
    and --instance doesn't (nothing of them is removed before that pull request is merged). One read per commit of
    instance.yaml. --output: {organization, organizationId, config: {repository: {id, name, defaultBranch}}, head,
    commits, current, removed: [{name, held: [{subscriptionId, naming, hostsApps, identitiesResourceGroup,
    provisioningIdentity, commits}]}], pending, notes} (also a --github of platform instance inputs bootstrap);
    instance.sh bootstrap and github environments read it (platform instance prune). Exit 0 read, 1 not.

platform github repository plan --instance <instance.yaml> --slug <slug> [--body <file>]
    ADR-0090 section 6: the first app or website repository, while the automation App has no installation: reads,
    with an organisation owner's token (GITHUB_TOKEN), whether <prefix>-<slug> exists. apps/<slug>/app.yaml next to
    the instance file gives its name and title. Absent: action=create, and --body gets the body of the one create
    call (POST /orgs/<org>/repos: private or internal as scm.github.repositoryVisibility says, auto_init, the
    properties saf-instance and saf-delivery = the prefix, and a website's saf-website, ADR-0091: undefined in the
    organisation, or defined otherwise than B33 defines it, exit 1), which instance.sh github repository makes with gh. Present with both marks:
    action=exists. Present without them, or an app's with saf-website = the prefix: exit 1 (never taken over). Prints to stdout
    action=create|exists, repository=<org>/<name>, path=<the create call's path> and installPage=<the automation
    App's installation page, where the owner selects the repository>; what it read to stderr.
    With approvals.allowSelfApproval on an instance with an environment of kind prod, one administrator is the
    recorded choice (ADR-0085): its rows are ok, and core, config and environments list below their rows what stands
    in for a second person (in place, not in place, not checked) and write it into --output (oneAdministrator),
    which platform instance status reads.

platform github app reach --instance <instance.yaml> --vault-uri <https://<vault>.vault.azure.net/> --output <file>
    ADR-0090 section 6: the provisioning plan's read of the automation App's installation, once per run, read only (the
    App's JWT signed through Key Vault, as below; a metadata-read token over the installation): --output {state,
    detail, repositories}. state none: the App isn't installed in the organisation, or its installation holds no
    repository (GH-36: it can't create one then); forbidden: it reaches all repositories, <prefix>-platform-config or
    <prefix>-core (ADR-0086); ok otherwise, with the count of its repositories. platform provisioning plan-units
    --installation holds every unit github on none or forbidden. Exit 0 with a state, 1 when it couldn't be read.

platform github app plan|apply --phase repository|delivery [--action apply|delete|ids|retire|restore]
                               --instance <instance.yaml> --app <apps/<slug>/app.yaml>...
                               [--lz-outputs <slug>.<env>=<file>...] [--restore <slug>...]
                               --vault-uri <https://<vault>.vault.azure.net/> [--output <file>]
    ADR-0090 section 5: the unit github of a batch of apps and websites, as the automation App (one call per job over
    the batch, ADR-0088). Its JWT is signed through Key Vault (the key github-app-automation, which never leaves the
    vault; the token from AZURE_KEYVAULT_TOKEN, else az, asked again once after a 401). Its installation tokens:
      the reach    metadata read over the whole installation (the list of its repositories)
      reads        one token per batch of up to 500 existing repositories, read permissions only (delivery:
                   metadata, actions_variables and contents; a batch with a website also reads the definition of
                   saf-website); a new repository's app reads only its team and the platform team, with members read
      a create     administration and organization_custom_properties write over the whole installation: the
                   repository doesn't exist yet, so no token can name it
      writes       one token per app, minted for its first write only: its repository, and the permissions of
                   its rows that write; GitHub's 422 to it (the repository left the installation, or a permission
                   the installation hasn't accepted, named in the row) makes that app wait, and the others go on
      a property   one token per write of a property value (the view's hash, a website's mark):
                   organization_custom_properties write only, naming the app's repository
    The reach check first, once (ADR-0086 section 3): the App installed nowhere, or on no repository, makes every
    app wait for an organisation owner's first repository (instance.sh github repository <slug>, B47); installed on
    all repositories, <prefix>-platform-config or <prefix>-core, it calls nothing. Then per app, --phase repository
    (--lz-outputs for every environment of every app):
      repository   <prefix>-<slug>, created in one call with GitHub's first commit and the marks saf-instance and
                   saf-delivery (a website's also saf-website, once the organisation defines it) while the
                   installation holds a repository (in the installation at once), GitHub's answer holding every
                   mark; an existing one without both marks, an app's with saf-website = the prefix, archived or
                   with another default branch than app.yaml's: blocked (never marked here); one that exists outside
                   the installation, or left it during the run: waiting
      mark         an existing website's saf-website = the prefix (ADR-0091 section 4), written when it lacks it
      team         <prefix>-<slug>, closed, marked [saf-instance=<prefix>], without access (its write comes after
                   the seed); a team of that name without the mark: blocked, and a new repository isn't created
      approvals    with approvals.allowSelfApproval and an environment the platform team reviews: a member of
                   <prefix>-platform, its only reviewers, may approve a deploy of a run they started themselves
                   there, one administrator as the instance's choice (ADR-0085); no write
      actions      --restore <slug> only (an --app without a decommission block, whose decommissioning was
                   cancelled; ADR-0092 section 3): the repository's Actions on, as --action restore below
      environment, branch-policy, variables
                   per environment of the app: <env> (the platform team reviews in kind prod, self-review as
                   approvals.allowSelfApproval says), a website's <env>-draft (from the branch draft) and an app's
                   <env>-preview in a promotion environment of kind prod (no review); deployments from one branch,
                   no administrator's bypass; AZURE_CLIENT_ID (the delivery identity, --lz-outputs: the landing
                   zone's outputs), AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID; nothing of an environment whose row
                   is blocked
    --phase delivery (no --lz-outputs; apps/<slug>/secrets-allowlist.json next to an --app file goes into its view):
      repository   as the phase repository left it (both marks, an app's without saf-website, not archived,
                   app.yaml's default branch); one the installation doesn't reach waits
      platform-data the view (what delivery reads of instance.yaml and app.yaml, and the allowlist; platform
                   pipeline config-view reads it) in the repository variable SAF_PLATFORM, its SHA-256 in the
                   custom property saf-platform-view: each written only when it differs, both in one step (both
                   writes or neither, the hash first); a view above 48,000 bytes is refused before any write
      seed         while .github/workflows/saf-delivery.yml isn't on the default branch, and only on GitHub's
                   first commit: one commit by the App (the starter of repository.template, and the caller of
                   core's saf-delivery.yml or, for a website, saf-website.yml at coreVersion), through the Git
                   database; after the platform data, once <prefix>-workflows holds the repository; never again.
                   Only when this core release ships the caller's workflow: an app's waits for saf-delivery.yml
      team-access  the team's write once the caller is there, right after the seed or checked on every later run,
                   only while <prefix>-workflows holds the repository (until then waiting for B46)
    --action delete (--phase repository only, no --lz-outputs; ADR-0092 section 4): a decommissioned app's objects
    (app.yaml with its decommission block; one without it is blocked), in this order, each after the rows above it,
    each gone counting as done:
      repository   <prefix>-<slug> by that name only: in the installation's list with saf-instance = the prefix
                   (one without the mark, or archived: blocked); else read by the name, GitHub's redirect (301)
                   counting as renamed and a 404 as gone, never followed
      actions      the repository's Actions off
      environment  each repository environment the unit writes for the app, by its name: deleted
      platform-data
                   the repository variable SAF_PLATFORM: deleted
      team-access  the team's access to the repository: read
      team         <prefix>-<slug> (with the instance's mark; another is left alone): renamed
                   <prefix>-<slug>-deleted-<requestedOn>, -i<incarnation> above 0, -2 to -9 while the name is taken
      rename       the repository, last: renamed as the team and kept (instance.yaml decommission.repository keep);
      | delete     with delete deleted under its own name, renamed and kept with a warn row when the organisation's
                   setting refuses it (403)
    The repository's rows need it under its name; without it only the team is left. --output's apps[].gone: every
    row read its object gone, or as the delete leaves it, and wrote nothing (record.sh deletes the landing zone's
    record only after such a run).
    --action ids (app plan --phase repository only, no --lz-outputs; ADR-0092 section 1): the unit's read-only part,
    for the unit federation of an app whose unit github doesn't run (held for the app's upgrade, or unchanged): the
    repository row alone, as above for an existing repository (its marks, not archived, app.yaml's default branch),
    with a read token of metadata only; one the installation doesn't reach waits. Nothing else is read or written.
    --action retire|restore (--phase repository only, no --lz-outputs; ADR-0092 section 3): a retired app's
    repository's Actions off (retire: app.yaml with its decommission block), or on again once its decommissioning was
    cancelled (restore: app.yaml without it; the other is blocked). Nothing else is read or written:
      repository   <prefix>-<slug> in the installation's list with saf-instance = the prefix (one without the mark,
                   or archived: blocked); absent from the list, the instance's team <prefix>-<slug> makes it wait for
                   an organisation owner (the unit made the repository, the installation doesn't reach it), and
                   without that team there is nothing to switch
      actions      the switch, read with administration read and written only when it differs (0 or 1 write); an
                   organisation's policy for every repository refuses the write: failed, with the owner's step (GH-48)
    --output's apps[].actions: off or on once the run left them so (record.sh writes or removes saf-u-actions).
    plan only reads; apply writes only what differs, one write at a time, a second apart. An answer of a rate limit
    (429, or 403 with retry-after or no requests left), or the installation's requests of the hour down to 200,
    stops the run's calls: the apps not done wait for the next run (ADR-0090 section 16).
    --output: {phase, action, apply, organization, apps: [{slug, repository, exit, ids: {repositoryId, ownerId}, gone,
    actions, items}], writes, rateLimit, stopped}: ids once the repository exists (the delivery identity's federated
    credentials; never with --action delete; the only result of --action ids), gone with --action delete, actions with
    --action retire|restore and --restore.

platform github pull-request --instance <instance.yaml> --source <branch> --commit <sha> --title <title>
                            --description-file <file> [--build-wait <seconds>] [--output <file>]
    The GitHub twin of platform ado pull-request (instance.sh upgrade): the pull request of a branch a person
    pushed into <prefix>-platform-config's default branch (instance.yaml scm.github), with their own token
    (GITHUB_TOKEN, e.g. gh auth token). The branch must be at --commit; an open pull request of it is reused,
    else one is created with the title and description. GitHub runs the validation workflow by itself: the
    command waits --build-wait seconds (default 30) for its check run (a warn row without one). It never
    reviews, approves or merges. Prints the rows and the pull request's URL; --output: {organization,
    project, repository, pullRequestId, url, created, sourceRefName, targetRefName, buildValidation: none|built}.

Exit codes: 0 ok, 1 check failed, a blocked or failed row, or not every App installed, 2 usage or internal error;
github app: 3 when no app failed and some wait (for a person's step, or for the next run after GitHub's limits).
`;

function report(e: unknown): number {
  const err = (msg: string): void => {
    process.stderr.write(neutralize(`platform github: ${msg.replace(/\s*[\r\n]+\s*/g, " ")}`) + "\n");
  };
  if (e instanceof CheckFailed) {
    for (const p of e.problems) err(p);
    return 1;
  }
  if (e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
    err(`${(e as Error).message} Run "platform github help" for usage.`);
    return 2;
  }
  err(`internal error: ${e instanceof Error ? e.message : String(e)}`);
  return 2;
}

export async function cmdGithub(args: string[]): Promise<number> {
  const [group, verb, ...rest] = args;
  if (group === undefined || group === "help" || group === "--help" || group === "-h") {
    process.stdout.write(GITHUB_HELP);
    return group === undefined ? 2 : 0;
  }
  try {
    if (group === "pull-request") return await cmdPullRequest([verb, ...rest].filter((v): v is string => v !== undefined));
    if (group === "bootstrap") return await cmdBootstrap(verb, rest);
    if (group === "repository") return await cmdRepository(verb, rest);
    if (group === "app") return await cmdApp(verb, rest);
    if (group === "removed-environments") return await cmdRemovedEnvironments([verb, ...rest].filter((v): v is string => v !== undefined));
    if (group !== "apps" || verb !== "create") throw new UsageError(`unknown command "github ${[group, verb].filter(Boolean).join(" ")}".`);
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        organization: { type: "string" },
        prefix: { type: "string" },
        "vault-uri": { type: "string" },
        host: { type: "string", default: "github.com" },
        port: { type: "string", default: "0" },
        timeout: { type: "string", default: "60" },
        output: { type: "string" },
      },
    });
    if (positionals.length) throw new UsageError(`unexpected argument "${positionals[0]}".`);
    if (!values.organization || !values.prefix || !values["vault-uri"]) throw new UsageError("--organization, --prefix and --vault-uri are required.");
    const port = Number(values.port);
    const minutes = Number(values.timeout);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be 0-65535.");
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new UsageError("--timeout must be 1-240 minutes.");
    checkNames(values.organization, values.prefix);
    const gh = parseGithubHost(values.host);
    const vault = parseVaultUri(values["vault-uri"]);
    const vaultToken = vaultTokenSource(process.env);
    await vaultToken.get(); // fail before the page is served (no az, not signed in), not an hour in
    const log = (line: string): void => {
      process.stderr.write(neutralize(line) + "\n");
    };
    const result = await createApps({
      gh,
      organization: values.organization,
      prefix: values.prefix,
      vault,
      vaultToken,
      port,
      timeoutMs: minutes * 60_000,
      pollMs: 5_000,
      log,
      onListening: (url) => log(`Open ${url} in a browser signed in to ${gh.host} as an owner of ${values.organization}.`),
    });
    if (values.output) writeJson(values.output, result);
    else process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return appsExitCode(result);
  } catch (e) {
    return report(e);
  }
}

/** `platform github pull-request ...`: a person's pull request into platform-config's default branch. */
async function cmdPullRequest(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      instance: { type: "string" },
      source: { type: "string" },
      commit: { type: "string" },
      title: { type: "string" },
      "description-file": { type: "string" },
      "build-wait": { type: "string" },
      output: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  const missing = ["instance", "source", "commit", "title", "description-file"].filter((k) => !values[k as keyof typeof values]);
  if (missing.length) throw new UsageError(`missing ${missing.map((m) => `--${m}`).join(", ")}.`);
  const wait = values["build-wait"] ?? "30";
  if (!/^\d{1,3}$/.test(wait)) throw new UsageError("--build-wait must be a number of seconds (0 to 600).");
  const inst = loadInstanceFile(values.instance as string);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const description = readText(values["description-file"] as string, 64 * KiB, "--description-file");
  const client = new GithubClient(gh, githubToken(process.env));
  const r = await openGithubPullRequest(client, inst, {
    source: values.source as string,
    commit: values.commit as string,
    title: values.title as string,
    description,
    buildWait: Number(wait),
  });
  process.stdout.write(neutralize(`platform github pull-request: ${r.project}/${r.repository} ${r.sourceRefName} -> ${r.targetRefName} (${gh.web})\n`));
  process.stdout.write(neutralize(r.lines.map((l) => l + "\n").join("")));
  process.stdout.write(neutralize(`${r.url}\n`));
  if (values.output) {
    const { lines: _, ...out } = r;
    writeJson(values.output as string, out);
  }
  return 0;
}

/**
 * `platform github repository plan --instance f --slug s [--body f]`: an app's first repository (ADR-0090 section 6).
 * Reads only; instance.sh makes the create call with the body (ADR-0088). The result goes to stdout as fixed
 * key=value lines (action, repository, path, installPage), what was read to stderr.
 */
async function cmdRepository(action: string | undefined, args: string[]): Promise<number> {
  if (action !== "plan") throw new UsageError(`repository: unknown command "${String(action).slice(0, 40)}"; use repository plan.`);
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      instance: { type: "string" },
      slug: { type: "string" },
      body: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.instance || !values.slug) throw new UsageError("--instance and --slug are required.");
  if (!SLUG_RE.test(values.slug)) throw new UsageError(`--slug must be an app's slug (got "${values.slug.slice(0, 40)}").`);
  const inst = loadInstanceFile(values.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const appFile = join(dirname(values.instance), "apps", values.slug, "app.yaml");
  if (!existsSync(appFile)) throw new CheckFailed([`no apps/${values.slug}/app.yaml next to ${values.instance}: run this in a clone of platform-config whose default branch has the app's definition.`]);
  const app = loadAppFile(appFile, values.instance);
  const client = new GithubClient(gh, githubToken(process.env), true);
  const plan = await planRepository(client, inst, app);
  if (values.body) writeJson(values.body, plan.create.body);
  process.stderr.write(neutralize(plan.lines.map((l) => `platform github repository: ${l}\n`).join("")));
  process.stdout.write(neutralize(`action=${plan.action}\nrepository=${plan.repository}\npath=${plan.create.path}\ninstallPage=${plan.installPage}\n`));
  return 0;
}

/** `platform github bootstrap plan|apply --instance f --phase p [--output f]`: the instance's objects in its organisation. */
async function cmdBootstrap(action: string | undefined, args: string[]): Promise<number> {
  if (action !== "plan" && action !== "apply") throw new UsageError(`bootstrap: unknown command "${String(action).slice(0, 40)}"; use bootstrap plan or bootstrap apply.`);
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      instance: { type: "string" },
      phase: { type: "string" },
      output: { type: "string" },
      identities: { type: "string", multiple: true },
      prune: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.instance || !values.phase) throw new UsageError("--instance and --phase are required.");
  if (values.prune !== undefined && values.phase !== "environments") throw new UsageError("--prune is for --phase environments.");
  if (!GITHUB_BOOTSTRAP_PHASES.includes(values.phase as GithubBootstrapPhase)) throw new UsageError(`--phase must be one of ${GITHUB_BOOTSTRAP_PHASES.join(", ")}.`);
  const phase = values.phase as GithubBootstrapPhase;
  const inst = loadInstanceFile(values.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const identities: Record<string, BootstrapOutputs> = {};
  for (const spec of values.identities ?? []) {
    const m = /^([a-z][a-z0-9]{1,7})=(.+)$/.exec(spec);
    if (!m) throw new UsageError(`--identities must be <env>=<file> (got "${spec.slice(0, 60)}").`);
    if (!inst.environments.some((e) => e.name === m[1])) throw new CheckFailed([`--identities ${m[1]!}: not an environment of this instance.`]);
    identities[m[1]!] = parseBootstrapOutputs(readJson(m[2]!, 256 * KiB, `--identities ${m[1]!}`), `--identities ${m[1]!}`);
  }
  const prune = values.prune !== undefined ? readPruneState(values.prune, inst) : undefined;
  const client = new GithubClient(gh, githubToken(process.env), action === "plan");
  const b = new GithubBootstrap(client, inst, action === "apply", values.instance, identities, prune);
  process.stdout.write(neutralize(`platform github bootstrap ${action} --phase ${phase} (${b.result.organization})\n`));
  await b.run(phase);
  process.stdout.write(neutralize(formatItems(b.items, action === "apply")));
  process.stdout.write(neutralize(formatOneAdministrator(b.result.oneAdministrator)));
  if (values.output) writeJson(values.output, b.result);
  return exitCode(b.items) === 0 ? 0 : 1;
}

/** `platform github removed-environments` (ADR-0092 section 6): platform-config's history of instance.yaml, through GitHub. */
async function cmdRemovedEnvironments(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      instance: { type: "string" },
      output: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.instance) throw new UsageError("--instance is required.");
  const inst = loadInstanceFile(values.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const history = await readEnvironmentHistory(new GithubClient(gh, githubToken(process.env), true), inst);
  process.stdout.write(neutralize(formatHistory(history)));
  if (values.output) writeJson(values.output, history);
  return 0;
}

/**
 * `platform github app plan|apply --phase repository ...`: the unit github of a batch of apps, as the automation App
 * (ADR-0090 section 5). Exit 0 every app done, 3 none failed and some wait, 1 one failed or blocked.
 *
 * Only the CLI of the instance's own core release runs it (instanceReleaseProblem): the seed writes a caller of core's
 * workflow at instance.yaml coreVersion, and whether that release ships the workflow is this CLI's RELEASE_WORKFLOWS
 * (seedWaitsFor). The provisioning workflow runs the pinned release's CLI; a person who runs another release's would
 * seed a caller of a workflow the pinned core lacks, or hold one it has.
 */
async function cmdApp(action: string | undefined, args: string[]): Promise<number> {
  if (action === "reach") return cmdAppReach(args);
  if (action !== "plan" && action !== "apply") throw new UsageError(`app: unknown command "${String(action).slice(0, 40)}"; use app plan, app apply or app reach.`);
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      phase: { type: "string" },
      action: { type: "string" },
      instance: { type: "string" },
      app: { type: "string", multiple: true },
      "lz-outputs": { type: "string", multiple: true },
      restore: { type: "string", multiple: true },
      "vault-uri": { type: "string" },
      output: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.phase || !values.instance || !values["vault-uri"] || !values.app?.length) throw new UsageError("--phase, --instance, --vault-uri and at least one --app are required.");
  if (!(GITHUB_APP_PHASES as readonly string[]).includes(values.phase)) throw new UsageError(`--phase must be one of ${GITHUB_APP_PHASES.join(", ")}.`);
  const phase = values.phase as GithubAppPhase;
  if (phase === "delivery" && values["lz-outputs"]?.length) throw new UsageError("--lz-outputs is for --phase repository: the phase delivery writes no environment variables.");
  const appAction = (values.action ?? "apply") as GithubAppAction;
  if (!(GITHUB_APP_ACTIONS as readonly string[]).includes(appAction)) throw new UsageError(`--action must be one of ${GITHUB_APP_ACTIONS.join(", ")}.`);
  // ADR-0092 section 4: the delete runs in the phase repository and needs no landing zone's outputs.
  if (appAction === "delete" && phase !== "repository") throw new UsageError("--action delete runs with --phase repository (ADR-0092 section 4).");
  if (appAction === "delete" && values["lz-outputs"]?.length) throw new UsageError("--lz-outputs is not for --action delete: every name of the delete comes from naming.");
  // ADR-0092 section 1: the read-only part for federation reads the repository's IDs and writes nothing.
  if (appAction === "ids" && (action !== "plan" || phase !== "repository")) throw new UsageError("--action ids runs with app plan --phase repository: it reads the repository's IDs and writes nothing (ADR-0092 section 1).");
  if (appAction === "ids" && values["lz-outputs"]?.length) throw new UsageError("--lz-outputs is not for --action ids: it writes no environment variables.");
  // ADR-0092 section 3: the Actions switch alone, in the phase repository; with an apply only through --restore.
  if ((appAction === "retire" || appAction === "restore") && phase !== "repository") throw new UsageError(`--action ${appAction} runs with --phase repository (ADR-0092 section 3).`);
  if ((appAction === "retire" || appAction === "restore") && values["lz-outputs"]?.length) throw new UsageError(`--lz-outputs is not for --action ${appAction}: it switches the repository's Actions alone.`);
  if (values.restore?.length && (appAction !== "apply" || phase !== "repository")) throw new UsageError("--restore goes with --action apply and --phase repository: the apply's phase repository switches the repository's Actions on too (ADR-0092 section 3).");
  const inst = loadInstanceFile(values.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const automation = inst.scm.github.apps?.automation;
  if (!automation) throw new CheckFailed(["instance.yaml has no scm.github.apps.automation: the automation App comes from instance.sh github-apps (platform github apps create)."]);
  const release = instanceReleaseProblem(inst.coreVersion, toolVersion());
  if (release) throw new CheckFailed([release]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const vault = parseVaultUri(values["vault-uri"]);
  const apps = values.app.map((f) => loadAppFile(f, values.instance as string));
  const slugs = new Set<string>();
  for (const a of apps) {
    if (slugs.has(a.slug)) throw new UsageError(`--app ${a.slug} is given twice.`);
    slugs.add(a.slug);
  }
  for (const s of values.restore ?? []) if (!slugs.has(s)) throw new UsageError(`--restore ${s.slice(0, 60)}: no --app of that slug.`);
  const delivery: Record<string, Record<string, string>> = {};
  // One app's unreadable landing-zone outputs stop only that app (ADR-0052: one app never affects another); the
  // unit fails it with the reason and goes on with the others.
  const deliveryProblems: Record<string, string> = {};
  for (const spec of values["lz-outputs"] ?? []) {
    const m = /^([a-z0-9-]+)\.([a-z][a-z0-9]{1,7})=(.+)$/.exec(spec);
    if (!m || !SLUG_RE.test(m[1]!)) throw new UsageError(`--lz-outputs must be <slug>.<env>=<file> (got "${spec.slice(0, 60)}").`);
    const [, slug, env, file] = m as unknown as [string, string, string, string];
    if (!slugs.has(slug)) throw new UsageError(`--lz-outputs ${slug}.${env}: no --app ${slug}.`);
    try {
      (delivery[slug] ??= {})[env] = deliveryClientId(readJson(file, 256 * KiB, `--lz-outputs ${slug}.${env}`), `--lz-outputs ${slug}.${env}`);
    } catch (e) {
      if (!(e instanceof CheckFailed)) throw e;
      deliveryProblems[slug] = [deliveryProblems[slug], ...e.problems].filter(Boolean).join(" ");
    }
  }
  // Phase delivery: apps/<slug>/secrets-allowlist.json next to the app's definition, when platform-config has one (ADR-0090
  // section 8). Its text goes to the unit, which checks it per app, so one app's broken file stops only that app.
  const allowlists: Record<string, string> = {};
  if (phase === "delivery") {
    values.app.forEach((f, i) => {
      const file = join(dirname(f), "secrets-allowlist.json");
      if (existsSync(file)) allowlists[apps[i]!.slug] = readText(file, 256 * KiB, `apps/${apps[i]!.slug}/secrets-allowlist.json`);
    });
  }
  const vaultToken = vaultTokenSource(process.env);
  await vaultToken.get(); // az's own words when there is no token, before any call
  const pacer = new GithubPacer(AUTOMATION_PACE);
  const session = new AutomationApp({
    host: gh,
    organization: inst.scm.github.organization,
    prefix: inst.naming.prefix,
    clientId: automation.clientId,
    signer: automationSigner(vault, vaultToken),
    pacer,
    readOnly: action === "plan",
  });
  process.stdout.write(neutralize(`platform github app ${action}${appAction !== "apply" ? ` --action ${appAction}` : ""} --phase ${values.phase} (${inst.scm.github.organization}, ${apps.length} app${apps.length === 1 ? "" : "s"})\n`));
  const restore = values.restore?.length ? { restore: values.restore } : {};
  const result = await new GithubAppUnit(session, pacer, { phase, action: appAction, inst, apps, delivery, deliveryProblems, allowlists, ...restore }, action === "apply").run();
  process.stdout.write(neutralize(formatAppRun(result)));
  if (values.output) writeJson(values.output, result);
  return appRunExit(result);
}

/**
 * Why this CLI may not run an app's unit github for the instance: its version (package.json, `0.2.1` for core's release
 * tag v0.2.1) isn't the instance's coreVersion. Undefined when it is.
 */
export function instanceReleaseProblem(coreVersion: string, cliVersion: string): string | undefined {
  if (coreVersion === `v${cliVersion}`) return undefined;
  return `this platform CLI is core's v${cliVersion}, but instance.yaml pins coreVersion ${coreVersion}: the unit github seeds a caller of core's workflow at ${coreVersion}, and only that release's CLI knows whether it ships the workflow (seedWaitsFor). Run the CLI of ${coreVersion} (its releases repository, ADR-0067), as the provisioning workflow does.`;
}

/** What the plan's read of the automation App's installation writes (--output; plan-units --installation reads it). */
export interface AppReachResult {
  state: "ok" | "none" | "forbidden";
  detail: string;
  repositories: number;
}

/**
 * `platform github app reach --instance <instance.yaml> --vault-uri <uri> --output <file>`: the plan's read of the
 * automation App's installation, once per run (ADR-0090 section 6): the reach check of ADR-0086 section 3, read only.
 * Exit 0 with a state (ok, none, forbidden), 1 when it couldn't be read (the plan then can't be made: fail closed).
 */
async function cmdAppReach(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      instance: { type: "string" },
      "vault-uri": { type: "string" },
      output: { type: "string" },
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.instance || !values["vault-uri"] || !values.output) throw new UsageError("--instance, --vault-uri and --output are required.");
  const inst = loadInstanceFile(values.instance);
  if (inst.scm.provider !== "github" || !inst.scm.github) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const automation = inst.scm.github.apps?.automation;
  if (!automation) throw new CheckFailed(["instance.yaml has no scm.github.apps.automation: the automation App comes from instance.sh github-apps (platform github apps create)."]);
  const configured = inst.scm.github.host ?? "github.com";
  const gh = parseGithubHost(values.host ?? configured);
  if (values.host !== undefined && values.host !== configured && !gh.web.startsWith("http://")) throw new CheckFailed([`--host ${values.host} is not this instance's host (scm.github.host).`]);
  const vault = parseVaultUri(values["vault-uri"]);
  const vaultToken = vaultTokenSource(process.env);
  await vaultToken.get();
  const session = new AutomationApp({
    host: gh,
    organization: inst.scm.github.organization,
    prefix: inst.naming.prefix,
    clientId: automation.clientId,
    signer: automationSigner(vault, vaultToken),
    pacer: new GithubPacer(AUTOMATION_PACE),
    readOnly: true,
  });
  const reach = await session.reach();
  const result: AppReachResult =
    reach.state === "ok"
      ? { state: "ok", detail: `the automation App's installation holds ${reach.repositories.size} repositor${reach.repositories.size === 1 ? "y" : "ies"}`, repositories: reach.repositories.size }
      : { state: reach.state, detail: reach.detail, repositories: 0 };
  writeJson(values.output, result);
  process.stdout.write(neutralize(`platform github app reach (${inst.scm.github.organization}): ${result.state}: ${result.detail}\n`));
  return 0;
}

/** 1 when an app failed or is blocked, else 3 when one waits, else 0. */
export function appRunExit(r: GithubAppRunResult): number {
  if (r.apps.some((a) => a.exit !== 0 && a.exit !== EXIT_WAITING)) return 1;
  return r.apps.some((a) => a.exit === EXIT_WAITING) ? EXIT_WAITING : 0;
}

function formatAppRun(r: GithubAppRunResult): string {
  const out: string[] = [];
  for (const a of r.apps) {
    const state = a.exit === 0 ? (a.gone ? "done, its GitHub objects read gone" : a.actions ? `done, its repository's Actions ${a.actions}` : "done") : a.exit === EXIT_WAITING ? "waiting" : "failed";
    out.push(`\n== ${a.slug} (${a.repository}): ${state}\n`, formatItems(a.items, r.apply));
  }
  const rate = r.rateLimit ? `; GitHub requests left this hour: ${r.rateLimit.remaining} of ${r.rateLimit.limit}, reset at ${new Date(r.rateLimit.reset * 1000).toISOString()}` : "";
  out.push(`\nWrites: ${r.writes}${rate}.\n`);
  if (r.stopped) out.push(`Stopped: ${r.stopped}\n`);
  return out.join("");
}
