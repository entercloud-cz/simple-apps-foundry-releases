import { parseArgs } from "node:util";
import { neutralize } from "../neutralize.js";
import { CheckFailed, UsageError, writeJson } from "../pipeline/common.js";
import { loadCheckedInstanceFile } from "./checked.js";
import { bootstrapPassFiles } from "./bootstrap-pass.js";
import { formatFacts, instanceFacts } from "./facts.js";
import { INSTANCE_TEMPLATES, instanceInputsFiles } from "./inputs.js";
import { instancePlan, instanceStatus } from "./onboarding.js";
import { prunePlanFiles, pruneReadsText, pruneScope } from "./prune.js";
import { instanceSyncFiles } from "./sync.js";

export const INSTANCE_HELP = `platform instance <command>: the templates a person runs while onboarding an instance (ADR-0066),
and the onboarding plan and where an instance stands (ADR-0072). Pure: files in, text or JSON out, no Azure
calls; infra/platform/instance/instance.sh reads the state and runs az

  inputs <template> --instance <instance.yaml> [state files] [--output <file>]
      the JSON for infra/platform/instance/<template>.bicepparam (SAF_INSTANCE_JSON), printed (or written
      to --output); schema defaults resolved, a missing state file fails with what to run first:
    bootstrap --env <name> --pass 1|2 [--outputs <host>=<file>] [--federation <file>] [--github <file>]
              [--existing-records-group <env>]...
        instanceIdentities and the Entra records groups (every environment that hosts apps, then each
        --existing-records-group: the groups that exist already, which the list never drops) in portal.hostEnvironment only;
        instancePrincipals {} there, elsewhere the host's bootstrap outputs (--outputs); federation {}
        on pass 1, on pass 2 the environment's issuer and subject from --federation (the --output of
        platform ado bootstrap plan --phase connections), each connection required
    roles
        every environment's subscription, once each
    entra-permissions --outputs <host>=<file>
        the Entra provisioning identity's principal
    portal-registration --outputs <host>=<file> --portal-outputs <file> [--dev-redirect-uri <uri>]...
        the portal CAE's domain (outputs of portal-<prefix>-<host>), the groups, the tenant and the
        portal identity's principal; localhost redirect URIs on a nonprod host only
    demo-registration
        the hosted demo's host name and access group, the tenant (ADR-0079; demo.enabled true only)
    entra-audit-alert --outputs <host>=<file> --platform-outputs <file> [--workspace <id>
                      --workspace-location <region>] [--action-group <id>]...
        the host's platform workspace (or --workspace) and action group (outputs of the host's
        platform deployment: environment-<prefix>-<role>-<token>, legacy platform-<prefix>-<host>),
        then each --action-group (the identity team's)
  sync --instance <instance.yaml> --outputs <host>=<file> [--registration <file>] [--portal-outputs <file>]
       [--demo-registration <file>] [--write]
      identities.entraProvisioningPrincipalId and portal.identityPrincipalId from the host's bootstrap
      outputs, portal.clientId from the registration's (entra-portal; a legacy host's entra-portal-<host>),
      portal.apiBaseUrl from the portal's (portal-<prefix>-<token of the host>, only while it is not set),
      demo.clientId from the hosted demo registration's (entra-portal--demo, a legacy host's
      entra-portal-<demo environment>--demo, ADR-0079; only with --demo-registration or the demo
      on); prints what changes, and with --write edits instance.yaml in place, comments kept
  sync --instance <instance.yaml> --github-apps <file> [--write]
      a GitHub instance (ADR-0081): scm.github.apps (each App's appId and clientId) from the --output of
      platform github apps create (instance.sh github-apps), and nothing else; the apps block is added at
      the end of scm.github when missing
  bootstrap-pass --instance <instance.yaml> --env <name> [--pass 1|2] [--record <file>]
                 [--federation <file> | --federation-unread] [--output <file>]
      which pass instance.sh bootstrap deploys (US17.38): 1, 2 or connections on stdout, why on stderr; with 2 and
      --output, the federation to deploy (the --federation of inputs bootstrap) in that file. --pass as the person gave
      it; --record the environment's bootstrap record (az deployment sub show --query '{state: …, outputs: …,
      federation: properties.parameters.federation.value}'), none before the first bootstrap. Without --pass: the
      pass of that record (none: 1). A record that ended Failed or Canceled: its pass again, without Azure DevOps
      (pass 2 with the record's federation). After a pass that succeeded, on Azure DevOps, "connections": read the
      service connections (platform ado bootstrap plan --phase connections) and ask again with --federation (its
      --output) or --federation-unread (the read failed): after a pass 2, 2 with their federation, or the record's
      when they can't be read or one is missing; after a pass 1, 2 once every connection of the environment's
      federation exists, else 1. --pass 2 reads them too (refused with neither theirs nor a pass 2 of its own);
      --pass 1 after a pass 2 that succeeded exits 1 (the record would lose the federation); a deployment still
      running exits 1; GitHub: 1, --pass 2 exits 1
  prune reads --instance <instance.yaml> --state <dir> (--env <name> | --entra | --all)
  prune plan --instance <instance.yaml> --state <dir> (--env <name> | --entra) [--deletes <file>]
      a GitHub instance's environment that instance.yaml no longer names (ADR-0092 section 6): <dir> is what
      instance.sh read (history.json from platform github removed-environments, the identities' credentials, the
      Entra records). reads: the identities whose federated credentials instance.sh reads, one line each
      (credentials <subscription> <group> <identity> <file stem>). plan --env: that environment's own credentials
      (github-platform-<env>[-plan], github-provisioning-<env>) on its provisioning identity in every subscription and
      naming its name held in platform-config's history; --entra: every github-entra-<env> of the host's Entra
      provisioning identity outside the environments that host apps, a delete only once rg-<prefix>-entra-<env> holds no
      entra-<slug>-<env> record. A credential is deleted only when its issuer and expression name this instance's
      platform-config; --deletes gets one line per delete (subscription, group, identity, credential; tab-separated).
      Exit 1 when a credential couldn't be read; --env refuses an environment instance.yaml (or its default branch)
      still names, or that the history never named
  facts --instance <instance.yaml>
      key=value lines for instance.sh: subscriptions, regions, organisation, approvals.entraChanges,
      DNS zones, and the names of the deployments, groups and lock it reads or touches
  plan [--instance <instance.yaml>] [--format text|markdown|json] [--lang en|cs]
      every phase and step of onboarding (ADR-0072: src/onboarding/plan.ts), who does each and its
      command; --instance fills <host> and <prefix> and lists each environment; reads nothing else
  plan --format markdown --update <file>
      replaces the checklist between the onboarding-plan markers of <file> (docs/runbooks/onboard-instance.md)
  status --instance <instance.yaml> [--state <dir>] [--format text|json] [--lang en|cs]
      where onboarding stands: each step done, next (its exact commands), waiting (on whom), blocked (by
      which step) or unknown (why); the current phase and step and the next step. --state: the directory
      instance.sh status read Azure, Azure DevOps and the portal into (without it those steps are unknown)

  --outputs <env>=<file>: az deployment sub show -n bootstrap-<prefix>-<env> --query properties.outputs
  (tenant and subscription must be the instance's); --portal-outputs, --platform-outputs and
  --registration: the outputs of those deployments (az deployment ... show --query properties.outputs).

inputs, sync, facts, plan --instance and status check instance.yaml as platform validate instance does before they compute
a name: a file the current core rejects (an environment written before an ADR changed its names, say) exits 1 with the
findings (status reports them as the problem of its first step), never with an internal error.

Exit codes: 0 ok, 1 check failed or invalid input (one stderr line per problem), 2 usage or internal error.
`;

function report(cmd: string, e: unknown): number {
  const err = (msg: string): void => {
    process.stderr.write(neutralize(`platform ${cmd}: ${msg.replace(/\s*[\r\n]+\s*/g, " ")}`) + "\n");
  };
  if (e instanceof CheckFailed) {
    for (const p of e.problems) err(p);
    return 1;
  }
  if (e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
    err(`${(e as Error).message} Run "platform instance help" for usage.`);
    return 2;
  }
  err(`internal error: ${e instanceof Error ? e.message : String(e)}`);
  return 2;
}

const str = { type: "string" } as const;
const many = { type: "string", multiple: true } as const;

/** `platform instance <command>` */
export function cmdInstance(argv: string[]): number {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(INSTANCE_HELP);
    return command ? 0 : 2;
  }
  try {
    if (command === "inputs") {
      const { values, positionals } = parseArgs({
        args,
        strict: true,
        allowPositionals: true,
        options: {
          instance: str,
          env: str,
          pass: str,
          outputs: many,
          federation: str,
          github: str,
          "portal-outputs": str,
          "platform-outputs": str,
          "dev-redirect-uri": many,
          "existing-records-group": many,
          workspace: str,
          "workspace-location": str,
          "action-group": many,
          output: str,
        },
      });
      if (positionals.length !== 1) throw new UsageError(`inputs takes one template: ${INSTANCE_TEMPLATES.join(", ")}.`);
      if (!values.instance) throw new UsageError("missing --instance.");
      const out = instanceInputsFiles(positionals[0]!, {
        instance: values.instance,
        ...(values.outputs ? { outputs: values.outputs } : {}),
        ...(values.federation !== undefined ? { federation: values.federation } : {}),
        ...(values.github !== undefined ? { github: values.github } : {}),
        ...(values["portal-outputs"] !== undefined ? { portalOutputs: values["portal-outputs"] } : {}),
        ...(values["platform-outputs"] !== undefined ? { platformOutputs: values["platform-outputs"] } : {}),
        ...(values.env !== undefined ? { env: values.env } : {}),
        ...(values.pass !== undefined ? { pass: values.pass } : {}),
        ...(values["dev-redirect-uri"] ? { devRedirectUris: values["dev-redirect-uri"] } : {}),
        ...(values["existing-records-group"] ? { existingRecordsGroups: values["existing-records-group"] } : {}),
        ...(values.workspace !== undefined ? { workspace: values.workspace } : {}),
        ...(values["workspace-location"] !== undefined ? { workspaceLocation: values["workspace-location"] } : {}),
        ...(values["action-group"] ? { actionGroups: values["action-group"] } : {}),
      });
      if (values.output) writeJson(values.output, out);
      else process.stdout.write(neutralize(JSON.stringify(out, null, 2) + "\n"));
      return 0;
    }
    if (command === "sync") {
      const { values, positionals } = parseArgs({
        args,
        strict: true,
        allowPositionals: true,
        options: {
          instance: str,
          outputs: many,
          registration: str,
          "portal-outputs": str,
          "demo-registration": str,
          "github-apps": str,
          write: { type: "boolean", default: false },
        },
      });
      if (positionals.length) throw new UsageError("sync takes no positional arguments.");
      if (!values.instance) throw new UsageError("missing --instance.");
      process.stdout.write(
        neutralize(
          instanceSyncFiles({
            instance: values.instance,
            write: values.write,
            ...(values.outputs ? { outputs: values.outputs } : {}),
            ...(values.registration !== undefined ? { registration: values.registration } : {}),
            ...(values["portal-outputs"] !== undefined ? { portalOutputs: values["portal-outputs"] } : {}),
            ...(values["demo-registration"] !== undefined ? { demoRegistration: values["demo-registration"] } : {}),
            ...(values["github-apps"] !== undefined ? { githubApps: values["github-apps"] } : {}),
          }),
        ),
      );
      return 0;
    }
    if (command === "bootstrap-pass") {
      const { values, positionals } = parseArgs({
        args,
        strict: true,
        allowPositionals: true,
        options: { instance: str, env: str, pass: str, record: str, federation: str, "federation-unread": { type: "boolean", default: false }, output: str },
      });
      if (positionals.length) throw new UsageError("bootstrap-pass takes no positional arguments.");
      if (!values.instance) throw new UsageError("missing --instance.");
      if (!values.env) throw new UsageError("missing --env.");
      const d = bootstrapPassFiles({
        instance: values.instance,
        env: values.env,
        federationUnread: values["federation-unread"],
        ...(values.pass !== undefined ? { pass: values.pass } : {}),
        ...(values.record !== undefined ? { record: values.record } : {}),
        ...(values.federation !== undefined ? { federation: values.federation } : {}),
      });
      if (d.reason) process.stderr.write(neutralize(`Pass ${String(d.pass)}: ${d.reason}.`) + "\n");
      if (d.pass === 2 && d.federation && values.output) writeJson(values.output, { federation: d.federation });
      process.stdout.write(`${String(d.pass)}\n`);
      return 0;
    }
    if (command === "facts") {
      const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { instance: str } });
      if (positionals.length) throw new UsageError("facts takes no positional arguments.");
      if (!values.instance) throw new UsageError("missing --instance.");
      process.stdout.write(neutralize(formatFacts(instanceFacts(loadCheckedInstanceFile(values.instance)))));
      return 0;
    }
    if (command === "plan") {
      const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { instance: str, format: str, lang: str, update: str } });
      if (positionals.length) throw new UsageError("plan takes no positional arguments.");
      process.stdout.write(
        neutralize(
          instancePlan({
            ...(values.instance !== undefined ? { instance: values.instance } : {}),
            ...(values.format !== undefined ? { format: values.format } : {}),
            ...(values.lang !== undefined ? { lang: values.lang } : {}),
            ...(values.update !== undefined ? { update: values.update } : {}),
          }),
        ),
      );
      return 0;
    }
    if (command === "status") {
      const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { instance: str, state: str, format: str, lang: str } });
      if (positionals.length) throw new UsageError("status takes no positional arguments.");
      if (!values.instance) throw new UsageError("missing --instance.");
      const { text } = instanceStatus({
        instance: values.instance,
        ...(values.state !== undefined ? { state: values.state } : {}),
        ...(values.format !== undefined ? { format: values.format } : {}),
        ...(values.lang !== undefined ? { lang: values.lang } : {}),
      });
      process.stdout.write(neutralize(text));
      return 0;
    }
    if (command === "prune") {
      const [verb, ...rest] = args;
      if (verb !== "reads" && verb !== "plan") throw new UsageError("prune takes reads or plan.");
      const { values, positionals } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: { instance: str, state: str, env: str, entra: { type: "boolean" }, all: { type: "boolean" }, deletes: str },
      });
      if (positionals.length) throw new UsageError(`prune ${verb} takes no positional arguments.`);
      if (!values.instance || !values.state) throw new UsageError("missing --instance or --state.");
      const scope = pruneScope(values, verb === "reads");
      if (verb === "reads") {
        if (values.deletes !== undefined) throw new UsageError("--deletes is for prune plan.");
        process.stdout.write(neutralize(pruneReadsText(values.instance, values.state, scope)));
        return 0;
      }
      const r = prunePlanFiles(values.instance, values.state, scope as Exclude<typeof scope, "all">, values.deletes);
      process.stdout.write(neutralize(r.text));
      return r.exitCode;
    }
    throw new UsageError(`unknown command "${command.slice(0, 40)}"; commands: inputs, sync, bootstrap-pass, prune, facts, plan, status.`);
  } catch (e) {
    return report(`instance ${command}`, e);
  }
}
