---
name: website-publish
description: Use when the user wants to publish, release, go live, test in nonprod, take the website to production, go back to an earlier version, choose which branches publish, switch on the Vite build (website.build npm), or understand why a pipeline run failed or a release is waiting. Also use before merging to the default branch.
---

# Publish and go back

The platform owns the pipeline. The repository has **no pipeline files**; pushing is the only
publish action. Never add `azure-pipelines.yml`, workflow files, cloud templates or scripts that
upload files.

## The flow

1. **Push → nonprod.** A push to a branch in `deploy.branches` (platform.yaml, default all) starts
   the website's run: `platform check` with the website rules, the build (`website.build`), a scan
   of the files for secrets and for vulnerable libraries (from `package-lock.json`), then publishing
   to nonprod. Nonprod is shared by all branches: the last push wins.
2. **Follow it**: `platform deploy status --wait` exits 0 when it is published, 1 with the failed
   checks and a prompt for you. Never follow a run in a browser.
3. **Production on request.** A new website runs in non-production only. Its owner asks for
   production once, on the website's page in the portal (it needs a company address for production
   too). Then every merge to the default branch asks for a production release; the platform team
   approves it; the **same files, by their hash,** go live: nothing is built again.
4. **Visible within five minutes**: pages are cached up to five minutes after a release.

## Going back

- In the portal: *Go back to the previous version* publishes an earlier run's files again (production
  still needs the approval).
- In the repository: `git revert` the commit and push. Prefer this when the change should stay
  undone.

## The optional Vite build

`website.build: none` (the default) publishes `public/` as it is. Switch to the build when the
website grows (shared CSS and JavaScript, cache-friendly file names):

1. `npm ci` (or `npm install` the first time when there is no `package-lock.json`), then
   `npm run build`: Vite writes `dist/` from `public/` (`vite.config.js`).
2. Commit `package-lock.json` (the pipeline needs it: `npm ci --ignore-scripts`).
3. In `platform.yaml`: `website: { build: npm }` (output `dist` by default).
4. `platform check` (PC073 checks `package.json` has a `build` script and the lockfile is there).

The pipeline runs no install scripts (`--ignore-scripts`). Libraries come only through
`package.json` and its lockfile, so the scan can find their known vulnerabilities; a library file
copied into `public/` by hand isn't found by the scan, so don't.

## Branches

Keep branches short-lived (`update/event-2026`). `deploy.branches: ["main"]` lets only `main`
publish to nonprod.

## When a run fails

`platform deploy status` names each failed check with its rule ID and a prompt. Common ones:

| Check | Means |
|---|---|
| PC070 | the published folder (`website.output`) is missing |
| PC071 | `index.html` or `404.html` is missing at its top |
| PC072 | a file there may not be published (type, name, hidden, link, size) |
| PC073 | the Vite build needs `package.json` with a `build` script and `package-lock.json` |
| PC020 | a secret in a file: remove it, and tell the owner it must be replaced, as it was pushed |
| scan | a library with a known vulnerability: update it in `package.json`, `npm install`, commit the lockfile |
