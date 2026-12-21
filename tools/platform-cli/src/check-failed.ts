/**
 * A check failed: exit code 1, one stderr line per problem. Messages may contain untrusted text;
 * the dispatcher neutralises everything it prints.
 *
 * Its own file, with no import, so the browser-safe names (naming.ts, NamingError) can extend it; pipeline/common.ts
 * re-exports it for the rest of the CLI.
 */
export class CheckFailed extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
  }
}
