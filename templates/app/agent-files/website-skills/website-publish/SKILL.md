---
name: website-publish
description: Use when the user wants to publish, release, go live, try a change first (a draft), share a preview, publish the draft, go back to an earlier version, switch on the Vite build (website.build npm), or understand why a pipeline run failed. Also use before pushing to the default branch or to the branch draft.
---

# Publish, try a draft, go back

The platform owns the pipeline. The repository has **no pipeline files**; pushing is the only
publish action. Never add `azure-pipelines.yml`, workflow files, cloud templates or scripts that
upload files.

## Two branches publish

| Push to | Is published | Who sees it |
|---|---|---|
| the default branch (`main`) | the **live website** on its company address, within about a minute | everybody |
| `draft` | the **draft** on its own address (the portal shows it once a draft was published) | anybody who has that address |

Any other branch publishes nothing: work on short-lived branches (`update/event-2026`) and merge
them into `draft` to show the change, or into the default branch to put it live.

- **No approval.** The website was approved when it was requested; a push to the default branch goes
  live by itself. So push to the default branch only what the owner wants the public to see.
- **The draft is public but unlisted.** It isn't on the company address, nothing links to it and
  search engines don't know it, but anybody who has its address can open it. Never put anything
  there that isn't meant for the public either.
- **Publish the draft:** merge `draft` into the default branch (a pull request, or `git merge draft`
  on the default branch) and push. The draft stays as it is until the next push to `draft`; bring it
  up to date by merging the default branch into `draft`.

## The flow

1. **Push** to `draft` (to try it) or to the default branch (to put it live). The run checks the
   files (`platform check` with the website rules), scans them for secrets (any secret stops the
   publish), with the Vite build also builds them and scans the libraries of `package-lock.json`,
   then uploads only the files that changed.
2. **Follow it**: `platform deploy status --wait` exits 0 when it is published, 1 with the failed
   checks and a prompt for you. Never follow a run in a browser.
3. **Visible at once**: pages and other files aren't cached, so the next reload shows the new
   version. Files of the Vite build with a build hash in their name are cached for a year: a new
   version gets new names.
4. One run at a time: pushes in quick succession are published one after the other; an older run
   never overwrites a newer one.

## Going back

- In the portal: *Go back to the previous version* publishes an earlier run's files on the live
  website again, without building anything.
- In the repository: `git revert` the commit and push to the default branch. Prefer this when the
  change should stay undone.

## The optional Vite build

`website.build: none` (the default) publishes `public/` as it is. Switch to the build when the
website grows (shared CSS and JavaScript, cache-friendly file names). The platform runs the build in
a job of its own without any access to the cloud, so it must know about the build before a run starts:
the owner switches it on in the portal (the website's settings, *Build with npm*; a reviewed change).

1. Ask the owner to switch the website's build to npm in the portal, and wait until it is done.
2. `npm ci` (or `npm install` the first time when there is no `package-lock.json`), then
   `npm run build`: Vite writes `dist/` from `public/` (`vite.config.js`).
3. Commit `package-lock.json` (the pipeline needs it: `npm ci --ignore-scripts`).
4. In `platform.yaml`: `website: { build: npm }` (output `dist` by default).
5. `platform check` (PC073 checks `package.json` has a `build` script and the lockfile is there).

If `platform.yaml` and the portal's setting differ, the run stops and says which to change.
The pipeline runs no install scripts (`--ignore-scripts`). Libraries come only through
`package.json` and its lockfile, so the scan can find their known vulnerabilities; a library file
copied into `public/` by hand isn't found by the scan, so don't.

## When a run fails

`platform deploy status` names each failed check with its rule ID and a prompt. Common ones:

| Check | Means |
|---|---|
| PC070 | the published folder (`website.output`) is missing |
| PC071 | `index.html` or `404.html` is missing at its top |
| PC072 | a file there may not be published (type, name, hidden, link, size) |
| PC073 | the Vite build needs `package.json` with a `build` script and `package-lock.json` |
| PC020 | a secret in a file: remove it, and tell the owner it must be replaced, as it was pushed |
| secret in the content | the built files contain a secret: remove it from the source and tell the owner |
| scan | a library with a known vulnerability: update it in `package.json`, `npm install`, commit the lockfile |
| branch | the run came from another branch than the default branch or `draft`: nothing was published |
| build | `platform.yaml` `website.build` differs from the website's setting in the portal |
