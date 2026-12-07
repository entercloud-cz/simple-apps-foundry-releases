import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Whether this system lets the tests create a symbolic link. Windows refuses (EPERM) unless developer mode is on or
 * the process is elevated; a hosted Windows runner is elevated, a developer's computer often isn't.
 */
export const CAN_SYMLINK: boolean = (() => {
  const dir = mkdtempSync(join(tmpdir(), "pc-symlink-"));
  try {
    writeFileSync(join(dir, "file"), "");
    symlinkSync(join(dir, "file"), join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** The options of a test that creates a symbolic link: skipped, with the reason, where the system refuses them. */
export const NEEDS_SYMLINKS: { skip?: string } = CAN_SYMLINK ? {} : { skip: "this system refuses symbolic links (Windows without developer mode)" };
