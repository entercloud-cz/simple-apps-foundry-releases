/**
 * The commands a stack tells an owner or their agent to run (templates/app/manifest.json `stacks.*.values.*_COMMAND`).
 *
 * A command is one command line, or steps run one after another. A step that differs between POSIX shells (Linux, macOS)
 * and Windows names both. Nothing is chained with `&&`: Windows PowerShell 5.1 doesn't know it, and an agent's shell may
 * be cmd, PowerShell or Git Bash (US16.28). The templates get two forms of every command:
 *
 *   {{X_COMMAND}}        for a sentence or a table cell: a code span per step, "`a`, then `b`"
 *   {{X_COMMAND_LINES}}  for a code block: one command per line, a Windows variant as a comment line
 */

/** One step: the same command line on every system, or one for POSIX shells and one for Windows (cmd and PowerShell). */
export type CommandStep = string | { posix: string; windows: string };

/** A stack value: text or one command line (a string), or the steps of a command. */
export type StackValue = string | CommandStep[];

const COMMAND_KEY_RE = /^[A-Z][A-Z0-9_]*_COMMAND$/;
/** A code span, a table cell and a placeholder must survive the command line. */
const UNSAFE_COMMAND = /[`|\r\n]|\{\{/;
/** Chains that only some shells run: `&&` and `||` not in Windows PowerShell 5.1, `;` not in cmd. */
const CHAIN = /&&|\|\||;/;
/** In a plain string, which may also be a sentence ("none: a website installs nothing; ..."), only the operators. */
const CHAIN_OPERATOR = /&&|\|\|/;
/** A plain string also lands in a code span and a table cell; its line breaks and "{{" are refused with every value. */
const UNSAFE_INLINE = /[`|]/;

export function isCommandKey(name: string): boolean {
  return COMMAND_KEY_RE.test(name);
}

function lines(step: CommandStep): string[] {
  return typeof step === "string" ? [step] : [step.posix, step.windows];
}

/** What is wrong with a stack's values, as sentences that start with the value's name; empty when they are fine. */
export function stackValueProblems(values: unknown): string[] {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return ["values must be an object."];
  const problems: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string") {
      if (isCommandKey(name) && CHAIN_OPERATOR.test(value)) problems.push(`${name} chains commands (&& or ||), which not every shell runs: write it as a list of steps.`);
      else if (isCommandKey(name) && UNSAFE_INLINE.test(value)) problems.push(`${name} contains a backtick or |, which a code span or a table cell can't hold.`);
      continue;
    }
    if (!isCommandKey(name)) {
      problems.push(`${name} must be a string: only a *_COMMAND value may be a list of steps.`);
      continue;
    }
    if (!Array.isArray(value) || value.length === 0) {
      problems.push(`${name} must be a command line or a list of steps with at least one step.`);
      continue;
    }
    value.forEach((step: unknown, i) => {
      const ok =
        typeof step === "string" ||
        (typeof step === "object" && step !== null && !Array.isArray(step) && Object.keys(step).sort().join() === "posix,windows" && typeof (step as { posix: unknown }).posix === "string" && typeof (step as { windows: unknown }).windows === "string");
      if (!ok) {
        problems.push(`${name}[${i}] must be a command line or { "posix": "...", "windows": "..." }.`);
        return;
      }
      for (const line of lines(step as CommandStep)) {
        if (line.trim() === "") problems.push(`${name}[${i}] has an empty command line.`);
        else if (UNSAFE_COMMAND.test(line)) problems.push(`${name}[${i}] contains a backtick, |, a line break or "{{".`);
        else if (CHAIN.test(line)) problems.push(`${name}[${i}] chains commands (&&, || or ;), which not every shell runs: make it two steps.`);
      }
    });
  }
  return problems;
}

/** A command for a sentence or a table cell: a code span per step, a Windows variant in brackets, steps joined by "then". */
export function commandInline(value: StackValue): string {
  if (typeof value === "string") return `\`${value}\``;
  return value.map((step) => (typeof step === "string" ? `\`${step}\`` : `\`${step.posix}\` (Windows: \`${step.windows}\`)`)).join(", then ");
}

/** A command for a code block: one command per line; a step's Windows variant follows it as a comment line. */
export function commandLines(value: StackValue): string {
  if (typeof value === "string") return value;
  return value.flatMap((step) => (typeof step === "string" ? [step] : [step.posix, `# Windows: ${step.windows}`])).join("\n");
}

/**
 * The placeholder values of a stack: every value as text, and for each command X_COMMAND its two forms (above). A value
 * that isn't a command stays as it is.
 */
export function stackPlaceholders(values: Record<string, StackValue>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (isCommandKey(name)) {
      out[name] = commandInline(value);
      out[`${name}_LINES`] = commandLines(value);
    } else out[name] = value as string;
  }
  return out;
}

/** True for a placeholder that may hold line breaks: a command's form for code blocks. */
export function isLinesPlaceholder(name: string): boolean {
  return name.endsWith("_COMMAND_LINES") && isCommandKey(name.slice(0, -"_LINES".length));
}
