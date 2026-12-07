import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { formatItems, parseItemRows } from "../src/ado/steps.js";
import type { Item } from "../src/ado/steps.js";
import { onboardingInstance } from "../src/instance/onboarding.js";
import { deploymentOutputs } from "../src/instance/inputs.js";
import {
  ACTORS,
  AI_GUIDE_FILES,
  dependenciesOf,
  stepsFor,
  CHECKS,
  CHECK_IDS,
  CONDITIONS,
  GATES,
  PHASES,
  PLAN_BLOCK_END,
  PLAN_BLOCK_START,
  APP_ENVIRONMENTS_STEP_ID,
  APP_ENVIRONMENT_KEYS,
  SETTINGS_SECTIONS,
  SETUP_PROGRESS_KEYS,
  STEPS,
  TASK_CONDITIONS,
  aiGuideFiles,
  appEnvironmentTasks,
  evaluateOnboarding,
  planBlockOf,
  planMarkdownBlock,
  setupDecisionSteps,
  stepById,
  statusText,
  titleParts,
} from "../src/onboarding/index.js";
import type { DeploymentRead, OnboardingInstance, OnboardingReport, OnboardingState, Text } from "../src/onboarding/index.js";
import { parseInstanceText } from "../src/provisioning/model.js";
import { FIXTURES, PKG_ROOT, REPO_ROOT, cli, tmp } from "./helpers.js";
import { NEEDS_SYMLINKS } from "./symlinks.js";

// The onboarding plan, instance.sh plan|status's CLI side and the AI guide in platform-config (ADR-0072).
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
const GITHUB_EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.github.example.yaml");
const RUNBOOK = join(REPO_ROOT, "docs", "runbooks", "onboard-instance.md");
const S = join(FIXTURES, "instance");
const read = (f: string): Doc => JSON.parse(readFileSync(f, "utf8")) as Doc;
const inst = (): OnboardingInstance => onboardingInstance(parseInstanceText(readFileSync(EXAMPLE, "utf8")));

/** The step IDs and how each is decided: never renumbered or reused (a new step gets a new ID). */
const PINNED: [string, string][] = [
  ["B01", "instance-valid"],
  ["B02", "confirmed"],
  ["B03", "login"],
  ["B04", "providers"],
  ["B05", "network-approvals"],
  ["B06", "confirmed"],
  ["B07", "confirmed"],
  ["B08", "dns-zones"],
  ["B09", "ado-projects"],
  ["B10", "ado-config"],
  ["B11", "core-tag"],
  ["B33", "github-organization"],
  ["B34", "github-teams"],
  ["B35", "github-core"],
  ["B36", "github-config"],
  ["B12", "bootstrap-host"],
  ["B13", "bootstrap-others"],
  ["B37", "github-environments"],
  ["B14", "dns-roles"],
  ["B15", "instance-principals"],
  ["B16", "deployment-entra-permissions"],
  ["B38", "github-apps"],
  ["B39", "github-signers"],
  ["B17", "confirmed"],
  ["B18", "ado-connections"],
  ["B19", "bootstrap-federation"],
  ["B20", "deployment-roles"],
  ["B21", "ado-pipeline"],
  ["B22", "ado-grants"],
  ["B23", "ado-policies"],
  ["B24", "entra-pull-request"],
  ["B25", "deployment-platform"],
  ["B40", "deployment-platform"],
  ["B26", "deployment-audit-alert"],
  ["B27", "deployment-portal"],
  ["B41", "deployment-portal"],
  ["B28", "deployment-portal-registration"],
  ["B29", "instance-portal"],
  ["B30", "portal-app"],
  ["B42", "portal-app"],
  ["B31", "portal-ready"],
  ["B32", "first-app"],
  ["S01", "email-setting"],
  ["S02", "setup-step"],
  ["S03", "setup-step"],
  ["S04", "setup-step"],
  ["S05", "setup-step"],
  ["S06", "app-environment"],
];

const PLACEHOLDERS = new Set(["host", "env", "platform-env", "platform-host", "pipeline-env", "pipeline-host", "prefix", "portal-url", "portal-client-id", "portal-object-id", "sender", "scope", "branch", "the identity team's action group"]);

function texts(): [string, Text][] {
  const out: [string, Text][] = [];
  for (const p of PHASES) out.push([`phase ${p.id} title`, p.title], [`phase ${p.id} description`, p.description]);
  for (const [k, t] of Object.entries(ACTORS)) out.push([`actor ${k}`, t]);
  for (const [k, t] of Object.entries(GATES)) out.push([`gate ${k}`, t]);
  for (const [k, t] of Object.entries(CONDITIONS)) out.push([`condition ${k}`, t]);
  for (const [k, t] of Object.entries(TASK_CONDITIONS)) out.push([`task condition ${k}`, t]);
  for (const [k, t] of Object.entries(SETTINGS_SECTIONS)) out.push([`settings section ${k}`, t]);
  for (const s of STEPS) {
    out.push([`${s.id} title`, s.title]);
    if (s.needs) out.push([`${s.id} needs`, s.needs]);
    if (s.action) out.push([`${s.id} action`, s.action]);
    for (const [i, t] of (s.tasks ?? []).entries()) {
      out.push([`${s.id} task ${i + 1}`, t.title]);
      if (t.needs) out.push([`${s.id} task ${i + 1} needs`, t.needs]);
    }
    for (const card of s.settings ?? []) out.push([`${s.id} card ${card.id}`, card.title]);
  }
  return out;
}

describe("the onboarding plan (src/onboarding/plan.ts)", () => {
  it("step IDs are unique, stable (pinned with their checks) and name their phase", () => {
    assert.deepEqual(
      STEPS.map((s) => [s.id, s.done]),
      PINNED,
    );
    assert.equal(new Set(STEPS.map((s) => s.id)).size, STEPS.length);
    for (const s of STEPS) assert.equal(s.id[0], s.phase === "base" ? "B" : "S", s.id);
    // The phases in order: no base step after a setup step.
    const phases = STEPS.map((s) => PHASES.findIndex((p) => p.id === s.phase));
    assert.deepEqual(phases, [...phases].sort((a, b) => a - b));
  });

  it("dependencies exist and come earlier (so they are acyclic); every step but B01 leads back to it", () => {
    for (const [i, s] of STEPS.entries()) {
      for (const d of s.dependsOn) {
        const at = STEPS.findIndex((x) => x.id === d);
        assert.ok(at >= 0, `${s.id} depends on the unknown step ${d}`);
        assert.ok(at < i, `${s.id} depends on ${d}, which comes after it`);
      }
      assert.equal(new Set(s.dependsOn).size, s.dependsOn.length, `${s.id} names a dependency twice`);
    }
    const reaches = (id: string): boolean => id === "B01" || stepById(id)!.dependsOn.some(reaches);
    for (const s of STEPS) assert.ok(reaches(s.id), s.id);
  });

  it("each provider's plan (ADR-0081): its own steps, every dependency in it and earlier; GitHub steps stand for their Azure DevOps twins", () => {
    for (const provider of ["azureDevOps", "github"] as const) {
      const plan = stepsFor(provider);
      for (const [i, s] of plan.entries()) {
        assert.ok(!s.provider || s.provider === provider, `${provider}: ${s.id} is a ${s.provider} step`);
        for (const d of dependenciesOf(s, provider)) {
          const at = plan.findIndex((x) => x.id === d);
          assert.ok(at >= 0 && at < i, `${provider}: ${s.id} depends on ${d}, not earlier in this plan`);
        }
      }
    }
    // Azure DevOps: every step but the GitHub ones, as before ADR-0081.
    assert.deepEqual(stepsFor("azureDevOps").map((s) => s.id), STEPS.filter((s) => s.provider !== "github").map((s) => s.id));
    // GitHub: the organisation's objects, the Apps and their signers instead of projects, connections and pipelines; the
    // platform workflow's runs (B40 to B42) instead of the platform pipeline's.
    assert.deepEqual(stepsFor("github").map((s) => s.id), [
      "B01", "B02", "B03", "B04", "B05", "B06", "B08", "B33", "B34", "B35", "B36", "B12", "B13", "B37", "B14", "B15", "B16", "B38", "B39", "B20",
      "B40", "B26", "B41", "B28", "B29", "B42", "B31", "B32", "S01", "S02", "S03", "S04", "S05", "S06",
    ]);
    for (const [ado, gh] of [["B07", "B33"], ["B09", "B34"], ["B10", "B36"], ["B11", "B35"], ["B22", "B39"], ["B25", "B40"], ["B27", "B41"], ["B30", "B42"]] as const) assert.equal(stepById(ado)!.twin, gh);
    assert.deepEqual(dependenciesOf(stepById("B15")!, "github"), ["B36", "B12"]);
    // A bootstrap reads platform-config's IDs for its federated credentials, so on GitHub it waits for it.
    assert.deepEqual(dependenciesOf(stepById("B12")!, "github"), ["B04", "B36"]);
    assert.deepEqual(dependenciesOf(stepById("B12")!, "azureDevOps"), ["B04"]);
    // The host's platform workflow runs the portal's pass 2 once portal.clientId is set: it needs the Apps and their signers.
    assert.ok(dependenciesOf(stepById("B40")!, "github").includes("B39"));
  });

  it("every text has English and Czech, and they differ", () => {
    for (const [what, t] of texts()) {
      assert.ok(t.en.trim(), `${what}: no English`);
      assert.ok(t.cs.trim(), `${what}: no Czech`);
      assert.notEqual(t.en, t.cs, `${what}: the Czech is the English`);
    }
  });

  it("every check is described, every described check used; commands use known placeholders; per-environment steps use <env>", () => {
    assert.deepEqual(Object.keys(CHECKS).sort(), [...CHECK_IDS].sort());
    assert.deepEqual([...new Set(STEPS.map((s) => s.done))].sort(), [...CHECK_IDS].sort());
    for (const s of STEPS) {
      const all = [...s.commands, ...(s.tasks ?? []).flatMap((t) => t.commands)].map((c) => c.run);
      const tasks = [...(s.tasks ?? []).flatMap((t) => [t.needs?.en ?? "", t.pipeline ?? ""])];
      for (const t of [...all, ...tasks, s.action?.en ?? "", s.needs?.en ?? "", s.pipeline ?? ""]) {
        for (const m of t.matchAll(/<([^<>]+)>/g)) assert.ok(PLACEHOLDERS.has(m[1]!), `${s.id}: unknown placeholder <${m[1]}>`);
      }
      // <platform-env> and <pipeline-env> are the environment too (the names of its platform deploy, ADR-0084 section 7).
      const perEnv = /<(env|platform-env|pipeline-env)>/;
      if (s.forEach) assert.ok(all.some((c) => perEnv.test(c)) || perEnv.test(s.pipeline ?? ""), `${s.id} runs per environment but names no <env>`);
      // A command that changes something is marked, so the AI guide asks first.
      for (const c of [...s.commands, ...(s.tasks ?? []).flatMap((t) => t.commands)]) if (/\s--apply\b/.test(c.run)) assert.equal(c.changes, true, `${s.id}: ${c.run}`);
      assert.ok(s.commands.length || s.action || s.tasks?.length, `${s.id} says nothing to do`);
    }
  });

  it("every runbook anchor resolves (tools/scripts/check-markdown-links.mjs)", () => {
    const dir = tmp("pc-onb-links-");
    const lines = STEPS.map((s) => {
      const [file, anchor] = s.runbook.split("#");
      assert.ok(existsSync(join(REPO_ROOT, file!)), `${s.id}: ${file} does not exist`);
      assert.ok(anchor, `${s.id}: ${s.runbook} has no anchor`);
      return `- [${s.id}](${relative(dir, join(REPO_ROOT, file!))}#${anchor})`;
    });
    writeFileSync(join(dir, "links.md"), `# Runbook links\n\n${lines.join("\n")}\n`);
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "tools", "scripts", "check-markdown-links.mjs"), dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it("src/onboarding imports nothing from Node (the portal bundles it), and package.json exports it", () => {
    for (const f of readdirSync(join(PKG_ROOT, "src", "onboarding"))) {
      const text = readFileSync(join(PKG_ROOT, "src", "onboarding", f), "utf8");
      for (const m of text.matchAll(/^(?:import|export)[^"']*from "([^"]+)"/gm)) assert.match(m[1]!, /^\.\/[a-z-]+\.js$/, `${f} imports ${m[1]}`);
    }
    const pkg = read(join(PKG_ROOT, "package.json"));
    assert.deepEqual(pkg.exports["./onboarding"], { types: "./dist/src/onboarding/index.d.ts", default: "./dist/src/onboarding/index.js" });
    const app = tmp("pc-onb-consumer-");
    mkdirSync(join(app, "node_modules", "@simple-apps-foundry"), { recursive: true });
    // "junction": on Windows a folder link that needs no developer mode; other systems ignore the type.
    symlinkSync(PKG_ROOT, join(app, "node_modules", "@simple-apps-foundry", "platform-cli"), "junction");
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", type: "module" }));
    writeFileSync(join(app, "main.js"), 'import { STEPS, PHASES } from "@simple-apps-foundry/platform-cli/onboarding";\nprocess.stdout.write(`${PHASES.length} ${STEPS.length}`);\n');
    const r = spawnSync(process.execPath, ["main.js"], { cwd: app, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${PHASES.length} ${STEPS.length}`);
  });

  it("the setup phase (ADR-0073): S01 the email first and never skippable, S02 to S05 skippable with their Settings cards and the progress keys", () => {
    const all = STEPS.filter((s) => s.phase === "setup");
    assert.deepEqual(
      all.map((s) => [s.id, s.skippable ?? false]),
      [
        ["S01", false],
        ["S02", true],
        ["S03", true],
        ["S04", true],
        ["S05", true],
        ["S06", false],
      ],
    );
    // S06 (ADR-0082) has tasks instead of Settings cards: below.
    const setup = all.filter((s) => s.id !== APP_ENVIRONMENTS_STEP_ID);
    assert.deepEqual(
      setupDecisionSteps().map((s) => s.id),
      ["S02", "S03", "S04", "S05"],
    );
    // The portal's wizard lists each by the name before ": ".
    for (const s of setup) for (const lang of ["en", "cs"] as const) assert.ok(titleParts(s, lang).name && titleParts(s, lang).detail, `${s.id} ${lang}: "name: what"`);
    assert.deepEqual(
      setup.map((s) => titleParts(s, "en").name),
      ["The portal's email", "Basics and look", "People and approvals", "Operations", "What apps are offered"],
    );
    assert.equal(titleParts(stepById(APP_ENVIRONMENTS_STEP_ID)!, "en").name, "App environments");
    // Email can wait: S02 to S05 never depend on S01.
    for (const s of setupDecisionSteps()) assert.deepEqual(s.dependsOn, ["B31"], s.id);
    // Every card key is a key of the instance schema; a key is on one card only; the progress keys are the step's too.
    type Node = { properties?: Record<string, Node>; $ref?: string };
    const schema = read(join(REPO_ROOT, "config", "schema", "instance.schema.json")) as Node & { $defs: Record<string, Node> };
    const nodeOf = (key: string): Node | undefined => {
      let n: Node | undefined = schema;
      for (const k of key.split(".")) {
        while (n?.$ref) n = schema.$defs[n.$ref.replace("#/$defs/", "")];
        n = n?.properties?.[k];
      }
      return n;
    };
    const seen = new Set<string>();
    for (const s of setup) {
      assert.ok(s.settings?.length, `${s.id} shows no Settings card`);
      for (const card of s.settings!) {
        assert.ok(card.keys.length, `${s.id} ${card.id}: no keys`);
        for (const k of card.keys) {
          assert.ok(nodeOf(k), `${s.id} ${card.id}: ${k} is not a key of instance.schema.json`);
          assert.ok(!seen.has(k), `${k} is on two cards`);
          seen.add(k);
        }
      }
      const progress = s.done === "setup-step" ? [SETUP_PROGRESS_KEYS.confirmed, SETUP_PROGRESS_KEYS.skipped] : [];
      assert.deepEqual(s.instanceYaml, [...s.settings!.flatMap((c) => c.keys), ...progress], s.id);
    }
    for (const k of Object.values(SETUP_PROGRESS_KEYS)) assert.ok(nodeOf(k), k);
    for (const k of APP_ENVIRONMENT_KEYS) assert.ok(nodeOf(k), k);
  });

  it("S06, app environments (ADR-0082 section 3): its pull request, the Owner's commands per provider, then the first deploy", () => {
    const s06 = stepById(APP_ENVIRONMENTS_STEP_ID)!;
    assert.deepEqual([s06.phase, s06.done, s06.dependsOn, s06.skippable, s06.settings], ["setup", "app-environment", ["B31"], undefined, undefined]);
    assert.deepEqual(s06.instanceYaml, [...APP_ENVIRONMENT_KEYS]);
    assert.ok(!setupDecisionSteps().includes(s06), "S06 is never confirmed or skipped");
    const ids = (p: "azureDevOps" | "github") => appEnvironmentTasks(p).map((t) => t.id);
    assert.deepEqual(ids("github"), ["entry", "workflow", "network", "providers", "bootstrap", "roles", "hostBootstrap", "dnsRole", "githubEnvironments", "merge", "deploy"]);
    assert.deepEqual(ids("azureDevOps"), ["entry", "network", "providers", "bootstrap", "roles", "dnsRole", "adoConnections", "bootstrapPass2", "hostBootstrap", "merge", "adoPipeline", "deploy"]);
    for (const p of ["azureDevOps", "github"] as const) {
      const tasks = appEnvironmentTasks(p);
      assert.equal(new Set(ids(p)).size, tasks.length, `${p}: a task ID twice`);
      // The merge comes after every task that runs from the pull request's branch, before every one afterMerge.
      const merge = ids(p).indexOf("merge");
      tasks.forEach((t, i) => assert.equal(t.afterMerge === true, i > merge, `${p} ${t.id}`));
      for (const t of tasks) assert.ok(t.commands.length || t.pipeline || t.gates.length, `${p} ${t.id} says nothing to do`);
      // instance.sh's subcommands as instance.sh has them (ADR-0082: none invented).
      for (const c of tasks.flatMap((t) => t.commands)) {
        const m = /^instance\.sh (\S+)(?: (\S+))?/.exec(c.run);
        if (m) assert.ok(["providers", "bootstrap", "roles", "dns", "github", "ado"].includes(m[1]!), c.run);
      }
    }
    // The host's bootstrap again: GitHub has one pass; on Azure DevOps a re-run takes --pass 2, so its federation stays.
    const host = (p: "azureDevOps" | "github") => appEnvironmentTasks(p).find((t) => t.id === "hostBootstrap")!.commands.map((c) => c.run);
    assert.deepEqual(host("github"), ["instance.sh bootstrap <host>", "instance.sh bootstrap <host> --apply --remove-lock"]);
    assert.deepEqual(host("azureDevOps"), ["instance.sh bootstrap <host> --pass 2", "instance.sh bootstrap <host> --pass 2 --apply --remove-lock"]);
    // The workflow file: only on GitHub, where the portal's App can't commit it (ADR-0081 section 9).
    assert.ok(appEnvironmentTasks("github").find((t) => t.id === "workflow")!.commands.some((c) => c.run === "git add .github/workflows/<platform-env>.yml"));
    assert.deepEqual(Object.keys(TASK_CONDITIONS).sort(), [...new Set(STEPS.flatMap((x) => (x.tasks ?? []).flatMap((t) => (t.onlyWhen ? [t.onlyWhen] : []))))].sort());
  });
});

describe("the runbook's step-by-step checklist", () => {
  it("docs/runbooks/onboard-instance.md has the generated checklist between its markers", () => {
    const text = readFileSync(RUNBOOK, "utf8");
    assert.equal(planBlockOf(text), planMarkdownBlock(), `${RUNBOOK} is out of date: platform instance plan --format markdown --update docs/runbooks/onboard-instance.md`);
  });

  it("plan --update rewrites only the block, and refuses a file without the markers", () => {
    const dir = tmp("pc-onb-update-");
    const file = join(dir, "runbook.md");
    writeFileSync(file, `# Runbook\n\nIntro.\n\n${PLAN_BLOCK_START} old -->\nstale\n${PLAN_BLOCK_END}\n\n## Details\n`);
    const r = cli(["instance", "plan", "--format", "markdown", "--update", file]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^updated /);
    assert.equal(readFileSync(file, "utf8"), `# Runbook\n\nIntro.\n\n${planMarkdownBlock()}\n\n## Details\n`);
    assert.match(cli(["instance", "plan", "--format", "markdown", "--update", file]).stdout, /^unchanged /);
    writeFileSync(file, "# No markers\n");
    const none = cli(["instance", "plan", "--format", "markdown", "--update", file]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /has no onboarding-plan markers/);
    assert.equal(cli(["instance", "plan", "--update", file]).code, 2);
  });
});

describe("platform instance plan", () => {
  it("text: every phase and step; --instance fills the host and lists each environment", () => {
    const generic = cli(["instance", "plan"]);
    assert.equal(generic.code, 0, generic.stderr);
    // Without an instance: the plan of an Azure DevOps instance, the default (ADR-0081).
    for (const s of stepsFor("azureDevOps")) assert.match(generic.stdout, new RegExp(`^  ${s.id}  `, "m"));
    assert.doesNotMatch(generic.stdout, /^ {2}B33 {2}/m);
    assert.match(generic.stdout, /^ {7}\$ instance\.sh bootstrap <host>$/m);
    const filled = cli(["instance", "plan", "--instance", EXAMPLE]);
    assert.equal(filled.code, 0, filled.stderr);
    assert.match(filled.stdout, /^ {7}\$ instance\.sh bootstrap prod$/m);
    assert.match(filled.stdout, /^ {7}\$ instance\.sh bootstrap prod --pass 2\n {7}\$ instance\.sh bootstrap prod --pass 2 --apply --remove-lock\n {7}\$ instance\.sh bootstrap nonprod --pass 2$/m);
    assert.match(filled.stdout, /id-contoso-portal/);
    assert.match(cli(["instance", "plan", "--lang", "cs"]).stdout, /^Fáze base: Základní nasazení/m);
    // A GitHub instance: its own steps, none of Azure DevOps.
    const github = cli(["instance", "plan", "--instance", GITHUB_EXAMPLE]);
    assert.equal(github.code, 0, github.stderr);
    for (const s of stepsFor("github")) assert.match(github.stdout, new RegExp(`^  ${s.id}  `, "m"));
    assert.doesNotMatch(github.stdout, /^ {2}B(09|10|11|18|21) {2}/m);
    assert.match(github.stdout, /^Onboarding an instance: 2 phases, 34 steps\./m);
    // S06's tasks of the provider: the workflow file on GitHub, the connections on Azure DevOps (ADR-0082).
    assert.match(github.stdout, /^ {10}\$ git add \.github\/workflows\/platform-<env>\.yml$/m);
    assert.doesNotMatch(github.stdout, /instance\.sh ado connections/);
    assert.match(generic.stdout, /^ {7}\d+\. Create the new environment's service connection and its Azure DevOps environment \(platform team: Project Administrator of the platform project\)$/m);
    assert.match(generic.stdout, /^ {7}\d+\. Register the new environment's platform pipeline .* \(after the merge\) \(platform team/m);
    assert.doesNotMatch(generic.stdout, /git add \.github\/workflows/);
    assert.match(github.stdout, /^ {2}B40 {2}Run each environment's platform workflow/m);
    assert.match(github.stdout, /^ {7}\$ instance\.sh github organization\n {7}\$ instance\.sh github organization --apply$/m);
    assert.match(github.stdout, /^ {2}B35 {2}Take the pinned core release into the organisation's copy of core$/m);
    // The setup steps: skippable, with the Settings cards and their keys; the scope's suggested name filled in.
    assert.match(generic.stdout, /^ {2}S05 {2}What apps are offered: .* \(can be skipped\)$/m);
    assert.match(generic.stdout, /^ {7}Settings > Access & approvals > Who manages the platform: platformAdmins, approvals\.platformTeam$/m);
    assert.match(generic.stdout, /-CustomResourceScope "SAF portal sender mailbox"/);
    assert.match(cli(["instance", "plan", "--lang", "cs"]).stdout, /^ {7}Nastavení > Okno údržby > Staré obrazy aplikací: maintenance\.registryRetention\.mode/m);
  });

  it("json: the definition with both languages; usage errors exit 2", () => {
    const r = cli(["instance", "plan", "--format", "json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout) as Doc;
    assert.equal(j.formatVersion, 1);
    assert.deepEqual(
      j.steps.map((s: Doc) => s.id),
      stepsFor("azureDevOps").map((s) => s.id),
    );
    assert.equal(j.provider, "azureDevOps");
    assert.equal(j.steps.find((s: Doc) => s.id === "S01").tasks.length, 3);
    const s03 = j.steps.find((s: Doc) => s.id === "S03");
    assert.deepEqual([s03.skippable, s03.settings.map((c: Doc) => c.id)], [true, ["admins", "approvals"]]);
    assert.deepEqual(s03.instanceYaml.slice(-2), ["setup.confirmed", "setup.skipped"]);
    for (const args of [["--format", "html"], ["--lang", "de"], ["extra"]]) assert.equal(cli(["instance", "plan", ...args]).code, 2, args.join(" "));
  });
});

/** Every deployment, every plan ok and the portal ready: the state of a deployed instance (the fixtures). */
function deployedState(o: OnboardingInstance): OnboardingState {
  const outputs = (f: string): Record<string, unknown> => deploymentOutputs(read(join(S, f)), f);
  const ok = (out: Record<string, unknown> = {}, federation: unknown = null): DeploymentRead => ({ state: "succeeded", provisioningState: "Succeeded", outputs: out, federation });
  const fed = read(join(S, "connections.json")).federation as Doc;
  const row = (status: "ok", kind: string, text: string): { status: "ok"; kind: string; text: string } => ({ status, kind, text });
  const okPhase = (rows = [row("ok", "project", "Platform")], output: Doc = {}): { read: "ok"; rows: typeof rows; output: Doc; exitCode: number } => ({ read: "ok", rows, output, exitCode: 0 });
  return {
    azure: { login: "ok" },
    providers: Object.fromEntries(o.environments.map((e) => [e.subscriptionId, { missing: [] }])),
    deployments: {
      [o.names.bootstrap.prod!]: ok(outputs("bootstrap-prod.outputs.json"), fed.prod),
      [o.names.bootstrap.nonprod!]: ok(outputs("bootstrap-nonprod.outputs.json"), fed.nonprod),
      [o.names.platform.prod!]: ok(outputs("platform-prod.outputs.json")),
      [o.names.platform.nonprod!]: ok(outputs("platform-prod.outputs.json")),
      [o.names.roles]: ok(),
      [o.names.entraPermissions]: ok(),
      [o.names.portal]: ok({ ...outputs("portal-prod.outputs.json"), containerApp: { name: "ca-contoso-portal" } }),
      [o.names.registration]: ok(outputs("entra-portal-prod.outputs.json")),
      [o.names.auditAlert]: ok(),
    },
    dnsZones: { "contoso.com": { state: "exists" } },
    dnsRoles: { "contoso.com": { prod: { state: "ok", detail: "DNS Zone Contributor on the zone" }, nonprod: { state: "ok", detail: "Contributor on its subscription" } } },
    ado: {
      token: "ok",
      phases: {
        projects: okPhase(),
        core: okPhase(undefined, { core: { repository: { id: "x", name: "core" }, tags: ["v0.1.0"] } }),
        config: okPhase([row("ok", "repository", "Platform/platform-config (x)"), row("ok", "seed", "Platform/platform-config: refs/heads/main (instance.yaml on refs/heads/main equals instance.yaml)")]),
        connections: okPhase(undefined, read(join(S, "connections.json"))),
        pipeline: okPhase(undefined, { pipeline: { id: 1 }, validationPipeline: { id: 2 }, platformPipelines: { prod: { id: 3 }, nonprod: { id: 4 } } }),
        grants: okPhase(),
        policies: okPhase(),
      },
    },
    portal: { url: "https://portal.contoso.com", readyz: 200 },
    auditAlertWorkspace: "/subscriptions/00000000-0000-0000-0000-00000000b001/resourceGroups/rg-contoso-platform-prod/providers/Microsoft.OperationalInsights/workspaces/log-contoso-prod",
    apps: ["hotel-inventory"],
  };
}
const statusOf = (r: OnboardingReport, id: string): string => r.steps.find((s) => s.id === id)!.status;

describe("where onboarding stands (evaluateOnboarding)", () => {
  it("a deployed instance with a first app: complete; without the app: B32 next", () => {
    const o = inst();
    const st = deployedState(o);
    const done = evaluateOnboarding(o, st);
    assert.deepEqual(
      done.steps.filter((s) => s.status !== "done").map((s) => `${s.id} ${s.status}: ${s.reason}`),
      [],
    );
    assert.equal(done.currentPhase, "complete");
    assert.equal(done.currentStep, undefined);
    assert.deepEqual(
      done.phases.map((p) => [p.id, p.done, p.skipped, p.total]),
      [
        ["base", 32, 0, 32],
        ["setup", 6, 1, 6],
      ],
    );
    const noApp = evaluateOnboarding(o, { ...st, apps: [] });
    assert.deepEqual([noApp.currentPhase, noApp.currentStep, noApp.nextStep, statusOf(noApp, "B32")], ["base", "B32", "B32", "next"]);
  });

  it("B26 (ADR-0084, Q7): the audit alert's record under its old name is found, and running the step again writes the new one", () => {
    const o = inst();
    assert.deepEqual([o.names.auditAlert, o.names.auditAlertLegacy], ["entra-audit-contoso", "entra-audit-alert"]);
    const st = deployedState(o);
    assert.equal(statusOf(evaluateOnboarding(o, st), "B26"), "done");
    const old = { ...st.deployments! };
    delete old[o.names.auditAlert];
    old[o.names.auditAlertLegacy!] = { state: "succeeded", provisioningState: "Succeeded", outputs: {}, federation: null };
    const r = evaluateOnboarding(o, { ...st, deployments: old }).steps.find((x) => x.id === "B26")!;
    assert.equal(r.status, "next");
    assert.match(r.reason, /still named entra-audit-alert \(before ADR-0084\)/);
    // Neither record: the step has not run (the old message is for the old record only).
    const none = { ...st.deployments! };
    delete none[o.names.auditAlert];
    assert.doesNotMatch(evaluateOnboarding(o, { ...st, deployments: none }).steps.find((x) => x.id === "B26")!.reason, /before ADR-0084/);
  });

  it("S06 (ADR-0082): done while an environment hosts apps; with the portal's host alone, next with the setup wizard's step", () => {
    const o = inst();
    const st = deployedState(o);
    assert.equal(statusOf(evaluateOnboarding(o, st), "S06"), "done");
    const hostOnly = { ...o, environments: o.environments.map((e) => ({ ...e, hostsApps: false })) };
    const r = evaluateOnboarding(hostOnly, st);
    const s06 = r.steps.find((x) => x.id === "S06")!;
    assert.equal(s06.status, "next");
    assert.match(s06.reason, /hosts the portal only/);
    assert.match(s06.action!, /Settings > Platform setup, step S06/);
    // Not on the default branch yet: it waits for the pull request.
    const drift = deployedState(o);
    drift.ado!.phases.config = { read: "ok", exitCode: 0, rows: [{ status: "warn", kind: "seed", text: "Platform/platform-config: refs/heads/main (instance.yaml on refs/heads/main differs from instance.yaml)" }] };
    assert.equal(statusOf(evaluateOnboarding(o, drift), "S06"), "waiting");
  });

  it("a GitHub instance (ADR-0081): its own steps, from its GitHub phases, the Apps in instance.yaml and the keys' signers", () => {
    const o = onboardingInstance(parseInstanceText(readFileSync(GITHUB_EXAMPLE, "utf8")));
    assert.deepEqual([o.provider, o.githubApps], ["github", true]);
    const base = deployedState(o);
    const row = (kind: string, text: string): { status: "ok"; kind: string; text: string } => ({ status: "ok", kind, text });
    const okPhase = (rows: { status: "ok"; kind: string; text: string }[], output: Doc = {}) => ({ read: "ok" as const, rows, output, exitCode: 0 });
    const host = o.names.bootstrap.prod!;
    const keys = (signers: boolean): OnboardingState["deployments"] => ({
      ...base.deployments,
      [host]: { ...base.deployments![host]!, outputs: { ...base.deployments![host]!.outputs, githubAppKeys: { vaultName: "kvcontosoghaabcdef", vaultUri: "https://kvcontosoghaabcdef.vault.azure.net/", signers } } },
    });
    const github = (tags: string[]): OnboardingState["github"] => ({
      token: "ok",
      phases: {
        organization: okPhase([row("owner", "contoso  (owner-one is an owner)"), row("property", "contoso: saf-instance")]),
        teams: okPhase([row("team", "contoso/contoso-platform")]),
        core: okPhase([row("repository", "contoso/contoso-core")], { core: { repository: { id: 1, name: "contoso-core" }, cloneUrl: "x", tags } }),
        config: okPhase([row("repository", "contoso/contoso-platform-config"), row("seed", "contoso-platform-config: main  (instance.yaml equals instance.yaml; the platform team owns every file)")]),
        environments: okPhase([row("environment", "contoso-platform-config: platform-prod")]),
      },
    });
    const { ado: _ado, ...noAdo } = base;
    const st: OnboardingState = { ...noAdo, deployments: keys(true), github: github([o.coreVersion]) };
    const r = evaluateOnboarding(o, st);
    assert.deepEqual(r.steps.map((s) => s.id), ["B01", "B02", "B03", "B04", "B05", "B06", "B08", "B33", "B34", "B35", "B36", "B12", "B13", "B37", "B14", "B15", "B16", "B38", "B39", "B20",
      "B40", "B26", "B41", "B28", "B29", "B42", "B31", "B32", "S01", "S02", "S03", "S04", "S05", "S06"]);
    // Everything done, the platform workflow's runs (B40, B42) by their deployments as on Azure DevOps.
    assert.deepEqual(r.steps.filter((s) => s.status !== "done").map((s) => `${s.id} ${s.status}`), []);
    assert.equal(r.currentPhase, "complete");
    // Signers not yet: B39 is next, with the host's bootstrap again.
    const noSigners = evaluateOnboarding(o, { ...st, deployments: keys(false) });
    assert.equal(statusOf(noSigners, "B39"), "next");
    assert.deepEqual(noSigners.steps.find((s) => s.id === "B39")!.commands.map((c) => c.run), ["instance.sh bootstrap prod", "instance.sh bootstrap prod --apply --remove-lock"]);
    // No Apps in instance.yaml: B38 next with instance.sh github-apps, B39 blocked by it.
    const noApps = evaluateOnboarding({ ...o, githubApps: false }, { ...st, deployments: keys(false) });
    assert.deepEqual([statusOf(noApps, "B38"), statusOf(noApps, "B39")], ["next", "blocked"]);
    assert.deepEqual(noApps.steps.find((s) => s.id === "B38")!.commands.map((c) => c.run), ["instance.sh github-apps", "instance.sh github-apps --apply"]);
    // core without the release's tag: B35 next with instance.sh core.
    const noTag = evaluateOnboarding(o, { ...st, github: github([]) });
    assert.equal(statusOf(noTag, "B35"), "next");
    assert.match(noTag.steps.find((s) => s.id === "B35")!.reason, /contoso-core has no tag v/);
    // The members' base permission admin is a blocked row of the organization phase: B33 waits on the organisation's owners.
    const gh = github([o.coreVersion])!;
    const admin = evaluateOnboarding(o, {
      ...st,
      github: {
        ...gh,
        phases: {
          ...gh.phases,
          organization: { read: "ok", rows: [row("owner", "contoso  (owner-one is an owner)"), { status: "blocked", kind: "base-permission", text: "contoso: base permission  (admin: every member of contoso has the admin role on every repository)" }], output: {}, exitCode: 1 },
        },
      },
    });
    const b33 = admin.steps.find((s) => s.id === "B33")!;
    assert.deepEqual([b33.status, b33.waitingOn], ["waiting", "githubOwners"]);
    assert.match(b33.reason, /--phase organization has blocked row\(s\)/);
    assert.match(b33.details!.join("\n"), /^blocked base-permission contoso: base permission {2}\(admin: every member of contoso/);
    assert.match(statusText(admin, "en"), /the GitHub organisation owners/);
    // No GitHub token: the GitHub steps are unknown and say how to get one.
    const noToken = evaluateOnboarding(o, { ...st, github: { token: "missing", error: "gh auth login --hostname github.com, or export GITHUB_TOKEN", phases: {} } });
    assert.match(noToken.steps.find((s) => s.id === "B33")!.reason, /^no GitHub token \(gh auth login/);
    assert.match(statusText(r, "en"), /Onboarding of contoso/);
  });

  it("nothing read: Azure steps unknown, the confirmed requests wait on their teams, later steps blocked", () => {
    const r = evaluateOnboarding(inst(), {});
    assert.equal(r.currentStep, "B02");
    assert.equal(r.steps.find((s) => s.id === "B02")!.waitingOn, "securityTeam");
    assert.equal(statusOf(r, "B03"), "unknown");
    assert.match(r.steps.find((s) => s.id === "B03")!.reason, /Azure was not read/);
    // B09 depends on a request nothing records (B07): it goes on, naming the assumption.
    assert.deepEqual(r.steps.find((s) => s.id === "B09")!.assumes, ["B07"]);
    assert.deepEqual(r.steps.find((s) => s.id === "B12")!.blockedBy, ["B04"]);
    assert.equal(r.nextStep, undefined);
  });

  it("an invalid instance.yaml: B01 next with the problems, every other step blocked", () => {
    const r = evaluateOnboarding(undefined, {}, ["instance.yaml naming.prefix: must match pattern."]);
    assert.deepEqual([r.currentStep, r.nextStep, r.problems], ["B01", "B01", ["instance.yaml naming.prefix: must match pattern."]]);
    assert.deepEqual(r.steps[0]!.details, ["instance.yaml naming.prefix: must match pattern."]);
    for (const s of r.steps.slice(1)) assert.equal(s.status, "blocked", s.id);
  });

  it("a prefix that is a refused word (ADR-0084 section 4): B01 is next until the host is bootstrapped, then done (the names exist and can't change)", () => {
    const o: OnboardingInstance = { ...inst(), prefix: "portal", prefixRefused: true };
    const before = evaluateOnboarding(o, {});
    assert.equal(statusOf(before, "B01"), "next");
    assert.match(before.steps[0]!.reason, /naming\.prefix "portal" is a word that Azure names already contain .* choose another prefix before the first bootstrap/);
    const after = evaluateOnboarding(o, deployedState(o));
    assert.equal(statusOf(after, "B01"), "done");
    assert.match(after.steps[0]!.reason, /its prefix "portal" is a refused word, kept/);
    // An acceptable prefix is no concern of the step.
    const fine = evaluateOnboarding({ ...o, prefix: "contoso", prefixRefused: false }, {});
    assert.equal(statusOf(fine, "B01"), "done");
    assert.equal(fine.steps[0]!.reason, "instance.yaml is valid");
  });

  it("steps that don't apply are done (not needed): one environment, separate Entra approval, no Azure DNS zone, VNet only", () => {
    const o = inst();
    const small: OnboardingInstance = {
      ...o,
      environments: o.environments.filter((e) => e.name === o.host).map((e) => ({ ...e, managedNetwork: false })),
      entraChanges: "separate",
      azureDnsZones: [],
    };
    const r = evaluateOnboarding(small, {});
    for (const id of ["B02", "B08", "B13", "B14", "B24"]) {
      const s = r.steps.find((x) => x.id === id)!;
      assert.deepEqual([s.status, s.notNeeded], ["done", true], id);
    }
  });

  it("the portal's own host name (ADR-0071): no pass 1 before the registration; without one, B27 first", () => {
    const o = inst();
    assert.equal(o.portalHostName, "portal.contoso.com");
    const own = evaluateOnboarding(o, {}).steps.find((s) => s.id === "B27")!;
    assert.deepEqual([own.status, own.notNeeded], ["done", true]);
    const noHost = evaluateOnboarding({ ...o, portalHostName: "" }, {}).steps.find((s) => s.id === "B27")!;
    assert.notEqual(noHost.notNeeded, true);
  });

  it("next carries the exact commands; waiting names whom; a per-environment step only the environments not done", () => {
    const o = inst();
    const st = deployedState(o);
    st.deployments![o.names.platform.nonprod!] = { state: "absent" };
    st.dnsRoles!["contoso.com"]!.nonprod = { state: "missing", detail: "00000000-0000-0000-0000-00000000f002" };
    st.ado!.phases.grants = { read: "ok", exitCode: 1, rows: [{ status: "blocked", kind: "org-user", text: "id-contoso-portal (in the organization)  (not in the organization)" }] };
    const r = evaluateOnboarding(o, st);
    const step = (id: string): OnboardingReport["steps"][number] => r.steps.find((s) => s.id === id)!;
    assert.equal(step("B25").status, "next");
    assert.deepEqual(step("B25").commands, []);
    assert.match(step("B25").action!, /`\\platform\\platform-nonprod`/);
    assert.doesNotMatch(step("B25").action!, /platform-prod/);
    assert.ok(step("B14").commands.some((c) => c.changes && c.run.includes("--assignee-object-id 00000000-0000-0000-0000-00000000f002")));
    assert.deepEqual([step("B22").status, step("B22").waitingOn], ["waiting", "adoAdmins"]);
    assert.match(step("B22").details.join(" "), /blocked org-user id-contoso-portal/);

    // Pass 2 with another federation than the connections have now: only that environment's commands.
    const stale = deployedState(o);
    stale.deployments![o.names.bootstrap.nonprod!] = { ...stale.deployments![o.names.bootstrap.nonprod!]!, federation: { provisioning: { issuer: "i", subject: "old" } } };
    const b19 = evaluateOnboarding(o, stale).steps.find((s) => s.id === "B19")!;
    assert.equal(b19.status, "next");
    assert.deepEqual(
      b19.commands.map((c) => [c.run, c.changes ?? false]),
      [
        ["instance.sh bootstrap nonprod --pass 2", false],
        ["instance.sh bootstrap nonprod --pass 2 --apply --remove-lock", true],
      ],
    );
  });

  it("unknown says why: no token, a deployment that can't be read, a portal that can't be reached", () => {
    const o = inst();
    const st = deployedState(o);
    st.ado = { token: "missing", error: "az login, or export AZURE_DEVOPS_TOKEN", phases: {} };
    st.deployments![o.names.roles] = { state: "unknown", error: "ERROR: (AuthorizationFailed) no read" };
    st.portal = { url: "https://portal.contoso.com", error: "curl: (6) Could not resolve host" };
    const r = evaluateOnboarding(o, st);
    const reason = (id: string): string => `${statusOf(r, id)}: ${r.steps.find((s) => s.id === id)!.reason}`;
    assert.match(reason("B09"), /^unknown: no Azure DevOps token \(az login/);
    assert.match(reason("B20"), /^unknown: could not read the deployment roles-contoso: ERROR: \(AuthorizationFailed\)/);
    assert.match(reason("B31"), /^unknown: could not reach https:\/\/portal\.contoso\.com\/readyz/);
    // What depends on an unknown step waits for it.
    assert.equal(reason("B15"), "blocked: waits for B10");
  });

  it("the setup phase: email next with the Exchange commands filled in from the portal identity", () => {
    const o = { ...inst(), email: undefined };
    const r = evaluateOnboarding(o, deployedState(o));
    const s = r.steps.find((x) => x.id === "S01")!;
    assert.equal(s.status, "next");
    assert.ok(s.commands.some((c) => c.run === 'New-ServicePrincipal -AppId 00000000-0000-0000-0000-00000000f041 -ObjectId 00000000-0000-0000-0000-00000000e102 -DisplayName "SAF portal (id-contoso-portal)"'));
    assert.ok(s.commands.some((c) => c.run.includes("<sender>")), "the sender is not known yet");
    // The management scope: the suggested name until instance.yaml names one.
    assert.ok(s.commands.some((c) => c.run === 'New-ManagementRoleAssignment -App 00000000-0000-0000-0000-00000000f041 -Role "Application Mail.Send" -CustomResourceScope "SAF portal sender mailbox"'));
    // S02 to S05 go on while the email waits (ADR-0073: email can be left for later, shown as open).
    for (const id of ["S02", "S03", "S04", "S05"]) assert.equal(statusOf(r, id), "done", id);
    assert.deepEqual([r.currentPhase, r.currentStep, r.nextStep], ["setup", "S01", "S01"]);
  });

  it("the setup phase's S02 to S05 (ADR-0073): next until instance.yaml setup lists them; skipped is done and shown as skipped; confirmed wins", () => {
    const o = inst();
    assert.deepEqual(o.setup, { confirmed: ["S02", "S03", "S04"], skipped: ["S05"] });
    const st = deployedState(o);
    const none = evaluateOnboarding({ ...o, setup: undefined }, st);
    for (const id of ["S02", "S03", "S04", "S05"]) {
      const s = none.steps.find((x) => x.id === id)!;
      assert.equal(s.status, "next", id);
      assert.deepEqual(s.commands, []);
      assert.match(s.reason, new RegExp(`lists ${id} neither as confirmed nor as skipped`));
      assert.match(s.action!, new RegExp(`Settings > Platform setup, step ${id}`));
    }
    assert.deepEqual([none.currentStep, none.nextStep], ["S02", "S02"]);

    const some = evaluateOnboarding({ ...o, setup: { confirmed: ["S02", "S04"], skipped: ["S04", "S05"] } }, st);
    const view = (id: string): [string, boolean] => {
      const s = some.steps.find((x) => x.id === id)!;
      return [s.status, s.skipped ?? false];
    };
    assert.deepEqual(["S02", "S03", "S04", "S05"].map(view), [
      ["done", false],
      ["next", false],
      ["done", false],
      ["done", true],
    ]);
    assert.deepEqual(
      some.phases.find((p) => p.id === "setup"),
      { id: "setup", title: PHASES[1]!.title, done: 5, skipped: 1, total: 6 },
    );
    const text = statusText(some, "en");
    assert.match(text, /^Phase setup: Initial platform configuration, 5 of 6 done \(1 skipped\)$/m);
    assert.match(text, /^ {2}skipped {2}S05 {2}What apps are offered/m);
    assert.match(text, /^ {2}done {5}S04 {2}Operations/m);
    assert.match(text, /^ {2}next {5}S03 {2}People and approvals/m);
    const all = statusText(evaluateOnboarding(o, st), "en");
    assert.match(all, /^Onboarding of contoso \(core v0\.1\.0\): every step is done \(skipped: S05\)\.$/m);

    // Not on the default branch yet: the step waits for the pull request, like every instance.yaml change.
    const drift = deployedState(o);
    drift.ado!.phases.config = { read: "ok", exitCode: 0, rows: [{ status: "warn", kind: "seed", text: "Platform/platform-config: refs/heads/main (instance.yaml on refs/heads/main differs from instance.yaml)" }] };
    const waiting = evaluateOnboarding(o, drift).steps.find((x) => x.id === "S05")!;
    assert.deepEqual([waiting.status, waiting.skipped], ["waiting", undefined]);
  });

  it("the plan rows of platform ado bootstrap: formatItems and parseItemRows agree", () => {
    const items: Item[] = [
      { status: "create", kind: "repository", name: "Platform/core", detail: "then seeded" },
      { status: "ok", kind: "pipeline-permission", name: "endpoint sc-platform-entra" },
      { status: "blocked", kind: "policy", name: "sc-platform-entra: approval by pull request review", detail: "run --phase policies" },
    ];
    assert.deepEqual(parseItemRows(`platform ado bootstrap plan --phase core (https://dev.azure.com/contoso)\n${formatItems(items, false)}Federation for x:\n`), [
      { status: "create", kind: "repository", text: "Platform/core  (then seeded)" },
      { status: "ok", kind: "pipeline-permission", text: "endpoint sc-platform-entra" },
      { status: "blocked", kind: "policy", text: "sc-platform-entra: approval by pull request review  (run --phase policies)" },
    ]);
  });
});

describe("platform instance status", () => {
  it("reads the state directory of instance.sh status; json and text", () => {
    const dir = tmp("pc-onb-state-");
    const st = join(dir, "state");
    for (const d of ["deployments", "providers", "ado", "portal", "dns"]) mkdirSync(join(st, d), { recursive: true });
    writeFileSync(join(st, "azure"), "ok\n");
    writeFileSync(join(st, "providers", "00000000-0000-0000-0000-00000000a001.missing"), "Microsoft.Cdn\n");
    writeFileSync(join(st, "providers", "00000000-0000-0000-0000-00000000b001.missing"), "");
    writeFileSync(join(st, "deployments", "bootstrap-contoso-prod.json"), JSON.stringify({ state: "Succeeded", outputs: read(join(S, "bootstrap-prod.outputs.json")), federation: null }));
    writeFileSync(join(st, "deployments", "bootstrap-contoso-nonprod.absent"), "");
    writeFileSync(join(st, "deployments", "roles-contoso.error"), "ERROR: (AuthorizationFailed) no\nsecond line\n");
    writeFileSync(join(st, "dns", "contoso.com.absent"), "");
    writeFileSync(join(st, "ado", "token.error"), "az login, or export AZURE_DEVOPS_TOKEN\n");
    cpSync(EXAMPLE, join(dir, "instance.yaml"));
    const status = (): OnboardingReport => {
      const r = cli(["instance", "status", "--instance", join(dir, "instance.yaml"), "--state", st, "--format", "json"]);
      assert.equal(r.code, 0, r.stderr);
      return JSON.parse(r.stdout) as OnboardingReport;
    };
    const j = status();
    assert.equal(j.nextStep, "B04");
    assert.deepEqual(j.steps.find((s) => s.id === "B04")!.details, ["00000000-0000-0000-0000-00000000a001: Microsoft.Cdn"]);
    assert.equal(j.steps.find((s) => s.id === "B12")!.status, "done");
    assert.deepEqual(j.steps.find((s) => s.id === "B20")!.blockedBy, ["B04"]);
    writeFileSync(join(st, "providers", "00000000-0000-0000-0000-00000000a001.missing"), "");
    const after = status();
    assert.equal(after.nextStep, "B08");
    assert.match(after.steps.find((s) => s.id === "B20")!.reason, /could not read the deployment roles-contoso: ERROR: \(AuthorizationFailed\) no second line/);
    writeFileSync(join(st, "providers", "00000000-0000-0000-0000-00000000a001.missing"), "Microsoft.Cdn\n");
    const text = cli(["instance", "status", "--instance", join(dir, "instance.yaml"), "--state", st, "--lang", "cs"]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^Onboarding of contoso \(core v0\.1\.0\): phase base, step B02 \(Získej od bezpečnostního týmu/m);
    assert.match(text.stdout, /^Next: B04 /m);
    assert.match(text.stdout, /^ {11}\$ instance\.sh providers --apply$/m);
  });

  it("an invalid instance.yaml is step B01, not an error; a missing file and bad options are", () => {
    const dir = tmp("pc-onb-invalid-");
    const doc = parse(readFileSync(EXAMPLE, "utf8")) as Doc;
    doc.naming.prefix = "Not-Valid";
    writeFileSync(join(dir, "instance.yaml"), stringify(doc));
    const r = cli(["instance", "status", "--instance", join(dir, "instance.yaml"), "--format", "json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout) as OnboardingReport;
    assert.equal(j.currentStep, "B01");
    assert.match(j.problems!.join(" "), /naming/);
    assert.equal(cli(["instance", "status", "--instance", join(dir, "missing.yaml")]).code, 1);
    assert.equal(cli(["instance", "status"]).code, 2);
    assert.equal(cli(["instance", "status", "--instance", EXAMPLE, "--format", "markdown"]).code, 2);
    assert.equal(cli(["instance", "status", "--instance", EXAMPLE, "--state", join(dir, "nope")]).code, 2);
  });
});

describe("the AI guide in platform-config (platform generate)", () => {
  function configDir(instanceText = readFileSync(EXAMPLE, "utf8")): string {
    const dir = tmp("pc-onb-guide-");
    writeFileSync(join(dir, "instance.yaml"), instanceText);
    return dir;
  }

  it("generate writes AGENTS.md, CLAUDE.md, the skill in .agents/ and the same bytes in .claude/, and the tool stubs; --check passes after it", () => {
    const dir = configDir();
    const r = cli(["generate", "--config-dir", dir]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const f of AI_GUIDE_FILES) assert.match(r.stdout, new RegExp(`^created +${f.replace(/\./g, "\\.")}$`, "m"), f);
    assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    assert.deepEqual(readFileSync(join(dir, ".claude/skills/onboard-instance/SKILL.md")), readFileSync(join(dir, ".agents/skills/onboard-instance/SKILL.md")));
    assert.match(readFileSync(join(dir, ".agents/skills/onboard-instance/SKILL.md"), "utf8"), /^---\nname: onboard-instance\ndescription: Use when /);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".gemini/settings.json"), "utf8")), { context: { fileName: ["AGENTS.md"] } });
    assert.match(readFileSync(join(dir, ".github/copilot-instructions.md"), "utf8"), /\[AGENTS\.md\]\(\.\.\/AGENTS\.md\)/);
    assert.equal(cli(["generate", "--config-dir", dir, "--check"]).code, 0);
  });

  it("the guide's rules: the plan and status first, one step at a time, --apply after a yes, never approve, instance.yaml by pull request, the person's language", () => {
    const files = Object.fromEntries(aiGuideFiles().map((f) => [f.path, f.text]));
    const agents = files["AGENTS.md"]!;
    const skill = files[".agents/skills/onboard-instance/SKILL.md"]!;
    for (const [what, re] of [
      ["the plan first", /Run `instance\.sh plan`/],
      ["then status", /Run `instance\.sh status --format json`/],
      ["the current phase", /\*\*current phase\*\* \(`currentPhase`\)/],
      ["one step at a time", /^## 3\. One step at a time$/m],
      ["--apply only after a yes", /only after the person said yes to this\s+step/],
      ["never approve", /never approve, vote or complete for them/],
      ["instance.yaml through a pull request", /^## 4\. instance\.yaml changes only through a pull request$/m],
      ["the setup phase as the portal would", /written as the portal's Settings would write them/],
      ["the email first, its commands right away, never skipped", /S01, the email, first\.[\s\S]*commands right away[\s\S]*never skipped/],
      ["Exchange's delay and the retries", /30 minutes\s+to 2 hours[\s\S]*about\s+4 hours/],
      ["only the test mail waits for Exchange", /the setting doesn't\s+wait for Exchange, only the test mail does/],
      ["the values and the defaults first", /the default \(the schema's `default`\)/],
      ["one pull request for the whole setup, the email and the progress in it", /One pull request for the whole setup[\s\S]*`notifications\.email`[\s\S]*`setup\.confirmed`[\s\S]*`setup\.skipped`/],
      ["the test mail after the merge", /After the merge, the test mail/],
      ["a skipped step said so", /`skipped: true`: say that it was skipped/],
      ["the person's language", /Report in the person's language/],
    ] as const) {
      assert.match(skill, re, what);
    }
    assert.match(agents, /Never approve for the person/);
    assert.match(agents, /Load the skill `onboard-instance`/);
  });

  it("the same for every instance: no value of instance.yaml goes in (a settings pull request never changes it)", () => {
    const doc = parse(readFileSync(EXAMPLE, "utf8")) as Doc;
    doc.naming.prefix = "fabrikam";
    doc.coreVersion = "v9.9.9";
    doc.notifications.email.sender = "noreply@fabrikam.example";
    const a = configDir();
    const b = configDir(stringify(doc));
    assert.equal(cli(["generate", "--config-dir", a]).code, 0);
    assert.equal(cli(["generate", "--config-dir", b]).code, 0);
    for (const f of AI_GUIDE_FILES) assert.deepEqual(readFileSync(join(a, f)), readFileSync(join(b, f)), f);
    for (const f of aiGuideFiles()) assert.doesNotMatch(f.text, /contoso|fabrikam|00000000-/, f.path);
  });

  it("--check of a platform-config without the guide (an existing instance) says what to run", () => {
    const dir = configDir();
    assert.equal(cli(["generate", "--config-dir", dir]).code, 0);
    for (const f of AI_GUIDE_FILES) rmSync(join(dir, f));
    const r = cli(["generate", "--config-dir", dir, "--check"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^DRIFT +AGENTS\.md \(missing\)$/m);
    assert.match(r.stdout, /The AI guide \(AGENTS\.md, CLAUDE\.md, the skill onboard-instance .* is missing/);
    assert.match(r.stdout, /Fix: in a clone of platform-config, run "platform generate --config-dir \." with the CLI of coreVersion and commit every file it writes in a pull request/);
    // A hand-edited guide is ordinary drift.
    assert.equal(cli(["generate", "--config-dir", dir]).code, 0);
    writeFileSync(join(dir, "AGENTS.md"), "# my own\n");
    const edited = cli(["generate", "--config-dir", dir, "--check"]);
    assert.equal(edited.code, 1);
    assert.match(edited.stdout, /^DRIFT +AGENTS\.md$/m);
    assert.match(edited.stdout, /^Fix: run "platform generate --config-dir \." with the CLI of coreVersion and commit every file it writes\.$/m);
  });

  it("a symbolic link on the way is refused, nothing written outside platform-config", NEEDS_SYMLINKS, () => {
    const dir = configDir();
    const outside = tmp("pc-onb-outside-");
    symlinkSync(outside, join(dir, ".claude"));
    const r = cli(["generate", "--config-dir", dir]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /\.claude is a symbolic link, which is not allowed/);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(dir), [".claude", "instance.yaml"]);
  });
});
