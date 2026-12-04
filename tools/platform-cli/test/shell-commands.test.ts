import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { fakeBin, REPO_ROOT, tmp } from "./helpers.js";
import { CheckFailed } from "../src/pipeline/common.js";
import { agentFilesBehind } from "../src/repo/agent-files.js";
import { commandInline, commandLines, isCommandKey, isLinesPlaceholder, stackPlaceholders, stackValueProblems } from "../src/repo/commands.js";
import type { StackValue } from "../src/repo/commands.js";
import { loadManifest, renderAppRepo, sameFileContent } from "../src/repo/render.js";
import type { RepoRender } from "../src/repo/render.js";
import { toolVersion } from "../src/version.js";

/**
 * The commands an owner or their agent is told to run work in every shell (US16.28): PowerShell 7, Windows PowerShell
 * 5.1, cmd, Git Bash and POSIX shells. So no command is a chain, the Python starter needs no activated environment,
 * the local smoke test is a Node script, and a file an editor saved with Windows line endings is still current.
 */
const TEMPLATES = join(REPO_ROOT, "templates");
const INSTANCE = join(REPO_ROOT, "config", "examples", "instance.example.yaml");
const APP = join(REPO_ROOT, "config", "examples", "apps", "hotel-inventory", "app.yaml");
const WEBSITE = join(REPO_ROOT, "config", "examples", "apps", "hotel-news", "app.yaml");
const SMOKE = join(TEMPLATES, "app", "agent-files", "skills", "testing-smoke", "scripts", "smoke-local.mjs");
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const instanceText = ((): string => {
  const inst = parse(readFileSync(INSTANCE, "utf8")) as Doc;
  inst.coreVersion = `v${toolVersion()}`;
  return stringify(inst);
})();

function render(template: "node-ts" | "python-fastapi" | "dotnet" | "byo" | "static"): RepoRender {
  return renderAppRepo(instanceText, readFileSync(template === "static" ? WEBSITE : APP, "utf8"), { templatesDir: TEMPLATES, date: "2026-12-04", template });
}

const text = (r: RepoRender, path: string): string => r.files.find((f) => f.path === path)?.content.toString("utf8") ?? assert.fail(`${path} not rendered`);

/** The lines of a Markdown text that a person or an agent would run: shell code blocks and the rows of a table. */
function commandLinesOf(markdown: string): string[] {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const m = /^\s*```(\S*)/.exec(line);
    if (m) fence = fence === undefined ? (m[1] ?? "") : undefined;
    else if (fence !== undefined ? ["", "bash", "sh", "shell", "console", "powershell", "text"].includes(fence) : line.startsWith("|")) out.push(line);
  }
  return out;
}

describe("a stack's commands: steps, never a chain", () => {
  it("renders a command line, steps and a step with a Windows variant in both forms", () => {
    assert.equal(commandInline("npm ci"), "`npm ci`");
    assert.equal(commandLines("npm ci"), "npm ci");
    const steps: StackValue = ["python -m venv .venv", { posix: ".venv/bin/python -m pip install -r r.txt", windows: ".venv\\Scripts\\python -m pip install -r r.txt" }];
    assert.equal(commandInline(steps), "`python -m venv .venv`, then `.venv/bin/python -m pip install -r r.txt` (Windows: `.venv\\Scripts\\python -m pip install -r r.txt`)");
    assert.equal(commandLines(steps), "python -m venv .venv\n.venv/bin/python -m pip install -r r.txt\n# Windows: .venv\\Scripts\\python -m pip install -r r.txt");
    assert.deepEqual(stackPlaceholders({ STACK_ID: "x", TEST_COMMAND: ["a", "b"] }), { STACK_ID: "x", TEST_COMMAND: "`a`, then `b`", TEST_COMMAND_LINES: "a\nb" });
    assert.equal(isCommandKey("LINT_COMMAND"), true);
    assert.equal(isCommandKey("LINT_COMMAND_LINES"), false);
    assert.equal(isCommandKey("PLATFORM_CLI_INSTALL"), false);
    assert.equal(isLinesPlaceholder("LINT_COMMAND_LINES"), true);
    assert.equal(isLinesPlaceholder("NOTES_LINES"), false);
  });

  it("refuses a chain and a value a table cell or a code span can't hold", () => {
    assert.deepEqual(stackValueProblems({ STACK_ID: "x", BUILD_COMMAND: "none: the platform builds nothing; commit the files", TEST_COMMAND: ["a", { posix: "b", windows: "c" }] }), []);
    const problems = (values: unknown): string => stackValueProblems(values).join(" ");
    assert.match(problems({ TEST_COMMAND: "npm ci && npm test" }), /TEST_COMMAND chains commands/);
    assert.match(problems({ TEST_COMMAND: "a || b" }), /TEST_COMMAND chains commands/);
    assert.match(problems({ TEST_COMMAND: "npm test | tee test.log" }), /TEST_COMMAND contains a backtick or \|/);
    assert.match(problems({ TEST_COMMAND: "run `x`" }), /TEST_COMMAND contains a backtick or \|/);
    assert.deepEqual(problems({ STACK_LABEL: "Node | TypeScript" }), "", "a value that isn't a command is not a code span");
    assert.match(problems({ TEST_COMMAND: ["a && b"] }), /TEST_COMMAND\[0\] chains commands/);
    assert.match(problems({ TEST_COMMAND: ["a; b"] }), /TEST_COMMAND\[0\] chains commands/);
    assert.match(problems({ TEST_COMMAND: [{ posix: "a", windows: "b && c" }] }), /TEST_COMMAND\[0\] chains commands/);
    assert.match(problems({ TEST_COMMAND: ["a | b"] }), /TEST_COMMAND\[0\] contains a backtick, \|/);
    assert.match(problems({ TEST_COMMAND: ["a `b`"] }), /TEST_COMMAND\[0\] contains a backtick/);
    assert.match(problems({ TEST_COMMAND: ["a\nb"] }), /a line break/);
    assert.match(problems({ TEST_COMMAND: [" "] }), /empty command line/);
    assert.match(problems({ TEST_COMMAND: [] }), /at least one step/);
    assert.match(problems({ TEST_COMMAND: [{ posix: "a" }] }), /TEST_COMMAND\[0\] must be a command line or \{ "posix"/);
    assert.match(problems({ TEST_COMMAND: [{ posix: "a", windows: "b", fish: "c" }] }), /TEST_COMMAND\[0\] must be/);
    assert.match(problems({ STACK_NAME: ["a"] }), /STACK_NAME must be a string/);
    assert.match(problems({ SOME_COMMAND: 5 }), /SOME_COMMAND must be a command line or a list/);
    assert.match(problems([]), /values must be an object/);
  });

  it("the manifest loader refuses a stack whose command is a chain", () => {
    const copy = join(tmp("pc-chain-"), "templates");
    cpSync(join(TEMPLATES, "app"), join(copy, "app"), { recursive: true });
    cpSync(join(TEMPLATES, "stacks"), join(copy, "stacks"), { recursive: true, filter: (src) => !/[\\/](node_modules|bin|obj)$/.test(src) });
    const file = join(copy, "app", "manifest.json");
    assert.doesNotThrow(() => loadManifest(copy));
    const m = JSON.parse(readFileSync(file, "utf8")) as Doc;
    m.stacks["node-ts"].values.TEST_COMMAND = "npm ci && npm test";
    writeFileSync(file, JSON.stringify(m));
    assert.throws(() => loadManifest(copy), (e: unknown) => e instanceof CheckFailed && /stacks\.node-ts\.values: TEST_COMMAND chains commands/.test(e.problems.join("\n")));
  });
});

describe("the rendered starters: commands for every shell", () => {
  it("no stack's AGENTS.md, README or skill tells anybody to chain commands or to activate an environment", () => {
    for (const template of ["node-ts", "python-fastapi", "dotnet", "byo", "static"] as const) {
      const r = render(template);
      for (const f of r.files.filter((x) => x.path.endsWith(".md") && !x.path.startsWith(".claude/"))) {
        for (const line of commandLinesOf(f.content.toString("utf8"))) {
          assert.doesNotMatch(line, /&&|\|\|/, `${template} ${f.path}: ${line}`);
          assert.doesNotMatch(line, /activate|^\s*(source|\.) /, `${template} ${f.path}: ${line}`);
          assert.doesNotMatch(line, /--path \//, `${template} ${f.path}: a path with a leading slash, which Git Bash rewrites: ${line}`);
        }
      }
    }
  });

  it("the user guide's commands for owners don't chain either", () => {
    const guide = join(REPO_ROOT, "docs", "user-guide");
    const pages = readdirSync(guide).filter((f) => f.endsWith(".md"));
    assert.ok(pages.length > 20, "the user guide's pages were found");
    for (const page of pages) {
      for (const line of commandLinesOf(readFileSync(join(guide, page), "utf8"))) {
        assert.doesNotMatch(line, /&&|\|\|/, `docs/user-guide/${page}: ${line}`);
        assert.doesNotMatch(line, /--path \//, `docs/user-guide/${page}: a path with a leading slash, which Git Bash rewrites: ${line}`);
      }
    }
  });

  it("python-fastapi: the project environment's own Python, with the Windows spelling beside it", () => {
    const r = render("python-fastapi");
    const agents = text(r, "AGENTS.md");
    assert.match(agents, /^\| Install dependencies \| `python -m venv \.venv`, then `\.venv\/bin\/python -m pip install -r requirements-dev\.txt` \(Windows: `\.venv\\Scripts\\python -m pip install -r requirements-dev\.txt`\) \|$/m);
    assert.match(agents, /^\| Tests \| `\.venv\/bin\/python -m pytest` \(Windows: `\.venv\\Scripts\\python -m pytest`\) \|$/m);
    assert.match(agents, /^\| Lint and type checks \| `\.venv\/bin\/python -m ruff check \.` \(Windows: .*\), then `\.venv\/bin\/python -m ruff format --check \.` \(Windows: .*\) \|$/m);
    assert.match(agents, /^\| Run locally \| `\.venv\/bin\/python -m app` \(Windows: `\.venv\\Scripts\\python -m app`\) → http:\/\/localhost:8080 \|$/m);
    const readme = text(r, "README.md");
    assert.match(readme, /^python -m venv \.venv\n\.venv\/bin\/python -m pip install -r requirements-dev\.txt\n# Windows: \.venv\\Scripts\\python -m pip install -r requirements-dev\.txt\n\.venv\/bin\/python -m app\n# Windows: \.venv\\Scripts\\python -m app$/m);
    assert.doesNotMatch(agents + readme, /\{\{/, "no placeholder is left");
  });

  it("node-ts and dotnet: one command per table cell or steps joined by then; the container row is two steps", () => {
    const node = text(render("node-ts"), "AGENTS.md");
    assert.match(node, /^\| Install dependencies \| `npm ci` \|$/m);
    assert.match(node, /^\| Container locally \(needs Docker\) \| `docker build -t hotel-inventory \.`, then `docker run --rm -p 8080:8080 .* hotel-inventory` \|$/m);
    assert.match(node, /^\| Look at pages \(app running locally\) \| `platform preview --url http:\/\/localhost:5173` → .* `--path settings` \|$/m);
    assert.match(node, /never join commands with `&&`/);
    const dotnet = text(render("dotnet"), "AGENTS.md");
    assert.match(dotnet, /^\| Lint and type checks \| `dotnet build App\.slnx`, then `dotnet format App\.slnx --verify-no-changes` \|$/m);
    assert.match(text(render("node-ts"), ".agents/skills/testing-smoke/SKILL.md"), /^node \.agents\/skills\/testing-smoke\/scripts\/smoke-local\.mjs 8080 api\/me$/m);
  });
});

describe("agent files with Windows line endings (PC057)", () => {
  it("compares text files by their lines; another word, a binary file and a missing line still differ", () => {
    const b = (s: string): Buffer => Buffer.from(s, "utf8");
    assert.equal(sameFileContent(b("a\nb\n"), b("a\nb\n")), true);
    assert.equal(sameFileContent(b("a\r\nb\r\n"), b("a\nb\n")), true);
    assert.equal(sameFileContent(b("a\nb\n"), b("a\r\nb\r\n")), true);
    assert.equal(sameFileContent(b("ž\r\nb\r\n"), b("ž\nb\n")), true);
    assert.equal(sameFileContent(b("a\r\nc\r\n"), b("a\nb\n")), false);
    assert.equal(sameFileContent(b("a\r\nb"), b("a\nb\n")), false, "a missing last line break is a change");
    assert.equal(sameFileContent(b("a\rb\n"), b("a\nb\n")), false, "a lone carriage return is not a line ending");
    assert.equal(sameFileContent(Buffer.from([0, 13, 10, 1]), Buffer.from([0, 10, 1])), false, "bytes of a binary file are compared as they are");
  });

  it("a repository whose files an editor saved with CRLF is current; a changed skill is still behind", () => {
    const r = render("node-ts");
    const dir = tmp("pc-crlf-");
    for (const f of r.files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      const textFile = /\.(md|json|ya?ml|mjs|sh|txt|css)$/.test(f.path) || /(^|\/)\.[a-z]+$/.test(f.path);
      writeFileSync(join(dir, f.path), textFile ? f.content.toString("utf8").replace(/\n/g, "\r\n") : f.content);
    }
    assert.match(readFileSync(join(dir, "AGENTS.md"), "utf8"), /\r\n/);
    assert.deepEqual(agentFilesBehind(dir), []);
    const skill = join(dir, ".agents/skills/testing-smoke/SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8").replace("smoke-local.mjs", "smoke-local.py"));
    assert.deepEqual(agentFilesBehind(dir), [".agents/skills/testing-smoke/SKILL.md"]);
  });
});

describe("the local smoke test (testing-smoke skill): one Node script for every shell", () => {
  /** Runs the script with a fake docker first on PATH; returns its exit code, output and the docker calls. */
  async function smoke(args: string[], docker: { user?: string } = {}): Promise<{ code: number | null; out: string; calls: string[] }> {
    const log = join(tmp("pc-smoke-"), "calls.log");
    const bin = fakeBin(
      "docker",
      `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in\n  exec) echo "${docker.user ?? "1000"}" ;;\n  inspect) echo 0 ;;\nesac\nexit 0\n`,
    );
    const child = spawn(process.execPath, [SMOKE, ...args], { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` } });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (out += d.toString("utf8")));
    const code = await new Promise<number | null>((done) => child.on("close", done));
    let calls: string[] = [];
    try {
      calls = readFileSync(log, "utf8").trim().split("\n");
    } catch {
      // docker was never called
    }
    return { code, out, calls };
  }

  /** An app answering /healthz and /api/me, and 503 for /readyz, on a free port. */
  async function app(): Promise<{ port: number; asked: string[]; close: () => Promise<void> }> {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      res.writeHead(req.url === "/healthz" || req.url === "/api/me" ? 200 : req.url === "/readyz" ? 503 : 404).end("x");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { port: (server.address() as AddressInfo).port, asked, close: () => new Promise((done) => server.close(() => done())) };
  }

  it("says how to call it for a port that is none and for a path Git Bash rewrote (exit 2), before any docker call", async () => {
    const port = await smoke(["eighty"]);
    assert.equal(port.code, 2);
    assert.match(port.out, /"eighty" is not a port\.\nUsage: node smoke-local\.mjs \[port\] \[extra-path \.\.\.\]/);
    const path = await smoke(["8080", "C:/Program Files/Git/api/me"]);
    assert.equal(path.code, 2);
    assert.match(path.out, /Git Bash rewrote the path\. Write it without the leading slash \(api\/me\)/);
    assert.deepEqual([...port.calls, ...path.calls], []);
  });

  it("builds, runs with a development user, probes, checks the user and stops; an extra path with or without a slash", { skip: process.platform === "win32" && "the fake docker is a shell script" }, async () => {
    const a = await app();
    try {
      const r = await smoke([String(a.port), "api/me", "/api/me"]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /OK {3}\/healthz\nWARN \/readyz is not 200 .*\nOK {3}\/api\/me\nOK {3}\/api\/me\nOK {3}non-root user \(1000\)\nStopping with SIGTERM…\nOK {3}stopped in 0s \(exit code 0\)\nSmoke test passed\.\n$/);
      assert.deepEqual(a.asked, ["/healthz", "/readyz", "/api/me", "/api/me"]);
      const calls = r.calls.map((c) => c.split(" ")[0]);
      assert.deepEqual(calls, ["build", "run", "exec", "stop", "inspect", "rm", "rmi"]);
      assert.match(r.calls[1] ?? "", new RegExp(`^run -d --name smoke-local-\\d+ -p ${a.port}:${a.port} -e PORT=${a.port} -e DEV_FAKE_USER=smoke@contoso\\.com -e DEV_FAKE_ROLES=Admin smoke-local:\\d+$`));
      assert.match(r.calls[3] ?? "", /^stop -t 30 smoke-local-\d+$/);
    } finally {
      await a.close();
    }
  });

  it("fails for a container that runs as root and for an extra path that doesn't answer, and removes the container", { skip: process.platform === "win32" && "the fake docker is a shell script" }, async () => {
    const a = await app();
    try {
      const root = await smoke([String(a.port)], { user: "0" });
      assert.equal(root.code, 1);
      assert.match(root.out, /FAIL: container runs as root \(user: '0'\)/);
      assert.deepEqual(root.calls.slice(-2).map((c) => c.replace(/\d+/g, "N")), ["rm -f smoke-local-N", "rmi smoke-local:N"], "nothing is left behind");
      const missing = await smoke([String(a.port), "api/none"]);
      assert.equal(missing.code, 1);
      assert.match(missing.out, /FAIL: \/api\/none did not answer 200/);
      assert.match(missing.calls.at(-2) ?? "", /^rm -f smoke-local-\d+$/);
    } finally {
      await a.close();
    }
  });
});
