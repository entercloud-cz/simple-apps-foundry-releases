import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cliDownloadUrl, cliInstallCommand, releasesOfAgentsMd } from "../src/repo/cli-install.js";
import { parseAgentsMd } from "../src/repo/agent-files.js";
import { portalReleases } from "../src/portal/index.js";

const RELEASES = "https://github.com/contoso/simple-apps-foundry-releases";

describe("the platform CLI's install command in AGENTS.md", () => {
  it("names the tarball of exactly the pinned version in the instance's releases repository", () => {
    assert.equal(
      cliInstallCommand(RELEASES, "0.2.0-rc.20"),
      `npm install --global --ignore-scripts ${RELEASES}/releases/download/v0.2.0-rc.20/simple-apps-foundry-platform-cli-0.2.0-rc.20.tgz`,
    );
    assert.equal(cliDownloadUrl(`${RELEASES}/`, "v1.0.0"), `${RELEASES}/releases/download/v1.0.0/simple-apps-foundry-platform-cli-1.0.0.tgz`);
  });

  it("without a releases repository, or with an address it can't trust, names the file alone", () => {
    assert.equal(cliInstallCommand(undefined, "0.2.0"), "npm install --global --ignore-scripts simple-apps-foundry-platform-cli-0.2.0.tgz");
    for (const bad of ["javascript:alert(1)", "http://github.com/contoso/r", "https://github.com/contoso/r?x=1", "https://github.com/contoso/r`x`", "https://github.com/a|b/c"]) {
      assert.equal(cliDownloadUrl(bad, "v1.0.0"), undefined, bad);
    }
    assert.equal(cliDownloadUrl(RELEASES, "latest"), undefined);
  });

  it("reads the releases repository back from a rendered AGENTS.md (agent-files update offline keeps it)", () => {
    const md = `| Install the platform CLI (once) | \`${cliInstallCommand(RELEASES, "0.2.0-rc.20")}\` |\n`;
    assert.equal(releasesOfAgentsMd(md), RELEASES);
    assert.equal(parseAgentsMd(md).releases, RELEASES);
    assert.equal(releasesOfAgentsMd(`\`${cliInstallCommand(undefined, "0.2.0")}\``), undefined);
    assert.equal(parseAgentsMd("the platform team says where the releases are").releases, undefined);
  });

  it("asks the portal's public configuration, without a sign-in, and ignores anything else", async () => {
    const seen: string[] = [];
    const answer = (body: unknown, status = 200) =>
      (async (url: string | URL | Request) => {
        seen.push(String(url));
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
    assert.equal(await portalReleases("https://portal.contoso.com/", answer({ cli: { clientId: "x", releases: RELEASES } })), RELEASES);
    assert.equal(seen[0], "https://portal.contoso.com/config.json");
    assert.equal(await portalReleases("https://portal.contoso.com", answer({ cli: { releases: "javascript:alert(1)" } })), undefined);
    assert.equal(await portalReleases("https://portal.contoso.com", answer({}, 503)), undefined);
    assert.equal(await portalReleases("not a portal", answer({ cli: { releases: RELEASES } })), undefined);
    const failing = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    assert.equal(await portalReleases("https://portal.contoso.com", failing), undefined);
  });
});
