#!/usr/bin/env node
// Local container smoke test: build, run, probe the health endpoints, check non-root, stop with SIGTERM.
// Usage: node smoke-local.mjs [port] [extra-path ...]     (run from the repository root; needs Docker)
// Written for Node, which every app repository has (the platform CLI needs it), so it runs the same in PowerShell,
// cmd, Git Bash and a POSIX shell. Write an extra path without the leading slash (api/me): Git Bash rewrites /api/me.
import { spawnSync } from 'node:child_process';

const [portArg, ...extra] = process.argv.slice(2);
const port = portArg ?? '8080';
if (!/^\d{2,5}$/.test(port)) usage(`"${port}" is not a port`);
const paths = extra.map((p) => {
  if (/^[A-Za-z]:[\\/]/.test(p)) usage(`"${p}" is a folder on this computer: Git Bash rewrote the path. Write it without the leading slash (api/me)`);
  return p.startsWith('/') ? p : `/${p}`;
});

const image = `smoke-local:${Date.now()}`;
const name = `smoke-local-${process.pid}`;
const base = `http://127.0.0.1:${port}`;

function usage(message) {
  console.error(`${message}.\nUsage: node smoke-local.mjs [port] [extra-path ...]`);
  process.exit(2);
}

/** Runs docker and returns its exit status and output. */
function docker(...args) {
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') {
    console.error('FAIL: docker was not found. Install Docker (Docker Desktop on Windows and macOS) and start it. Without it the pipeline still tests the container after a push.');
    process.exit(1);
  }
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: r.error ? r.error.message : (r.stderr ?? '').trim() };
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  const logs = docker('logs', '--tail', '40', name);
  if (logs.ok && (logs.out || logs.err)) console.error([logs.out, logs.err].filter(Boolean).join('\n'));
  docker('rm', '-f', name);
  docker('rmi', image);
  process.exit(1);
}

/** The HTTP status of a path, or 0 when nothing answers within two seconds. */
async function status(path) {
  try {
    const res = await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    await res.arrayBuffer().catch(() => undefined);
    return res.status;
  } catch {
    return 0;
  }
}

const answers = (code) => code >= 200 && code < 400;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

console.log('Building image…');
const build = docker('build', '-q', '-t', image, '.');
if (!build.ok) fail(`docker build failed${build.err ? `: ${build.err.split('\n').slice(-5).join('\n')}` : ''}`);

console.log(`Starting container on port ${port}…`);
const run = docker('run', '-d', '--name', name, '-p', `${port}:${port}`, '-e', `PORT=${port}`, '-e', 'DEV_FAKE_USER=smoke@contoso.com', '-e', 'DEV_FAKE_ROLES=Admin', image);
if (!run.ok) fail(`docker run failed${run.err ? `: ${run.err}` : ''}`);

const deadline = Date.now() + 60_000;
while (!answers(await status('/healthz'))) {
  if (Date.now() > deadline) fail('/healthz did not answer 200 within 60 s');
  await sleep(1000);
}
console.log('OK   /healthz');

console.log(answers(await status('/readyz')) ? 'OK   /readyz' : 'WARN /readyz is not 200 (expected if a database is required but not available locally)');

for (const path of paths) {
  if (!answers(await status(path))) fail(`${path} did not answer 200`);
  console.log(`OK   ${path}`);
}

// `id` may not exist in minimal images (distroless, chiseled): fall back to the image's USER setting.
const id = docker('exec', name, 'id', '-u');
const user = id.ok ? id.out : docker('inspect', '-f', '{{.Config.User}}', name).out;
if (/^(|0|root)(:.*)?$/.test(user)) fail(`container runs as root (user: '${user}')`);
console.log(`OK   non-root user (${user})`);

console.log('Stopping with SIGTERM…');
const start = Date.now();
docker('stop', '-t', '30', name);
const elapsed = Math.round((Date.now() - start) / 1000);
const exitCode = docker('inspect', '-f', '{{.State.ExitCode}}', name).out;
if (elapsed >= 30) fail('container did not stop within 30 s after SIGTERM');
docker('rm', name);
console.log(`OK   stopped in ${elapsed}s (exit code ${exitCode})`);

docker('rmi', image);
console.log('Smoke test passed.');
