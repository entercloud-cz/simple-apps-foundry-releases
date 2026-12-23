import { CheckFailed } from "./check-failed.js";

/**
 * An input naming.bicep refuses: thrown by every name function of naming.ts and by the cell names of capacity.ts, with a
 * `naming:` message. A CheckFailed, so the CLI reports it as a failed check (exit 1), never as an internal error.
 *
 * Its own file so that naming.ts and capacity.ts both import it without importing each other; naming.ts re-exports it.
 * Browser-safe: it imports only check-failed.ts.
 */
export class NamingError extends CheckFailed {
  constructor(message: string) {
    super([message]);
  }
}
