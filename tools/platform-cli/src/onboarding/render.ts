/**
 * The onboarding plan as text, Markdown and JSON (`platform instance plan`, ADR-0072). Browser-safe like
 * plan.ts: no Node imports.
 *
 * Placeholders in commands (plan.ts, Command) are filled from a PlanContext: `platform instance plan --instance`
 * fills <host> and <prefix> and lists a per-environment step once per environment; `status` fills what it read.
 */
import { ACTORS, CHECKS, CONDITIONS, GATES, PHASES, PLACEHOLDER_DEFAULTS, PLAN_FORMAT_VERSION, SETTINGS_SECTIONS, TASK_CONDITIONS, actorsOf, stepTasks, stepsFor, stepsOf } from "./plan.js";
import type { Command, Lang, ScmProvider, SettingsCard, Step, Task, Text } from "./plan.js";

/**
 * One environment's names in Azure, as the plan prints them (ADR-0084 section 3 and 7). The CLI fills them from the naming
 * ports (src/instance/onboarding.ts); this file only prints what it is given, so it stays browser-safe.
 */
export interface EnvironmentNames {
  name: string;
  /** platform: the environment without a network mode (the portal and what the platform shares); apps: one that hosts apps. */
  role: "platform" | "apps";
  convention: "legacy" | "role";
  /** What stands for the environment in its names: the token of the role convention, a legacy environment's own name. */
  token: string;
  resourceGroup: string;
  identitiesResourceGroup: string;
  bootstrapDeployment: string;
  platformDeployment: string;
  /** rg-{prefix}-entra-{env}: only an environment that hosts apps has one (ADR-0084 section 8). */
  entraRecordsGroup?: string;
  /** The platform deploy's review: the GitHub environment, and on Azure DevOps its environment and pipeline. */
  reviewEnvironment: string;
  pipeline: string;
}

export interface PlanContext {
  /** The instance's source-control platform (ADR-0081): its plan's steps. Default azureDevOps. */
  provider?: ScmProvider;
  /** A GitHub instance's scm.github.host: on a GHE.com host the plan has no step `githubComOnly` (S07). Default github.com. */
  githubHost?: string;
  host?: string;
  /** Every environment, the portal host first. */
  environments?: readonly string[];
  /**
   * The platform environment (ADR-0084 section 1): the one that hosts no app. Its names in shared scopes drop the doubled
   * word (`platform`, not `platform-platform`: the placeholders <platform-env> and <pipeline-env>).
   */
  platformEnvironment?: string;
  /** Each environment's names in Azure (the plan prints them when the context has them). */
  environmentNames?: readonly EnvironmentNames[];
  prefix?: string;
  /**
   * Set when the prefix is one of the refused words (ADR-0084 section 4): the plan says a new instance chooses another
   * before the first bootstrap (B01 refuses it then); a running instance keeps its prefix.
   */
  refusedPrefix?: string;
  /** Other placeholders: portal-url, portal-client-id, portal-object-id, sender, scope. */
  values?: Readonly<Record<string, string>>;
}

export const tr = (t: Text, lang: Lang): string => t[lang];

/**
 * The review environment (`platform-{env}`, a GitHub environment and workflow, an Azure DevOps environment) or the pipeline
 * (`platform-{env}`) of `subject`, whose placeholder is `<placeholder>`. The platform environment's drop the doubled word
 * (ADR-0084 section 7): `platform` and `environment`. Without a subject the generic form stays, as before.
 */
function platformName(which: "review" | "pipeline", subject: string | undefined, placeholder: "env" | "host", ctx: PlanContext): string {
  if (subject === undefined) return `platform-<${placeholder}>`;
  if (ctx.platformEnvironment !== undefined && subject === ctx.platformEnvironment) return which === "review" ? "platform" : "environment";
  return `platform-${subject}`;
}

/**
 * <name> placeholders filled from the context (else PLACEHOLDER_DEFAULTS); <env> with `env` when given. Unknown ones stay.
 * <platform-env> and <platform-host> are the review environment of the platform deploy of `env` and of the host, <pipeline-env>
 * and <pipeline-host> the Azure DevOps pipeline (platform-{env}; the platform environment's are platform and environment).
 */
export function fill(text: string, ctx: PlanContext, env?: string): string {
  return text.replace(/<([a-z][a-z-]*)>/g, (all, name: string) => {
    if (name === "env") return env ?? all;
    if (name === "host") return ctx.host ?? all;
    if (name === "prefix") return ctx.prefix ?? all;
    if (name === "platform-env") return platformName("review", env, "env", ctx);
    if (name === "pipeline-env") return platformName("pipeline", env, "env", ctx);
    if (name === "platform-host") return platformName("review", ctx.host, "host", ctx);
    if (name === "pipeline-host") return platformName("pipeline", ctx.host, "host", ctx);
    return ctx.values?.[name] ?? PLACEHOLDER_DEFAULTS[name] ?? all;
  });
}

const NAMES_LABELS = {
  en: {
    title: "Names in Azure (ADR-0084): each environment's resources carry its role and token; the platform environment hosts no app",
    environment: (n: EnvironmentNames): string => `${n.name}: role ${n.role}, ${n.convention} convention, token ${n.token}`,
    resourceGroup: "resource group",
    identities: "identities group",
    bootstrap: "bootstrap deployment",
    platform: "platform deployment",
    records: "Entra records group",
    none: "none (it hosts no app)",
    review: "review environment",
    pipeline: "pipeline / workflow",
    refusedPrefix: (p: string): string => `naming.prefix "${p}" is a word that Azure names already contain (ADR-0084 section 4): a new instance chooses another before the first bootstrap (B01 stops there); a running instance keeps its prefix`,
  },
  cs: {
    title: "Názvy v Azure (ADR-0084): prostředky prostředí nesou jeho roli a token; platformní prostředí neprovozuje žádnou aplikaci",
    environment: (n: EnvironmentNames): string => `${n.name}: role ${n.role}, konvence ${n.convention}, token ${n.token}`,
    resourceGroup: "skupina prostředků",
    identities: "skupina identit",
    bootstrap: "nasazení bootstrapu",
    platform: "nasazení platformy",
    records: "skupina záznamů Entra",
    none: "žádná (neprovozuje aplikace)",
    review: "prostředí se schválením",
    pipeline: "pipeline / workflow",
    refusedPrefix: (p: string): string => `naming.prefix "${p}" je slovo, které názvy v Azure už obsahují (ADR-0084, oddíl 4): nová instance si před prvním bootstrapem zvolí jiný (B01 se tam zastaví); běžící instance si prefix ponechává`,
  },
} as const;

/** Each environment's names in Azure as text lines (nothing when the context has none). */
export function environmentNamesLines(ctx: PlanContext, lang: Lang): string[] {
  if (!ctx.environmentNames?.length) return [];
  const L = NAMES_LABELS[lang];
  const out: string[] = [L.title];
  for (const n of ctx.environmentNames) {
    out.push(`  ${L.environment(n)}`);
    out.push(`    ${L.resourceGroup}: ${n.resourceGroup}`, `    ${L.identities}: ${n.identitiesResourceGroup}`, `    ${L.bootstrap}: ${n.bootstrapDeployment}`, `    ${L.platform}: ${n.platformDeployment}`);
    out.push(`    ${L.records}: ${n.entraRecordsGroup ?? L.none}`, `    ${L.review}: ${n.reviewEnvironment}`, `    ${L.pipeline}: ${n.pipeline}`);
  }
  if (ctx.refusedPrefix !== undefined) out.push(`  ${L.refusedPrefix(ctx.refusedPrefix)}`);
  return out;
}

/** "Settings > General > Name, language and currency": where a setup step's card is in the portal. */
export function cardPath(card: SettingsCard, lang: Lang): string {
  return [lang === "cs" ? "Nastavení" : "Settings", tr(SETTINGS_SECTIONS[card.section], lang), tr(card.title, lang)].join(" > ");
}

/** The environments a step's commands run for: every one (the host first), or every one but the host. */
export function stepEnvironments(step: Step, ctx: PlanContext): readonly string[] | undefined {
  if (!step.forEach || !ctx.environments) return undefined;
  return step.forEach === "environment" ? ctx.environments : ctx.environments.filter((e) => e !== ctx.host);
}

/** The step's commands, filled; a per-environment step's once for each of `envs` (default: its environments). */
export function stepCommands(step: Step, ctx: PlanContext, envs?: readonly string[]): Command[] {
  const list = envs ?? stepEnvironments(step, ctx);
  const one = (env?: string): Command[] => step.commands.map((cmd) => ({ ...cmd, run: fill(cmd.run, ctx, env) }));
  return list ? list.flatMap((e) => one(e)) : one();
}

/** "`a`, then with `--apply`" for a preview and its --apply; otherwise the commands joined by "then". */
export function commandsLine(cmds: readonly Command[], lang: Lang, code = (s: string): string => `\`${s}\``): string {
  const then = lang === "cs" ? "pak" : "then";
  const withApply = lang === "cs" ? "pak s" : "then with";
  const parts: string[] = [];
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i]!;
    const next = cmds[i + 1];
    if (next && next.run === `${cmd.run} --apply`) {
      parts.push(`${code(cmd.run)}, ${withApply} ${code("--apply")}`);
      i++;
    } else parts.push(code(cmd.run));
  }
  return parts.join(`; ${then} `);
}

/** Who: the step's actor, then its tasks' actors (on `provider`, else on either). */
export function whoLine(step: Step, lang: Lang, provider?: ScmProvider): string {
  return actorsOf(step, provider)
    .map((a) => tr(ACTORS[a], lang))
    .join(", ");
}

/** A task's title with its condition and when it is done: "... (only when ...) (after the merge)". */
export function taskTitle(task: Task, lang: Lang): string {
  const when = task.onlyWhen ? ` (${tr(TASK_CONDITIONS[task.onlyWhen], lang)})` : "";
  const after = task.afterMerge ? (lang === "cs" ? " (po merge)" : " (after the merge)") : "";
  return `${tr(task.title, lang)}${when}${after}`;
}

/** What to do, in one line: the action text, the commands, the pipeline run. */
export function doLine(step: Step, ctx: PlanContext, lang: Lang, code?: (s: string) => string): string {
  const parts: string[] = [];
  const action = step.action ? fill(tr(step.action, lang), ctx) : step.pipeline && !step.action ? fill(step.pipeline, ctx) : "";
  if (action) parts.push(action);
  if (step.commands.length) parts.push(commandsLine(stepCommands(step, ctx), lang, code));
  return parts.join(lang === "cs" ? "; " : "; ");
}

const LABELS = {
  en: {
    plan: (phases: number, steps: number): string => `Onboarding an instance: ${phases} phases, ${steps} steps. instance.sh status shows where you are (read only).`,
    phase: "Phase",
    who: "who",
    needs: "needs",
    gate: "gate",
    skippable: "can be skipped",
  },
  cs: {
    plan: (phases: number, steps: number): string => `Onboarding instance: ${phases} fáze, ${steps} kroků. instance.sh status ukáže, kde jsi (jen čte).`,
    phase: "Fáze",
    who: "kdo",
    needs: "potřebuje",
    gate: "schválení",
    skippable: "lze přeskočit",
  },
} as const;

/** `platform instance plan` as text: every phase and step, who does it, the command. */
export function planText(lang: Lang, ctx: PlanContext = {}): string {
  const L = LABELS[lang];
  const out: string[] = [L.plan(PHASES.length, stepsFor(ctx.provider, ctx.githubHost).length), ""];
  for (const phase of PHASES) {
    out.push(`${L.phase} ${phase.id}: ${tr(phase.title, lang)} (${tr(phase.description, lang)})`);
    for (const step of stepsOf(phase.id, ctx.provider, ctx.githubHost)) {
      out.push(`  ${step.id}  ${tr(step.title, lang)}${step.onlyWhen ? ` (${tr(CONDITIONS[step.onlyWhen], lang)})` : ""}${step.skippable ? ` (${L.skippable})` : ""}`);
      const who = `${L.who}: ${whoLine(step, lang, ctx.provider)}${step.needs ? ` (${fill(tr(step.needs, lang), ctx)})` : ""}`;
      out.push(`       ${who}`);
      const action = step.action ? fill(tr(step.action, lang), ctx) : "";
      if (action) out.push(`       ${action}`);
      for (const cmd of stepCommands(step, ctx)) out.push(`       $ ${cmd.run}`);
      if (step.gates.length) out.push(`       ${L.gate}: ${step.gates.map((g) => tr(GATES[g], lang)).join("; ")}`);
      for (const [i, task] of stepTasks(step, ctx.provider).entries()) {
        out.push(`       ${i + 1}. ${taskTitle(task, lang)} (${tr(ACTORS[task.actor], lang)}${task.needs ? `: ${fill(tr(task.needs, lang), ctx)}` : ""})`);
        for (const cmd of task.commands) out.push(`          $ ${fill(cmd.run, ctx)}`);
        if (task.pipeline) out.push(`          ${fill(task.pipeline, ctx)}`);
      }
      for (const card of step.settings ?? []) out.push(`       ${cardPath(card, lang)}: ${card.keys.join(", ")}`);
    }
    out.push("");
  }
  const names = environmentNamesLines(ctx, lang);
  if (names.length) out.push(...names, "");
  return out.join("\n");
}

export const PLAN_BLOCK_START = "<!-- onboarding-plan:start";
export const PLAN_BLOCK_END = "<!-- onboarding-plan:end -->";

/** A runbook link relative to `from` (a path from the repository root, docs/runbooks/onboard-instance.md). */
export function runbookLink(target: string, from: string): string {
  const [file, anchor] = target.split("#") as [string, string | undefined];
  const fromParts = from.split("/").slice(0, -1);
  const toParts = file.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) common++;
  const rel = [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)].join("/");
  const sameFile = file === from;
  return `${sameFile ? "" : rel}${anchor ? `#${anchor}` : ""}`;
}

/** The runbook section's label for a link: "step 4" for onboard-instance.md, else the file's name. */
function sectionLabel(target: string, lang: Lang): string {
  const [file, anchor] = target.split("#") as [string, string | undefined];
  const n = /^(\d+)-/.exec(anchor ?? "");
  if (file.endsWith("/onboard-instance.md") && n) return lang === "cs" ? `krok ${n[1]}` : `step ${n[1]}`;
  return file.split("/").pop()!.replace(/\.md$/, "");
}

/**
 * `platform instance plan --format markdown`: the checklist at the top of docs/runbooks/onboard-instance.md, between
 * its marker comments (a test compares them). Links are relative to `from`.
 */
export function planMarkdown(lang: Lang, ctx: PlanContext = {}, from = "docs/runbooks/onboard-instance.md"): string {
  // Escapes Markdown outside `code` spans, which stay as they are.
  const md = (s: string): string => s.split(/(`[^`]*`)/).map((part) => (part.startsWith("`") ? part : part.replace(/([*_[\]<>|\\])/g, "\\$1"))).join("");
  const out: string[] = [];
  for (const phase of PHASES) {
    out.push(`**${md(tr(phase.title, lang))}** (\`${phase.id}\`): ${md(tr(phase.description, lang))}.`, "");
    for (const step of stepsOf(phase.id, ctx.provider, ctx.githubHost)) {
      const when = step.onlyWhen ? ` (${md(tr(CONDITIONS[step.onlyWhen], lang))})` : "";
      const skip = step.skippable ? ` (${LABELS[lang].skippable})` : "";
      const what = doLine(step, ctx, lang);
      const parts = [`**${step.id}** ${md(tr(step.title, lang))}${when}${skip}`, `*${whoLine(step, lang, ctx.provider)}*`];
      if (what) parts.push(md(what));
      parts.push(`[${sectionLabel(step.runbook, lang)}](${runbookLink(step.runbook, from)})`);
      out.push(`- [ ] ${parts.join(" · ")}`);
      for (const task of stepTasks(step, ctx.provider)) {
        const cmds = task.commands.length ? ` · ${commandsLine(task.commands.map((x) => ({ ...x, run: fill(x.run, ctx) })), lang)}` : "";
        const run = task.pipeline ? ` · \`${fill(task.pipeline, ctx)}\`` : "";
        out.push(`  - ${md(taskTitle(task, lang))} · *${tr(ACTORS[task.actor], lang)}*${cmds}${run}`);
      }
      for (const card of step.settings ?? []) out.push(`  - ${md(cardPath(card, lang))} · ${card.keys.map((k) => `\`${k}\``).join(", ")}`);
    }
    out.push("");
  }
  // An instance's names in Azure (the generic checklist of the runbook has none).
  const [title, ...lines] = environmentNamesLines(ctx, lang);
  if (title) {
    out.push(`**${md(title)}**`, "");
    for (const line of lines) {
      const sub = /^ {4}([^:]+): (.*)$/.exec(line);
      out.push(sub ? `  - ${md(sub[1]!)}: \`${sub[2]!}\`` : `- ${md(line.trim())}`);
    }
    out.push("");
  }
  return out.join("\n");
}

/** The marker block for the runbook: the start comment, the checklist, the end comment. */
export function planMarkdownBlock(lang: Lang = "en"): string {
  return `${PLAN_BLOCK_START} (generated by platform instance plan --format markdown --update docs/runbooks/onboard-instance.md from tools/platform-cli/src/onboarding/plan.ts: edit that file, not this list) -->\n\n${planMarkdown(lang)}\n${PLAN_BLOCK_END}`;
}

/** Replaces the marker block in `text`, or undefined when it has none (or only one marker). */
export function withPlanBlock(text: string, block: string): string | undefined {
  const start = text.indexOf(PLAN_BLOCK_START);
  const end = text.indexOf(PLAN_BLOCK_END);
  if (start < 0 || end < start) return undefined;
  return text.slice(0, start) + block + text.slice(end + PLAN_BLOCK_END.length);
}

/** The marker block of `text` as it is, or undefined. */
export function planBlockOf(text: string): string | undefined {
  const start = text.indexOf(PLAN_BLOCK_START);
  const end = text.indexOf(PLAN_BLOCK_END);
  if (start < 0 || end < start) return undefined;
  return text.slice(start, end + PLAN_BLOCK_END.length);
}

/** `platform instance plan --format json`: the definition itself, placeholders filled from the context. */
export function planJson(ctx: PlanContext = {}): unknown {
  return {
    formatVersion: PLAN_FORMAT_VERSION,
    provider: ctx.provider ?? "azureDevOps",
    ...(ctx.environmentNames?.length ? { environments: ctx.environmentNames } : {}),
    phases: PHASES.map((p) => ({ ...p, steps: stepsOf(p.id, ctx.provider, ctx.githubHost).map((s) => s.id) })),
    actors: ACTORS,
    gates: GATES,
    conditions: CONDITIONS,
    checks: CHECKS,
    taskConditions: TASK_CONDITIONS,
    steps: stepsFor(ctx.provider, ctx.githubHost).map((s) => ({
      ...s,
      commands: stepCommands(s, ctx),
      ...(s.action ? { action: { en: fill(s.action.en, ctx), cs: fill(s.action.cs, ctx) } } : {}),
      ...(s.tasks ? { tasks: stepTasks(s, ctx.provider) } : {}),
    })),
  };
}
