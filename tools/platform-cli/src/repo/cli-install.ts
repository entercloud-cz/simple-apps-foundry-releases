/**
 * How an app repository's agent installs the platform CLI it is pinned to (AGENTS.md's Commands table, placeholder
 * PLATFORM_CLI_INSTALL): the tarball of exactly that version from the instance's releases repository
 * (instance.yaml `coreReleases.repository`, ADR-0067; the portal's public /config.json `cli.releases`), never a
 * package by name from a public registry. The agent runs the command itself, so the user never has to find the file.
 *
 * Browser-safe: no Node imports.
 */

/** The file name of the CLI tarball a core release carries (release-bundle.mjs). */
export const CLI_TARBALL_PREFIX = "simple-apps-foundry-platform-cli-";

/** A releases repository address: https, host and path segments only (no query, quote, backtick or pipe). */
const RELEASES_RE = /^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._-]+)+\/?$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** The CLI tarball of a core version in a releases repository (GitHub release assets), or undefined. */
export function cliDownloadUrl(releases: string | undefined, coreVersion: string | undefined): string | undefined {
  if (!releases || !coreVersion || !RELEASES_RE.test(releases) || !VERSION_RE.test(coreVersion)) return undefined;
  const tag = coreVersion.startsWith("v") ? coreVersion : `v${coreVersion}`;
  return `${releases.replace(/\/+$/, "")}/releases/download/${tag}/${CLI_TARBALL_PREFIX}${tag.slice(1)}.tgz`;
}

/**
 * The releases repository as the dev container's install script names it (placeholder PLATFORM_CLI_RELEASES): the
 * address without a trailing slash, or `none` when the instance names none (or none that is a plain https address). The
 * script builds the same tarball address as cliDownloadUrl from it and the version in `.platform/cli-version`, so the
 * dev container installs what AGENTS.md's install command installs, also after a template update changed the version.
 */
export function cliReleasesValue(releases: string | undefined): string {
  return releases && RELEASES_RE.test(releases) ? releases.replace(/\/+$/, "") : "none";
}

/**
 * The install command of a CLI version (no leading v). Without a releases repository (an instance that doesn't name
 * one) the command names the file alone; AGENTS.md says where it comes from then.
 */
export function cliInstallCommand(releases: string | undefined, cliVersion: string): string {
  const target = cliDownloadUrl(releases, cliVersion) ?? `${CLI_TARBALL_PREFIX}${cliVersion.replace(/^v/, "")}.tgz`;
  return `npm install --global --ignore-scripts ${target}`;
}

/** The releases repository an AGENTS.md's install command names, or undefined (an older AGENTS.md, or none named). */
export function releasesOfAgentsMd(text: string): string | undefined {
  const m = /npm install --global --ignore-scripts (https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._-]+)+?)\/releases\/download\/v[0-9][0-9A-Za-z.+-]*\//.exec(text);
  return m && RELEASES_RE.test(m[1] as string) ? m[1] : undefined;
}
