/**
 * Azure DevOps agents interpret `##vso[...]` logging commands and `##[...]` formatting commands
 * anywhere in a line written to stdout or stderr. Text the CLI did not write itself (file
 * contents, docker output, image data, Trivy output, ARM errors) could carry such a command and
 * set variables, upload files or fake log groups in a trusted job. Every byte the CLI prints goes
 * through this function, so a zero-width space is inserted between the two `#` (case-insensitive,
 * like the agent's own parser). On GitHub (GITHUB_ACTIONS set, ADR-0081 section 4) a workflow
 * command is a line that starts with `::` once the runner has trimmed its leading white space
 * (.NET's, which includes U+0085), so a line start's `::` gets the zero-width space too. An IPv6
 * address inside a message stays as it is. (`saf_neutralise` in scripts/ci.sh breaks every `::`: sed
 * can't match that white space reliably.) The only command the CLI emits on purpose is the output
 * variable of `platform pipeline deploy-branch --set-output`, written past this function.
 */
const ZWSP = "​";
const GITHUB_COMMAND_START = /^([\s\u0085]*):(?=:)/gm;

export function neutralize(text: string): string {
  return neutralizeFor(text, process.env);
}

/** `neutralize` for the CI provider of `env`: GitHub's rule as soon as GITHUB_ACTIONS is set at all. */
export function neutralizeFor(text: string, env: NodeJS.ProcessEnv): string {
  const ado = text.replace(/##(?=vso\[|\[)/gi, `#${ZWSP}#`);
  return env.GITHUB_ACTIONS ? ado.replace(GITHUB_COMMAND_START, `$1:${ZWSP}`) : ado;
}
