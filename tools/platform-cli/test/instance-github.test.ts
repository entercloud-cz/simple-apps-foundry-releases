import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { cli, REPO_ROOT, tmp } from "./helpers.js";

// `platform instance inputs bootstrap` for an instance on GitHub (ADR-0081 section 6): the App keys vault and
// their signers in the portal host, no ADO automation federation, pass 1 only.
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const GITHUB_EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.github.example.yaml");
const EXAMPLES = join(REPO_ROOT, "infra", "platform", "instance", "examples");
const GITHUB_IDS = join(REPO_ROOT, "tools", "platform-cli", "test", "fixtures", "instance", "github-config.json");

function inputs(args: string[], instance = GITHUB_EXAMPLE): { code: number | null; stderr: string; out?: Doc } {
  const r = cli(["instance", "inputs", "bootstrap", "--instance", instance, ...args]);
  let out: Doc | undefined;
  try {
    out = JSON.parse(r.stdout) as Doc;
  } catch {
    out = undefined;
  }
  return { code: r.code, stderr: r.stderr, out };
}

describe("platform instance inputs bootstrap on GitHub", () => {
  it("the portal host gets the App keys and, once scm.github.apps is set, their signers; exactly the example", () => {
    const host = inputs(["--env", "prod", "--pass", "1", "--github", GITHUB_IDS]);
    assert.equal(host.code, 0, host.stderr);
    assert.deepEqual(host.out, JSON.parse(readFileSync(join(EXAMPLES, "contoso-github-prod.bootstrap.json"), "utf8")));
    const doc = parse(readFileSync(GITHUB_EXAMPLE, "utf8")) as Doc;
    delete doc.scm.github.apps;
    const before = join(tmp(), "instance.yaml");
    writeFileSync(before, stringify(doc));
    assert.deepEqual(inputs(["--env", "prod", "--pass", "1"], before).out?.github, { appsImported: false });
  });

  it("--github: the federation of core's platform workflow in every environment; without it none; never on Azure DevOps", () => {
    const outputs = join(REPO_ROOT, "tools", "platform-cli", "test", "fixtures", "instance", "bootstrap-prod.outputs.json");
    const nonprod = inputs(["--env", "nonprod", "--pass", "1", "--outputs", `prod=${outputs}`, "--github", GITHUB_IDS]);
    assert.equal(nonprod.code, 0, nonprod.stderr);
    assert.deepEqual(nonprod.out?.githubFederation, {
      issuer: "https://token.actions.githubusercontent.com",
      organization: "contoso",
      ownerId: "100000001",
      platformConfig: "contoso-platform-config",
      platformConfigId: "200000002",
    });
    assert.equal(nonprod.out?.github, null);
    assert.equal(inputs(["--env", "prod", "--pass", "1"]).out?.githubFederation, null);
    const ado = inputs(["--env", "prod", "--pass", "1", "--github", GITHUB_IDS], join(REPO_ROOT, "config", "examples", "instance.example.yaml"));
    assert.equal(ado.code, 2);
    assert.match(ado.stderr, /--github is for an instance on GitHub/);
    const bad = join(tmp(), "bad.json");
    writeFileSync(bad, JSON.stringify({ organization: "x" }));
    assert.match(inputs(["--env", "prod", "--pass", "1", "--github", bad]).stderr, /--github has no organizationId and config\.repository/);
  });

  it("outside the portal host and on Azure DevOps: github null", () => {
    const outputs = join(REPO_ROOT, "tools", "platform-cli", "test", "fixtures", "instance", "bootstrap-prod.outputs.json");
    const nonprod = inputs(["--env", "nonprod", "--pass", "1", "--outputs", `prod=${outputs}`]);
    assert.equal(nonprod.code, 0, nonprod.stderr);
    assert.equal(nonprod.out?.github, null);
    const ado = inputs(["--env", "prod", "--pass", "1"], join(REPO_ROOT, "config", "examples", "instance.example.yaml"));
    assert.equal(ado.out?.github, null);
  });

  it("refuses pass 2: a GitHub instance has no service connections to read", () => {
    const r = inputs(["--env", "prod", "--pass", "2"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /a GitHub instance's federated credentials come with its workflows \(ADR-0081\), so its bootstrap runs with --pass 1/);
  });
});
