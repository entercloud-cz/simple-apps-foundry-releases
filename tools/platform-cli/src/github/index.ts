import { parseArgs } from "node:util";
import { neutralize } from "../neutralize.js";
import { formatOneAdministrator } from "../onboarding/one-administrator.js";
import { CheckFailed, KiB, UsageError, readJson, readText, writeJson } from "../pipeline/common.js";
import { parseBootstrapOutputs } from "../ado/bootstrap.js";
import type { BootstrapOutputs } from "../ado/bootstrap.js";
import { loadInstanceFile } from "../provisioning/model.js";
import { appsExitCode, checkNames, createApps, parseGithubHost, parseVaultUri, vaultTokenSource } from "./apps.js";
import { formatItems, exitCode } from "../scm/items.js";
import { GITHUB_BOOTSTRAP_PHASES, GithubBootstrap } from "./bootstrap.js";
import type { GithubBootstrapPhase } from "./bootstrap.js";
import { GithubClient, githubToken } from "./client.js";
import { openGithubPullRequest } from "./pull-request.js";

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
                               [--identities <env>=<file>]... [--output <file>]
    ADR-0081 section 10: the instance's objects in its GitHub organisation (instance.yaml scm.github), the twin of
    platform ado bootstrap, run by an owner of the organisation with their own token (GITHUB_TOKEN, e.g. gh auth
    token, with the scopes repo, workflow and admin:org). plan only reads; apply creates and updates object by object.
    Repositories are made private and marked with the custom property saf-instance = naming.prefix at once; an
    existing repository or team of the instance's names without that mark stops the phase (it is never taken
    over). Organisation-level changes are listed again on their own below the rows.
      organization  reads the organisation (owner, Actions, retention, OIDC subject, the members' base permission:
                    admin blocks, write or unknown warns; never changed); defines saf-instance; reads where the two
                    Apps are installed (ADR-0086): the automation App on <prefix>-platform-config, <prefix>-core or
                    all repositories blocks
      teams         the platform team <prefix>-platform; its members (people: manual) or the Entra link to make
      core          <prefix>-core: Actions access organization, the team's read, two rulesets on every tag
                    (<prefix>-core-tags: no update, deletion or force push, no bypass; <prefix>-core-tag-creation:
                    only an organisation owner creates a tag)
      config        <prefix>-platform-config: seeded while empty (instance.yaml, .github/CODEOWNERS), the team's
                    write, GitHub's default OIDC subject, two rulesets on the default branch (the review, which the
                    platform team may bypass with approvals.allowSelfApproval; a pull request, the check validation)
      environments  (stops with the base permission admin) platform-<env>-plan (no review) and platform-<env> (the platform team reviews), and
                    platform-entra-<env> with approvals.entraChanges separate (not for the platform environment, which
                    hosts no app: its are platform-plan and platform, ADR-0084), in platform-config: deployments from
                    the default branch only; the plan and deploy environments' variables AZURE_CLIENT_ID,
                    AZURE_TENANT_ID and AZURE_SUBSCRIPTION_ID from each environment's bootstrap outputs
                    (--identities <env>=<file>, az deployment sub show -n bootstrap-<prefix>-<env>)
    --output: {organization, organizationId, team, core: {repository, cloneUrl, tags}, config: {repository}} as the
    phase read them (instance.sh bootstrap reads the IDs for the federated credentials).
    With approvals.allowSelfApproval on an instance with an environment of kind prod, one administrator is the
    recorded choice (ADR-0085): its rows are ok, and core, config and environments list below their rows what stands
    in for a second person (in place, not in place, not checked) and write it into --output (oneAdministrator),
    which platform instance status reads.

platform github pull-request --instance <instance.yaml> --source <branch> --commit <sha> --title <title>
                            --description-file <file> [--build-wait <seconds>] [--output <file>]
    The GitHub twin of platform ado pull-request (instance.sh upgrade): the pull request of a branch a person
    pushed into <prefix>-platform-config's default branch (instance.yaml scm.github), with their own token
    (GITHUB_TOKEN, e.g. gh auth token). The branch must be at --commit; an open pull request of it is reused,
    else one is created with the title and description. GitHub runs the validation workflow by itself: the
    command waits --build-wait seconds (default 30) for its check run (a warn row without one). It never
    reviews, approves or merges. Prints the rows and the pull request's URL; --output: {organization,
    project, repository, pullRequestId, url, created, sourceRefName, targetRefName, buildValidation: none|built}.

Exit codes: 0 ok, 1 check failed, a blocked or failed row, or not every App installed, 2 usage or internal error.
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
      // Tests only: a loopback origin standing in for the instance's GitHub host.
      host: { type: "string" },
    },
  });
  if (positionals.length) throw new UsageError("takes no positional arguments.");
  if (!values.instance || !values.phase) throw new UsageError("--instance and --phase are required.");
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
  const client = new GithubClient(gh, githubToken(process.env), action === "plan");
  const b = new GithubBootstrap(client, inst, action === "apply", values.instance, identities);
  process.stdout.write(neutralize(`platform github bootstrap ${action} --phase ${phase} (${b.result.organization})\n`));
  await b.run(phase);
  process.stdout.write(neutralize(formatItems(b.items, action === "apply")));
  process.stdout.write(neutralize(formatOneAdministrator(b.result.oneAdministrator)));
  if (values.output) writeJson(values.output, b.result);
  return exitCode(b.items) === 0 ? 0 : 1;
}
