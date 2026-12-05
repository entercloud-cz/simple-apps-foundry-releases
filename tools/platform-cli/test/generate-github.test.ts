import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { AI_GUIDE_FILES } from "../src/onboarding/agent-files.js";
import { GITHUB_CHECKOUT, GITHUB_CODEOWNERS, GITHUB_CORE_INPUTS_JSON, GITHUB_VALIDATION_YAML, githubPlatformYaml, renderGenerated } from "../src/provisioning/generate.js";
import { loadInstanceFile } from "../src/provisioning/model.js";
import { cli, REPO_ROOT, tmp } from "./helpers.js";

// `platform generate` for an instance on GitHub (ADR-0081 sections 3 and 8, US16.09): platform-config's validation
// workflow, its code owners and the AI guide; no Azure DevOps pipeline, no delivery.yml.
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const GITHUB_EXAMPLE = join(REPO_ROOT, "config", "examples", "instance.github.example.yaml");
const SKETCH = join(REPO_ROOT, "pipelines", "github", "tests", "fixtures", "good", "platform-config-validation.yml");
const PLATFORM_SKETCH = join(REPO_ROOT, "pipelines", "github", "tests", "fixtures", "good", "platform-config-platform-prod.yml");

/** A platform-config checkout of the GitHub example, with instance.yaml changed by `edit`. */
function configDir(edit: (doc: Doc) => void = () => undefined): string {
  const dir = tmp("pc-gen-gh-");
  const doc = parse(readFileSync(GITHUB_EXAMPLE, "utf8")) as Doc;
  edit(doc);
  writeFileSync(join(dir, "instance.yaml"), stringify(doc));
  return dir;
}

describe("platform generate on GitHub (ADR-0081)", () => {
  it("renders the validation and platform workflows with their inputs, CODEOWNERS and the AI guide, nothing of Azure DevOps", () => {
    const files = renderGenerated(loadInstanceFile(GITHUB_EXAMPLE), []);
    assert.deepEqual(
      [...files.keys()].sort(),
      [
        GITHUB_VALIDATION_YAML,
        GITHUB_CODEOWNERS,
        githubPlatformYaml("nonprod"),
        githubPlatformYaml("prod"),
        "pipelines/inputs/platform-nonprod.json",
        "pipelines/inputs/platform-prod.json",
        GITHUB_CORE_INPUTS_JSON,
        ...AI_GUIDE_FILES,
      ].sort(),
    );
    // The workflow check-workflows.py holds to its rules is exactly what the example renders.
    assert.equal(files.get(GITHUB_VALIDATION_YAML), readFileSync(SKETCH, "utf8"));
    const wf = parse(files.get(GITHUB_VALIDATION_YAML)!) as Doc;
    assert.deepEqual(wf.on, { pull_request: { branches: ["main"] } });
    assert.deepEqual(wf.permissions, {});
    assert.deepEqual(Object.keys(wf.jobs), ["validation"]);
    assert.deepEqual(wf.jobs.validation.permissions, { contents: "read" });
    assert.deepEqual(wf.jobs.validation.steps.map((s: Doc) => s.uses), [GITHUB_CHECKOUT.split(" ")[0], "contoso/contoso-core/pipelines/github/actions/validation@v0.1.0"]);
    assert.deepEqual(wf.jobs.validation.steps[0].with, { path: "s/config", "fetch-depth": 2, "persist-credentials": false });
    assert.match(files.get(GITHUB_CODEOWNERS)!, /^\* @contoso\/contoso-platform$/m);
  });

  it("the platform workflow: core's saf-platform.yml at the release tag, triggered by its own inputs; core.json names the release", () => {
    const files = renderGenerated(loadInstanceFile(GITHUB_EXAMPLE), []);
    assert.equal(files.get(githubPlatformYaml("prod")), readFileSync(PLATFORM_SKETCH, "utf8"));
    const wf = parse(files.get(githubPlatformYaml("nonprod"))!) as Doc;
    assert.deepEqual(wf.on, { push: { branches: ["main"], paths: [".github/workflows/platform-nonprod.yml", "pipelines/inputs/platform-nonprod.json", "pipelines/inputs/core.json"] }, workflow_dispatch: {} });
    assert.deepEqual(wf.permissions, {});
    assert.deepEqual(wf.jobs, { platform: { uses: "contoso/contoso-core/.github/workflows/saf-platform.yml@v0.1.0", permissions: { contents: "read", "id-token": "write" } } });
    assert.doesNotMatch(files.get(githubPlatformYaml("nonprod"))!, /and the portal/);
    assert.deepEqual(JSON.parse(files.get(GITHUB_CORE_INPUTS_JSON)!), { coreVersion: "v0.1.0", releasesRepository: "https://github.com/contoso/simple-apps-foundry-releases" });
    // The platform inputs are the same file as on Azure DevOps (ADR-0074).
    const dir = configDir((d) => {
      delete d.coreReleases;
    });
    assert.throws(() => renderGenerated(loadInstanceFile(join(dir, "instance.yaml")), []), /take core from coreReleases\.repository/);
  });

  it("pins actions/checkout as core CI does", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "core-ci.yml"), "utf8");
    const pins = new Set([...ci.matchAll(/uses: (actions\/checkout@[0-9a-f]{40} # v[0-9.]+)/g)].map((m) => m[1]));
    assert.deepEqual([...pins], [GITHUB_CHECKOUT]);
  });

  it("follows the instance: its default branch, organisation, prefix and core version", () => {
    const dir = configDir((d) => {
      d.coreVersion = "v1.2.3";
      d.naming.prefix = "fabrikam";
      d.scm.github.organization = "fabrikam-it";
      d.scm.github.platformConfigDefaultBranch = "trunk";
    });
    const files = renderGenerated(loadInstanceFile(join(dir, "instance.yaml")), []);
    const wf = files.get(GITHUB_VALIDATION_YAML)!;
    assert.match(wf, /^ {6}- trunk$/m);
    assert.match(wf, /uses: fabrikam-it\/fabrikam-core\/pipelines\/github\/actions\/validation@v1\.2\.3$/m);
    assert.match(wf, /ruleset fabrikam-platform-config/);
    assert.match(files.get(GITHUB_CODEOWNERS)!, /^\* @fabrikam-it\/fabrikam-platform$/m);
  });

  it("generate writes them, --check passes, then reports a hand edit; an app definition gets no delivery.yml", () => {
    const dir = configDir();
    const r = cli(["generate", "--config-dir", dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^created {3}\.github\/workflows\/validation\.yml$/m);
    assert.equal(cli(["generate", "--config-dir", dir, "--check"]).code, 0);
    writeFileSync(join(dir, GITHUB_VALIDATION_YAML), readFileSync(join(dir, GITHUB_VALIDATION_YAML), "utf8").replace("timeout-minutes: 20", "timeout-minutes: 5"));
    const drift = cli(["generate", "--config-dir", dir, "--check"]);
    assert.notEqual(drift.code, 0);
    assert.match(drift.stdout + drift.stderr, /\.github\/workflows\/validation\.yml/);
    // An app's definition is validated against the instance (an Azure DevOps repository is refused on GitHub; the
    // GitHub repository of app.yaml comes with US16.12), and no delivery.yml is written: on GitHub an app's delivery
    // runs from the caller file in its own repository.
    mkdirSync(join(dir, "apps", "hotel-inventory"), { recursive: true });
    writeFileSync(join(dir, "apps", "hotel-inventory", "app.yaml"), readFileSync(join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml")));
    const withApp = cli(["generate", "--config-dir", dir]);
    assert.equal(withApp.code, 1);
    assert.match(withApp.stderr, /apps\/hotel-inventory\/app\.yaml: line \d+: repository\.provider: this instance uses github repositories/);
    assert.equal(renderGenerated(loadInstanceFile(join(dir, "instance.yaml")), []).has("apps/hotel-inventory/delivery.yml"), false);
  });
});
