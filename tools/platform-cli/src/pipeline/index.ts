import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";
import { ciProvider } from "../ci.js";
import { neutralize } from "../neutralize.js";
import { CheckFailed, UsageError, writeJson } from "./common.js";
import { classifyDeployError } from "./deploy-error.js";
import { environmentsCheck, formatEnvironmentsCheck } from "./environments-check.js";
import { checksBase, checksRun, checksRunOutputs, formatChecksBase, formatChecksRun } from "./checks-run.js";
import { deliveryCore, formatDeliveryCore } from "./delivery-core.js";
import { deliveryRun, deliveryRunOutputs, formatDeliveryRun } from "./delivery-run.js";
import { deliverySources, formatDeliverySources } from "./delivery-sources.js";
import { formatWebsiteRun, websiteRun } from "./website-run.js";
import { formatPortalTarget, formatRunSummary, instanceEnv, portalTarget, validateRun } from "./instance.js";
import { deployBranch, promoteBranch, releaseInputs } from "./manifest.js";
import { ociDigest } from "./oci.js";
import { formatPlatformNames, platformNames } from "./platform-names.js";
import { formatProvisioningNames, provisioningNames } from "./provisioning-names.js";
import { formatRecordCheck, formatRecordPlan, releaseRecordCheck, releaseRecordPlan } from "./record.js";
import { formatReleaseTemplate, releaseManifest, releaseParams, releaseTemplate } from "./release.js";
import { enforcementProblems, formatVerdict, scanGate, trivyDbAge } from "./scan.js";
import { retentionLease, verifySourceRun } from "./source.js";
import { configView, formatConfigView } from "./view.js";
import { formatWebsiteRecordCheck, formatWebsiteRecordPlan, websiteRecordCheck, websiteRecordPlan } from "./website-record.js";
import { secretProblems, websiteApp, websiteInputs, websiteManifest, websiteReleaseManifest, websiteSecrets, websiteUploadPlan, websiteVerify } from "./website.js";

export const PIPELINE_HELP = `platform pipeline <command>: helpers for the platform's delivery pipeline templates

  validate-run --instance <instance.yaml>
      env SAF_PARAMS_JSON, RESOURCES_REPOSITORIES_CORE_REF; checks the run parameters
  release-inputs --manifest <platform.yaml> --app-dir <dir> --slug <slug> --environments <json>
                 --instance <instance.yaml> --output <file>
  deploy-branch --manifest <platform.yaml> [--set-output <varName>]
      env RESOURCES_REPOSITORIES_APP_REF (GitHub: GITHUB_REF); prints true|false
  promote-branch --default-branch <ref> [--set-output <varName>]
      env RESOURCES_REPOSITORIES_APP_REF (GitHub: GITHUB_REF); prints true iff it equals the default branch
  oci-digest <layout-dir>                 prints the image manifest digest
  trivy-db-age --metadata <metadata.json> --max-age-hours <n>
  scan-gate --trivy <trivy.json> --instance <instance.yaml> --output <verdict.json> [--enforce]
  release-manifest --digest <d> --release-inputs <file> --verdict <file> --trivy-db-metadata <file>
                   --core-version <v> --output <file>
      env RESOURCES_REPOSITORIES_APP_VERSION, RESOURCES_REPOSITORIES_APP_REF, BUILD_BUILDID (GitHub: GITHUB_SHA,
      GITHUB_REF, GITHUB_RUN_ID)
  instance-env --instance <instance.yaml> --env <name> --output <file>
      the environment's subscription, region and promoteFrom, its naming input azureNames {convention, role, token} (ADR-0084) and hostsApps
  platform-names --instance <instance.yaml> --env <logical name> --output <file>
      the names of the environment's platform deploy (ADR-0084 section 7): .github.{workflow,inputs,planEnvironment,deployEnvironment,
      entraEnvironment,planCredential,deployCredential} and .azureDevOps.{pipelineYaml,pipeline,environment,serviceConnection}
  provisioning-names --instance <instance.yaml> --output <file>
      what GitHub's provisioning workflow takes from instance.yaml (ADR-0090 sections 1, 4, 13): .workflow (the caller),
      .environments (the pipeline's environment list), .hostEnvironment, .plan (the matrix of the plan's read: job, environment,
      promoteFrom, githubEnvironment, credential, artifact per environment), .automation (githubEnvironment and credential
      of the jobs that call GitHub as the automation App) and .githubEnvironments (what the run names)
  environments-check --instance <instance.yaml> --env <logical name> | --workflow provisioning|website|delivery
      env GITHUB_TOKEN (the job's token, actions: read), GITHUB_REPOSITORY (the instance's platform-config; a website's
      or an app's own repository with --workflow website or delivery, its instance.yaml config-view's, the host
      GITHUB_SERVER_URL); exit 1 unless every GitHub environment the platform workflow's run of <env>, the provisioning
      workflow's run, or a website's or an app's run names exists as the platform writes it: reviewers, self-review,
      deployment branches, can_admins_bypass false (ADR-0090 section 15; a field it can't read differs)
  portal-target --instance <instance.yaml> --output <file>
      {clientId, apiBaseUrl} of the portal API ('' when not set) for the deploy report step
  release-params --record <record.json> --manifest <release-manifest.json> --env <env.json> --units <core>/infra/app/units.json
                 --output <release.json>
      env BUILD_BUILDID and RESOURCES_REPOSITORIES_CORE_REF (GitHub: GITHUB_RUN_ID and SAF_CORE_REF, refs/tags/<the job
      core's tag>); coreVersion is the run's core release (tag saf-core), templateVersion the since of its unit release
      (tag saf-template, ADR-0092 section 1)
  release-template --units <core>/infra/app/units.json --app <app-current.json>
      env RESOURCES_REPOSITORIES_CORE_REF (GitHub: SAF_CORE_REF); deploy.sh's guard before it publishes or applies
      anything: exit 1 when the Container App's tag saf-template names a newer release template than the run's core
      applies (ADR-0092 section 1); without the tag, or with the same or an older one, exit 0
  classify-deploy-error --log <file>      prints retry|fail
  config-view --config-dir <new dir> [--output <file>]
      env SAF_PLATFORM (the view), SAF_PLATFORM_SHA256 (the repository's property saf-platform-view, read by the job),
      GITHUB_REPOSITORY; a GitHub app's or website's platform data (ADR-0090 section 8): exit 1 unless the hash matches
      and the view is this repository's; then writes instance.yaml, apps/<slug>/app.yaml and secrets-allowlist.json
      as delivery reads them; --output {slug, sha256, environmentNames, files}
  config-view --config-dir <new dir> --environment-names <json list>
      the build job's: only instance.yaml, with the instance's environment names (release-inputs)
  verify-source-run --run-id <n> --target <env> --promote-from <env|''> --default-branch <ref>
                    --target-kind prod|nonprod [--kind app|website] --output <source.json>
  retention-lease --run-id <n> --env <name> --days <n> --slug <slug> [--owner-prefix <p>]
      env SYSTEM_ACCESSTOKEN, SYSTEM_COLLECTIONURI, SYSTEM_TEAMPROJECTID, SYSTEM_DEFINITIONID
      (Azure DevOps REST API 7.1, the token only in the Authorization header)

  App release records (ADR-0081 section 4: a GitHub redeploy reads them instead of an earlier run):
  release-record --result <release-result.json> --manifest <release-manifest.json> --repository <saf-release/slug>
                 [--scan <trivy.json>] [--source <source.json>]
                 [--source-result <f> --source-record <f> --source-registry-id <id>]
                 [--out <empty dir> --annotation-file <f>] --output <plan.json>
      env the run ID; after deploy.sh: action push (a build environment's deliver; writes the record's three
      files and oras's annotation file), import (a promotion environment: the source's record of the run, by
      digest, from the registry naming gives the source, which its result must name) or none (a skipped deploy, a rollback), with the reason
  release-record-check --record-manifest <f> --record-digest <d> --run-id <n> --slug <slug> --target <env>
                       --target-kind prod|nonprod --promote-from <env|''> --default-branch <ref>
                       --found target|source --repository <saf-release/slug> [--files <dir> --output <source.json>
                       [--source-registry-id <id> --source-login-server <host> --image-repository <repo> --source-dir <dir>]]
      a record of run N, before the pull its manifest, then its files; the path (target: rollback, source:
      promotion) and the branch rules; writes source.json and, from the source, release-result.json and
      record.json into --source-dir

  Public websites (ADR-0080):
  website-app --app-yaml <apps/slug/app.yaml> --slug <slug> --output <file>
      kind website, generation and the index and 404 documents of the app definition
  website-inputs --manifest <platform.yaml> --app-dir <dir> --app-yaml <app.yaml> --slug <slug> --output <file>
      the folder public/, the documents and the generation (an npm build or another folder in platform.yaml: refused)
  website-manifest --content <dir> --inputs <website-inputs.json> --output <site-files.json>
      the content rules, the documents, every file's hash, type and cache class, the content hash
  website-verify --content <dir> --files <site-files.json> --manifest <release-manifest.json> [--app <website-app.json>]
      the extracted content is exactly site-files.json and the release manifest's content hash
  website-release-manifest --site-files <f> --inputs <f> --secrets <f> --target live|draft --core-version <v> --output <f>
      env RESOURCES_REPOSITORIES_APP_VERSION, RESOURCES_REPOSITORIES_APP_REF, BUILD_BUILDID (GitHub: GITHUB_SHA,
      GITHUB_REF, GITHUB_RUN_ID)
  delivery-run --config-dir <config-view's dir> --output <file>
      GitHub's delivery workflow (ADR-0090 sections 2, 8, 13 and 15): env GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID,
      GITHUB_REPOSITORY, GITHUB_ACTOR, GITHUB_TRIGGERING_ACTOR and the dispatch's SAF_INPUT_ACTION,
      SAF_INPUT_TARGET_ENVIRONMENT, SAF_INPUT_SOURCE_RUN_ID; a push of any branch delivers (ADR-0091 section 2: what
      it deploys is release-manifest.sh decide's, only the default branch promotes), the portal's dispatch on the
      default branch delivers again (deliver) or goes back to run N in one environment (redeploy; only from the
      portal's App, ADR-0081 section 5); a tag and anything else exit 1. --output: slug, action, targetEnvironment, sourceRunId,
      defaultBranch, environments, environmentNames and the matrix of each level job (deploy_1 .. deploy_4,
      preview_2 .. preview_4), each one line
  checks-base --config-dir <config-view's dir> --output <file>
      GitHub's check workflow saf-checks.yml (ADR-0091 section 3): env GITHUB_EVENT_NAME, GITHUB_BASE_REF,
      GITHUB_REPOSITORY; the app's default branch from the view, at whose tip the job reads the app's caller; anything
      but a pull request to it exit 1. --output: branch, ref (the same, percent-encoded for the query)
  checks-run --config-dir <config-view's dir> --caller <file> --caller-status <code> --core-version <tag> --output <file>
      GitHub's check workflow saf-checks.yml, which the organisation ruleset <prefix>-checks requires on a pull request
      (ADR-0083 section 4, ADR-0091 sections 3 and 4): env GITHUB_EVENT_NAME, GITHUB_BASE_REF, GITHUB_REPOSITORY; a pull
      request to the default branch of the run's app or website, anything else exit 1. An app whose caller (--caller,
      read at the tip of the default branch with HTTP status --caller-status) names this run's core (--core-version) is
      judged: the build and the scan; another core, or a website, passes with a notice; a caller missing, not the
      platform's or another repository's exit 1. --output: kind, judge (true or false), slug, appCore, environments and
      environmentNames (an app's run parameters when judged, else []), notice (one line, empty when judged)
  delivery-core --config-dir <config-view's dir> --core-tag <vX.Y.Z>
      GitHub's delivery workflow, the job check (ADR-0083 section 8, ADR-0091 section 3): env GITHUB_TOKEN (contents:
      read), GITHUB_REPOSITORY, GITHUB_SERVER_URL, GITHUB_REF; the run's core (the job core's tag) must be the release
      the caller file on the app's default branch names, else exit 1 (a branch made before the app's upgrade: merge the
      default branch into it); a missing caller, one that isn't this app's or a failed read exit 1 too
  delivery-sources --level <2-4> --action deliver|redeploy --preview <file> --deploy <file> --in <dir>
                   [--manifest <release-manifest.json> --manifest-sha256 <hex>] --output <file>
      GitHub's delivery workflow, the job sources-<n> (ADR-0090 section 2): check's matrices of level n narrowed to the
      entries whose source released this run's image in this attempt (release-result-<S> in --in: succeeded, this
      GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT, the manifest's digest; the manifest checked by its SHA-256); a redeploy's
      entries as they are. Only removes entries. --output: preview and deploy ({run, matrix}) and the dropped entries
  website-run --config-dir <config-view's dir> --output <file>
      GitHub's website workflow (ADR-0090 sections 9 and 10): env GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_RUN_ID,
      GITHUB_REPOSITORY, GITHUB_ACTOR, GITHUB_TRIGGERING_ACTOR and the dispatch's SAF_INPUT_ACTION,
      SAF_INPUT_TARGET_ENVIRONMENT, SAF_INPUT_SOURCE_RUN_ID; a push to the default branch publishes live, to draft the
      draft, a dispatch on the default branch (only from the portal's App, ADR-0081 section 5) publishes live again
      (deliver) or goes back to run N (redeploy); anything else exit 1. --output: slug, environment,
      target, action, githubEnvironment, resultArtifact, sourceRunId, defaultBranch
  website-secrets --trivy <trivy-secrets.json> --output <file>
      fails on any secret Trivy found in the content (never prints the secret)
  website-upload-plan --content <dir> --files <site-files.json> --existing <names.json> --stage <dir> --output <plan.json>
      staging folders per Content-Type and Cache-Control (HTML last) and the stale blobs of $web
  website-record --result <release-result.json> --manifest <release-manifest.json> --site-files <site-files.json>
                 --site <site.tar> --slug <slug> --environment <env> --account <live account> --out <empty dir>
                 --output <plan.json> [--source-run-id <n>]
      env the run ID; after website-deploy.sh (GitHub, ADR-0090 section 10): write (a live publish of this run that
      succeeded: the four files and record.json into --out, record.json last in the plan), refresh (a going back to
      run --source-run-id that succeeded: renew that run's record) or none (a draft, a publish that published
      nothing), with the reason
  website-record-check --record <record.json> --run-id <n> --slug <slug> --environment <env> --account <live account>
                       --default-branch <ref> --output <file> (--listing <blob list.json> | --files <dir>)
      going back to run N: its record.json against the folder's listing (--output: the files to download), then with
      --files the downloaded files against it (--output: source.json, path rollback)

Exit codes: 0 ok, 1 check failed (one stderr line per problem), 2 usage or internal error.
`;

/** `problems`: printed after the outputs are written; the command then exits 1. */
type Out = { stdout: string; json?: unknown; problems?: string[] };
type Values = Record<string, string | boolean | undefined>;

interface CommandSpec {
  options: NonNullable<ParseArgsConfig["options"]>;
  /** Supports --set-output: stdout is "true\n" or "false\n" and becomes an output variable. */
  setOutput?: boolean;
  /** Required options that may be given as an empty string. */
  allowEmpty?: string[];
  required: string[];
  positionals?: number;
  run: (v: Values, positionals: string[], env: NodeJS.ProcessEnv) => Out | Promise<Out>;
}

const str = { type: "string" } as const;

const COMMANDS: Record<string, CommandSpec> = {
  "validate-run": {
    options: { instance: str },
    required: ["instance"],
    run: (v, _p, env) => ({ stdout: formatRunSummary(validateRun({ instance: v.instance as string }, env)) }),
  },
  "release-inputs": {
    options: { manifest: str, "app-dir": str, slug: str, environments: str, instance: str, output: str },
    required: ["manifest", "app-dir", "slug", "environments", "instance", "output"],
    run: (v) => {
      const r = releaseInputs({
        manifest: v.manifest as string,
        appDir: v["app-dir"] as string,
        slug: v.slug as string,
        environments: v.environments as string,
        instance: v.instance as string,
      });
      const warnings = r.warnings.map((w) => `WARNING  ${w}\n`).join("");
      return { stdout: `${warnings}OK  release inputs for ${r.slug}: environments ${Object.keys(r.environments).join(", ")}; deploy branches ${r.deployBranches.join(" ")}\n`, json: r };
    },
  },
  "deploy-branch": {
    options: { manifest: str, "set-output": str },
    required: ["manifest"],
    setOutput: true,
    run: (v, _p, env) => ({ stdout: deployBranch({ manifest: v.manifest as string }, env) ? "true\n" : "false\n" }),
  },
  "promote-branch": {
    options: { "default-branch": str, "set-output": str },
    required: ["default-branch"],
    setOutput: true,
    run: (v, _p, env) => ({ stdout: promoteBranch({ defaultBranch: v["default-branch"] as string }, env) ? "true\n" : "false\n" }),
  },
  "oci-digest": {
    options: {},
    required: [],
    positionals: 1,
    run: (_v, p) => ({ stdout: `${ociDigest(p[0] as string)}\n` }),
  },
  "trivy-db-age": {
    options: { metadata: str, "max-age-hours": str },
    required: ["metadata", "max-age-hours"],
    run: (v) => {
      const raw = v["max-age-hours"] as string;
      const hours = Number(raw);
      if (!/^\d+(\.\d+)?$/.test(raw) || !(hours > 0)) throw new UsageError("--max-age-hours must be a positive number.");
      return { stdout: `${trivyDbAge({ metadata: v.metadata as string, maxAgeHours: hours })}\n` };
    },
  },
  "scan-gate": {
    options: { trivy: str, instance: str, output: str, enforce: { type: "boolean" } },
    required: ["trivy", "instance", "output"],
    run: (v) => {
      const verdict = scanGate({ trivy: v.trivy as string, instance: v.instance as string });
      return { stdout: formatVerdict(verdict), json: verdict, ...(v.enforce ? { problems: enforcementProblems(verdict) } : {}) };
    },
  },
  "release-manifest": {
    options: { digest: str, "release-inputs": str, verdict: str, "trivy-db-metadata": str, "core-version": str, output: str },
    required: ["digest", "release-inputs", "verdict", "trivy-db-metadata", "core-version", "output"],
    run: (v, _p, env) => {
      const m = releaseManifest(
        {
          digest: v.digest as string,
          releaseInputs: v["release-inputs"] as string,
          verdict: v.verdict as string,
          trivyDbMetadata: v["trivy-db-metadata"] as string,
          coreVersion: v["core-version"] as string,
        },
        env,
      );
      return { stdout: `OK  release manifest: ${m.slug} ${m.commit} ${m.digest} (run ${m.runId})\n`, json: m };
    },
  },
  "instance-env": {
    options: { instance: str, env: str, output: str },
    required: ["instance", "env", "output"],
    run: (v) => {
      const e = instanceEnv({ instance: v.instance as string, env: v.env as string });
      return { stdout: `OK  environment ${e.name} (${e.kind}), region ${e.region}\n`, json: e };
    },
  },
  "platform-names": {
    options: { instance: str, env: str, output: str },
    required: ["instance", "env", "output"],
    run: (v) => {
      const n = platformNames({ instance: v.instance as string, env: v.env as string });
      return { stdout: formatPlatformNames(n), json: n };
    },
  },
  "provisioning-names": {
    options: { instance: str, output: str },
    required: ["instance", "output"],
    run: (v) => {
      const n = provisioningNames({ instance: v.instance as string });
      return { stdout: formatProvisioningNames(n), json: n };
    },
  },
  "environments-check": {
    options: { instance: str, env: str, workflow: str },
    required: ["instance"],
    run: async (v, _p, env) => {
      const r = await environmentsCheck(
        { instance: v.instance as string, ...(typeof v.env === "string" ? { env: v.env } : {}), ...(typeof v.workflow === "string" ? { workflow: v.workflow } : {}) },
        env,
      );
      return { stdout: formatEnvironmentsCheck(r), problems: r.problems };
    },
  },
  "portal-target": {
    options: { instance: str, output: str },
    required: ["instance", "output"],
    run: (v) => {
      const t = portalTarget({ instance: v.instance as string });
      return { stdout: formatPortalTarget(t), json: t };
    },
  },
  "release-params": {
    options: { record: str, manifest: str, env: str, units: str, output: str },
    required: ["record", "manifest", "env", "units", "output"],
    run: (v, _p, env) => {
      const p = releaseParams({ record: v.record as string, manifest: v.manifest as string, env: v.env as string, units: v.units as string }, env);
      return { stdout: `OK  release parameters: ${p.slug} in ${p.environmentName}, generation ${p.generation}, image ${p.image.digest}, core ${p.coreVersion}, release template ${p.templateVersion}\n`, json: p };
    },
  },
  "release-template": {
    options: { units: str, app: str },
    required: ["units", "app"],
    run: (v, _p, env) => ({ stdout: formatReleaseTemplate(releaseTemplate({ units: v.units as string, app: v.app as string }, env)) }),
  },
  "verify-source-run": {
    options: { "run-id": str, target: str, "promote-from": str, "default-branch": str, "target-kind": str, kind: str, output: str },
    required: ["run-id", "target", "promote-from", "default-branch", "target-kind", "output"],
    allowEmpty: ["promote-from"],
    run: async (v, _p, env) => {
      const s = await verifySourceRun(
        {
          runId: v["run-id"] as string,
          target: v.target as string,
          promoteFrom: v["promote-from"] as string,
          defaultBranch: v["default-branch"] as string,
          targetKind: v["target-kind"] as string,
          ...(typeof v.kind === "string" ? { kind: v.kind } : {}),
        },
        env,
      );
      return { stdout: `OK  run ${s.runId} (${s.commit}, ${s.appRef}) may be deployed to ${v.target as string}: ${s.path}\n`, json: s };
    },
  },
  "release-record": {
    options: { result: str, manifest: str, repository: str, scan: str, source: str, "source-result": str, "source-record": str, "source-registry-id": str, out: str, "annotation-file": str, output: str },
    required: ["result", "manifest", "repository", "output"],
    run: (v, _p, env) => {
      const p = releaseRecordPlan(
        {
          result: v.result as string,
          manifest: v.manifest as string,
          repository: v.repository as string,
          ...(typeof v.scan === "string" ? { scan: v.scan } : {}),
          ...(typeof v.source === "string" ? { source: v.source } : {}),
          ...(typeof v["source-result"] === "string" ? { sourceResult: v["source-result"] } : {}),
          ...(typeof v["source-record"] === "string" ? { sourceRecord: v["source-record"] } : {}),
          ...(typeof v["source-registry-id"] === "string" ? { sourceRegistryId: v["source-registry-id"] } : {}),
          ...(typeof v.out === "string" ? { out: v.out } : {}),
          ...(typeof v["annotation-file"] === "string" ? { annotationFile: v["annotation-file"] } : {}),
        },
        env,
      );
      return { stdout: formatRecordPlan(p), json: p };
    },
  },
  "release-record-check": {
    options: {
      "record-manifest": str, "record-digest": str, files: str, "run-id": str, slug: str, target: str, "target-kind": str,
      "promote-from": str, "default-branch": str, found: str, repository: str, "source-registry-id": str,
      "source-login-server": str, "image-repository": str, "source-dir": str, output: str,
    },
    required: ["record-manifest", "record-digest", "run-id", "slug", "target", "target-kind", "promote-from", "default-branch", "found", "repository"],
    allowEmpty: ["promote-from"],
    run: (v) => {
      if ((typeof v.files === "string") !== (typeof v.output === "string")) throw new UsageError("--files and --output go together.");
      const a = {
        recordManifest: v["record-manifest"] as string,
        recordDigest: v["record-digest"] as string,
        runId: v["run-id"] as string,
        slug: v.slug as string,
        target: v.target as string,
        targetKind: v["target-kind"] as string,
        promoteFrom: v["promote-from"] as string,
        defaultBranch: v["default-branch"] as string,
        found: v.found as string,
        repository: v.repository as string,
        ...(typeof v.files === "string" ? { files: v.files } : {}),
        ...(typeof v["source-registry-id"] === "string" ? { sourceRegistryId: v["source-registry-id"] } : {}),
        ...(typeof v["source-login-server"] === "string" ? { sourceLoginServer: v["source-login-server"] } : {}),
        ...(typeof v["image-repository"] === "string" ? { imageRepository: v["image-repository"] } : {}),
        ...(typeof v["source-dir"] === "string" ? { sourceDir: v["source-dir"] } : {}),
      };
      const c = releaseRecordCheck(a);
      return { stdout: formatRecordCheck(a, c), ...(c.source ? { json: c.source } : {}) };
    },
  },
  "retention-lease": {
    options: { "run-id": str, env: str, days: str, slug: str, "owner-prefix": str },
    required: ["run-id", "env", "days", "slug"],
    run: async (v, _p, env) => {
      const l = await retentionLease(
        {
          runId: v["run-id"] as string,
          env: v.env as string,
          days: v.days as string,
          slug: v.slug as string,
          ownerPrefix: (v["owner-prefix"] as string | undefined) ?? "saf-deployed",
        },
        env,
      );
      return { stdout: `OK  retention lease ${l.leaseId} ${l.action} for run ${l.runId} (${l.ownerId}), valid until ${l.validUntil ?? "unknown"}\n` };
    },
  },
  "website-record": {
    options: { result: str, manifest: str, "site-files": str, site: str, slug: str, environment: str, account: str, out: str, output: str, "source-run-id": str },
    required: ["result", "manifest", "site-files", "site", "slug", "environment", "account", "out", "output"],
    run: (v, _p, env) => {
      const p = websiteRecordPlan(
        {
          result: v.result as string,
          manifest: v.manifest as string,
          siteFiles: v["site-files"] as string,
          site: v.site as string,
          slug: v.slug as string,
          environment: v.environment as string,
          account: v.account as string,
          out: v.out as string,
          ...(typeof v["source-run-id"] === "string" ? { sourceRunId: v["source-run-id"] } : {}),
        },
        env,
      );
      return { stdout: formatWebsiteRecordPlan(p), json: p };
    },
  },
  "website-record-check": {
    options: { record: str, "run-id": str, slug: str, environment: str, account: str, "default-branch": str, listing: str, files: str, output: str },
    required: ["record", "run-id", "slug", "environment", "account", "default-branch", "output"],
    run: (v) => {
      const a = {
        record: v.record as string,
        runId: v["run-id"] as string,
        slug: v.slug as string,
        environment: v.environment as string,
        account: v.account as string,
        defaultBranch: v["default-branch"] as string,
        ...(typeof v.listing === "string" ? { listing: v.listing } : {}),
        ...(typeof v.files === "string" ? { files: v.files } : {}),
      };
      const c = websiteRecordCheck(a);
      return { stdout: formatWebsiteRecordCheck(a, c), json: c.stage === "record" ? { runId: c.runId, files: c.files } : c.source };
    },
  },
  "delivery-run": {
    options: { "config-dir": str, output: str },
    required: ["config-dir", "output"],
    run: (v, _p, env) => {
      const r = deliveryRun({ configDir: v["config-dir"] as string }, env);
      return { stdout: formatDeliveryRun(r), json: deliveryRunOutputs(r) };
    },
  },
  "checks-base": {
    options: { "config-dir": str, output: str },
    required: ["config-dir", "output"],
    run: (v, _p, env) => {
      const b = checksBase({ configDir: v["config-dir"] as string }, env);
      return { stdout: formatChecksBase(b), json: b };
    },
  },
  "checks-run": {
    options: { "config-dir": str, caller: str, "caller-status": str, "core-version": str, output: str },
    required: ["config-dir", "caller", "caller-status", "core-version", "output"],
    run: (v, _p, env) => {
      const r = checksRun(
        { configDir: v["config-dir"] as string, caller: v.caller as string, callerStatus: v["caller-status"] as string, coreVersion: v["core-version"] as string },
        env,
      );
      return { stdout: formatChecksRun(r), json: checksRunOutputs(r) };
    },
  },
  "delivery-core": {
    options: { "config-dir": str, "core-tag": str },
    required: ["config-dir", "core-tag"],
    run: async (v, _p, env) => {
      const r = await deliveryCore({ configDir: v["config-dir"] as string, coreTag: v["core-tag"] as string }, env);
      return { stdout: formatDeliveryCore(r) };
    },
  },
  "delivery-sources": {
    options: { level: str, action: str, preview: str, deploy: str, in: str, manifest: str, "manifest-sha256": str, output: str },
    required: ["level", "action", "preview", "deploy", "in", "output"],
    run: (v, _p, env) => {
      const s = deliverySources(
        {
          level: v.level as string,
          action: v.action as string,
          preview: v.preview as string,
          deploy: v.deploy as string,
          in: v.in as string,
          ...(typeof v.manifest === "string" ? { manifest: v.manifest } : {}),
          ...(typeof v["manifest-sha256"] === "string" ? { manifestSha256: v["manifest-sha256"] } : {}),
        },
        env,
      );
      return { stdout: formatDeliverySources(s), json: { preview: s.preview, deploy: s.deploy, dropped: s.dropped } };
    },
  },
  "website-run": {
    options: { "config-dir": str, output: str },
    required: ["config-dir", "output"],
    run: (v, _p, env) => {
      const r = websiteRun({ configDir: v["config-dir"] as string }, env);
      return { stdout: formatWebsiteRun(r), json: r };
    },
  },
  "website-app": {
    options: { "app-yaml": str, slug: str, output: str },
    required: ["app-yaml", "slug", "output"],
    run: (v) => {
      const a = websiteApp({ appYaml: v["app-yaml"] as string, slug: v.slug as string });
      return { stdout: `OK  website ${a.slug}: generation ${a.generation}, documents ${a.indexDocument} and ${a.notFoundDocument}\n`, json: a };
    },
  },
  "website-inputs": {
    options: { manifest: str, "app-dir": str, "app-yaml": str, slug: str, output: str },
    required: ["manifest", "app-dir", "app-yaml", "slug", "output"],
    run: (v) => {
      const w = websiteInputs({ manifest: v.manifest as string, appDir: v["app-dir"] as string, appYaml: v["app-yaml"] as string, slug: v.slug as string });
      return { stdout: `OK  website inputs for ${w.slug}: the folder ${w.output}\n`, json: w };
    },
  },
  "website-manifest": {
    options: { content: str, inputs: str, output: str },
    required: ["content", "inputs", "output"],
    run: (v) => {
      const f = websiteManifest({ content: v.content as string, inputs: v.inputs as string });
      return { stdout: `OK  website content: ${f.count} files, ${f.bytes} bytes, ${f.contentHash}\n`, json: f };
    },
  },
  "website-verify": {
    options: { content: str, files: str, manifest: str, app: str },
    required: ["content", "files", "manifest"],
    run: (v) => {
      const f = websiteVerify({ content: v.content as string, files: v.files as string, manifest: v.manifest as string, ...(typeof v.app === "string" ? { app: v.app } : {}) });
      return { stdout: `OK  the content is ${f.contentHash} (${f.count} files)\n` };
    },
  },
  "website-release-manifest": {
    options: { "site-files": str, inputs: str, secrets: str, target: str, "core-version": str, output: str },
    required: ["site-files", "inputs", "secrets", "target", "core-version", "output"],
    run: (v, _p, env) => {
      const m = websiteReleaseManifest(
        {
          siteFiles: v["site-files"] as string,
          inputs: v.inputs as string,
          secrets: v.secrets as string,
          target: v.target as string,
          coreVersion: v["core-version"] as string,
        },
        env,
      );
      return { stdout: `OK  release manifest: website ${m.slug} (${m.target}) ${m.commit} ${m.contentHash} (run ${m.runId})\n`, json: m };
    },
  },
  "website-secrets": {
    options: { trivy: str, output: str },
    required: ["trivy", "output"],
    run: (v) => {
      const r = websiteSecrets({ trivy: v.trivy as string });
      return { stdout: r.count ? `BLOCKED  ${r.count} secret(s) in the website's content\n` : "PASS  no secret in the website's content\n", json: r, problems: secretProblems(r) };
    },
  },
  "website-upload-plan": {
    options: { content: str, files: str, existing: str, stage: str, output: str },
    required: ["content", "files", "existing", "stage", "output"],
    run: (v) => {
      const p = websiteUploadPlan({ content: v.content as string, files: v.files as string, existing: v.existing as string, stage: v.stage as string });
      return { stdout: `OK  upload plan: ${p.uploaded} file(s) to upload in ${p.batches.length} batch(es), ${p.unchanged} unchanged, ${p.delete.length} blob(s) to delete${p.ignored ? `, ${p.ignored} left alone` : ""}\n`, json: p };
    },
  },
  "config-view": {
    options: { "config-dir": str, "environment-names": str, output: str },
    required: ["config-dir"],
    run: (v, _p, env) => {
      const names = v["environment-names"];
      const r = configView({ configDir: v["config-dir"] as string, ...(typeof names === "string" ? { environmentNames: names } : {}) }, env);
      return { stdout: formatConfigView(r), ...(typeof v.output === "string" ? { json: r } : {}) };
    },
  },
  "classify-deploy-error": {
    options: { log: str },
    required: ["log"],
    run: (v) => ({ stdout: `${classifyDeployError({ log: v.log as string })}\n` }),
  },
};

function oneLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, " ");
}

/**
 * Runs `platform pipeline <command>`. Everything printed is neutralised (no Azure DevOps logging
 * commands), except the single output-variable line of `deploy-branch` / `promote-branch --set-output`.
 */
export async function cmdPipeline(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...args] = argv;
  const err = (cmd: string, msg: string): void => {
    process.stderr.write(neutralize(`platform pipeline ${cmd}: ${oneLine(msg)}`) + "\n");
  };
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(PIPELINE_HELP);
    return command ? 0 : 2;
  }
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!spec) {
    err(neutralize(command.slice(0, 60)), `unknown command. Commands: ${Object.keys(COMMANDS).join(", ")}.`);
    return 2;
  }
  try {
    let parsed;
    try {
      parsed = parseArgs({ args, options: spec.options, allowPositionals: Boolean(spec.positionals), strict: true });
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    const values = parsed.values as Values;
    const missing = spec.required.filter((k) => typeof values[k] !== "string" || (values[k] === "" && !spec.allowEmpty?.includes(k)));
    if (missing.length) throw new UsageError(`missing ${missing.map((m) => `--${m}`).join(", ")}.`);
    if ((spec.positionals ?? 0) !== parsed.positionals.length) {
      throw new UsageError(spec.positionals ? `expects exactly ${spec.positionals} argument(s).` : "takes no positional arguments.");
    }
    const setOutput = spec.setOutput ? values["set-output"] : undefined;
    if (typeof setOutput === "string" && !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(setOutput)) {
      throw new UsageError("--set-output must be a variable name (letters, digits, underscores).");
    }
    const out = await spec.run(values, parsed.positionals, env);
    if (out.json !== undefined) writeJson(values.output as string, out.json);
    process.stdout.write(neutralize(out.stdout));
    if (typeof setOutput === "string") {
      // The only command the CLI emits: name validated above, value is true|false. On GitHub a step output
      // (ADR-0081 section 4, as scripts/ci.sh saf_ci_output).
      const value = out.stdout.trim() === "true" ? "true" : "false";
      if (ciProvider(env) === "github") {
        const file = env.GITHUB_OUTPUT;
        if (!file) throw new CheckFailed(["GITHUB_OUTPUT is not set."]);
        appendFileSync(file, `${setOutput}=${value}\n`);
      } else {
        process.stdout.write(`##vso[task.setvariable variable=${setOutput};isoutput=true]${value}\n`);
      }
    }
    if (out.problems?.length) {
      for (const p of out.problems) err(command, p);
      return 1;
    }
    return 0;
  } catch (e) {
    if (e instanceof CheckFailed) {
      for (const p of e.problems) err(command, p);
      return 1;
    }
    if (e instanceof UsageError) {
      err(command, `${e.message} Run "platform pipeline help" for usage.`);
      return 2;
    }
    err(command, `internal error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}
