# Templates: the starter for app repos

Sources for every app repo the platform creates: the app developers' agent instructions and
skills, the starter docs, `platform.yaml`, the app's theme, the dev container, and the starter stacks. Decisions:
[ADR-0013](../docs/adr/0013-agent-agnostic-instructions-skills-and-platform-check.md) (agent
files, skills, `platform check`), [ADR-0015](../docs/adr/0015-application-stacks-and-bring-your-own-container.md)
(stacks, bring your own container), [ADR-0044](../docs/adr/0044-app-themes.md) (app themes),
[ADR-0080](../docs/adr/0080-public-websites-on-storage-static-website-behind-front-door.md) (public websites: the
`static` starter and a website's own agent files), [ADR-0083](../docs/adr/0083-github-instances-on-githubs-own-mechanisms.md)
section 7 (the starters' dev container).

Everything here is **product content for app developers' agents**, not instructions for agents
working on this core repo. That is why the agent files use neutral names (`AGENTS.md.tmpl`,
`agent-files/skills/`): tools that discover `AGENTS.md`, `.agents/skills/` or `.claude/skills/`
anywhere in a repo must not load them while someone works on core.

## Layout

```
templates/
├── README.md                     # this file
├── app/
│   ├── manifest.json             # how the generator maps sources to the app repo (format below)
│   ├── platform.yaml.tmpl        # → platform.yaml (valid against config/schema/app-manifest.schema.json)
│   ├── platform.website.yaml.tmpl # → platform.yaml of a website (three lines: schemaVersion, app, kind: website)
│   ├── agent-files/
│   │   ├── AGENTS.md.tmpl        # → AGENTS.md: the app repo's single source of agent instructions
│   │   ├── AGENTS.website.md.tmpl  # → AGENTS.md of a public website (about 90 lines: addresses, public content, the draft workflow)
│   │   ├── CLAUDE.md.tmpl        # → CLAUDE.md (`@AGENTS.md`)
│   │   ├── claude-settings.json.tmpl     # → .claude/settings.json (allow `platform check`, deny reading .env)
│   │   ├── claude-settings.app.json.tmpl # → merged into it for an app (allow `platform app roles`)
│   │   ├── gemini-settings.json.tmpl     # → .gemini/settings.json (context.fileName = AGENTS.md)
│   │   ├── copilot-instructions.md.tmpl  # → .github/copilot-instructions.md (pointer only)
│   │   ├── gitattributes.tmpl    # → .gitattributes (`* text=auto eol=lf`)
│   │   ├── gitignore.tmpl        # → .gitignore   (an app's stacks)
│   │   ├── gitignore.website.tmpl # → .gitignore of a website (.env*, *.pem, *.key, node_modules/, dist/, .DS_Store)
│   │   ├── dockerignore.tmpl     # → .dockerignore (an app's stacks)
│   │   ├── editorconfig.tmpl     # → .editorconfig (apps)
│   │   ├── platform-cli-version.tmpl     # → .platform/cli-version (pinned `platform` CLI version, see below)
│   │   ├── install-platform-cli.sh.tmpl  # → .devcontainer/install-platform-cli.sh of every stack (not byo; see "The dev container")
│   │   ├── skills/<name>/SKILL.md (+ reference/, helpers/, scripts/)  # → .agents/skills/ and .claude/skills/ (apps)
│   │   └── website-skills/<name>/SKILL.md  # → .agents/skills/ and .claude/skills/ (websites)
│   ├── docs/
│   │   ├── README.md.tmpl, CHANGELOG.md.tmpl (apps); README.website.md.tmpl (a website: short, no CHANGELOG)
│   │   └── docs/architecture.md.tmpl, docs/decisions/0001-record-decisions.md.tmpl (apps)
│   └── theme/README.md.tmpl      # → theme/README.md of an app, next to the generated theme.json (with a theme)
└── stacks/                       # each with .devcontainer/devcontainer.json, an app's also devcontainer-lock.json
    ├── node-ts/                  # DEFAULT: Node 22 + TypeScript, Fastify API + React (Vite) SPA, one container
    ├── python-fastapi/           # Python 3.13 + FastAPI (minimal: an API and one start page)
    ├── dotnet/                   # .NET 10 minimal API (minimal: an API and one start page; offered, not promoted)
    └── static/                   # a public website (ADR-0080): the plain files of public/, nothing to build
```

13 skills for apps (Agent Skills format, frontmatter `name` + `description` only): `app-contract-and-docker`,
`auth-entra`, `secrets-and-config`, `database-postgres`, `database-sql`, `blob-storage`,
`observability`, `deploy-and-rollback`, `security-baseline`, `testing-smoke`, `ui-and-brand`,
`docs-keeping`, `troubleshooting`. 2 for websites (ADR-0080 amended 2026-11-30): `website-content` (what may be
published, files and names, the two special pages, images, caching) and `website-look` (its own brand first: ask the
owner for the logo, colours and an existing website; the theme, accessibility, the phone view, the
Content-Security-Policy). How a website publishes is in its AGENTS.md.

## Public websites (ADR-0080)

A public website (`app.yaml` `kind: website`) is the plain files of its `public/` on a Storage static website behind
the environment's Front Door: no container, no sign-in, no data, no secrets, and nothing is built (ADR-0080, amended
2026-11-30). It runs in one environment: a push to `draft` publishes a draft on the draft storage account's own
address, `git push origin draft:main` the live website, each within about a minute; the starter's `platform.yaml` has
three lines (its branches and folder are fixed). Its repository is the `static` stack (or `byo`), and the manifest
gives it its own set: entries with `"kind": "website"` (AGENTS.md, the two `website-*` skills, `platform.yaml`, a
short README, a website `.gitignore`, the theme in `public/`) instead of those with `"kind": "app"` (the app's
AGENTS.md and skills, `.dockerignore`, `.editorconfig`, `.platform/roles.json`, `docs/`, CHANGELOG, `theme/`, the
`platform app roles` permission). Entries without `kind` (CLAUDE.md, the tool settings, `.gitattributes`,
`.platform/cli-version`) serve both. About a dozen files and the skill mirror in all.

A website's AGENTS.md names its live address (`WEBSITE_URL`, from app.yaml's host), its draft address
(`WEBSITE_DRAFT_URL`: provisioning passes it from the landing zone's `draftWebEndpointHost` when it seeds the
repository, else it points to the portal) and its live branch (`DEFAULT_BRANCH`); `platform agent-files update` keeps
them from its own table. Provisioning pushes a website's starter after its delivery pipeline exists, so the starter page
is live at once.

The `static` stack:

| Path | What |
|---|---|
| `public/` | the website, published as it is: `index.html` and `404.html` (both from `.tmpl`, with the app's name; the 404 page's links root-relative, as it answers any depth), `css/site.css` (the `--brand-*` variables with neutral defaults under `:where(:root)`), `js/site.js`, `images/` (logo, favicon, SVG), `robots.txt`, `theme/theme.css` |
| `public/theme/theme.css` | the stack's file says "no theme"; with a theme, the manifest's `managed` entry `generate: themeCss` replaces it at the seed (ADR-0044): a website preset, or its own brand's placeholders with the note to ask the owner first. Every page links it before `site.css` |

Every page carries a `Content-Security-Policy` meta tag (everything from the website itself; images also as `data:`):
a static website can't set response headers. No fonts, scripts or styles from other websites, no tracking.
`platform check` runs only the groups that apply to such a repository (the website rules PC070-PC072 and PC074,
secrets, forbidden files, agent files as warnings) and prints nothing of the Dockerfile, docs, access policy or runtime
groups. `platform preview` serves `public/` itself.

## The app's theme (ADR-0044)

The portal's wizard puts the app's look into the app definition (`ui.theme`): a theme the instance
offers (instance.yaml `branding.appThemes`, else the CLI's built-in `fjord`, `meadow`,
`terracotta`), `none` or `custom`. The starter of a stack gets it once, when the repository is
created; after that `theme/` is the app's code (it is not in `syncAgentFiles`).

| `ui.theme` | Seeded files |
|---|---|
| a theme id | `theme/theme.css` (the tokens as `--brand-*` CSS variables on `:root`, `themeCss()` of the CLI library, the same CSS as the wizard's preview), `theme/theme.json` (id, names, description, logo URL, tokens) and `theme/README.md` |
| `custom` | the same files with the first built-in theme's tokens as placeholders: `"placeholder": true` in `theme.json`, a `PLACEHOLDERS` comment in `theme.css`; the README and the `ui-and-brand` skill tell the team to replace them with its brand |
| `none`, or no `ui` | nothing: the starter as before themes |

How the stacks use it:

- **node-ts:** `src/client/main.tsx` imports `../../theme/theme.css` with an eager
  `import.meta.glob`, so the app also builds without the file; `src/client/styles.css` gives every
  `--brand-*` variable a neutral default under `:where(:root)` (no specificity, so a theme's
  `:root` always wins; the defaults are system colours, light and dark, as before themes) and
  styles the page and a few building blocks (`.button`, `.card`, `.muted`, focus outlines) with
  the variables. Adding `theme/theme.css` to a repository without one is all it takes to adopt a
  theme.
- **python-fastapi, dotnet:** the starters get only the files. Their one start page (static HTML
  and JavaScript in `app/static/` and `src/App/wwwroot/`, for the user menu) styles itself with the
  `--brand-*` variables and the same neutral defaults as node-ts, but doesn't load `theme.css`
  yet; the `ui-and-brand` skill says how to serve it.
- **byo:** no theme files (they are not in `onboarding`): a bring-your-own app keeps its look.

## Access policy and the signed-in user (ADR-0078)

Every starter guards its API by role level and shows who is signed in
([ADR-0078](../docs/adr/0078-app-role-levels-and-a-default-access-policy.md)). The stack files
carry it; nothing here is rendered from the app definition.

- **The roles file.** `.platform/roles.json` (written by the platform, `{signIn, roles: [{value,
  displayName, description, level}]}`) is read once at start; without it the core's default roles
  apply (Reader `read`, Editor `write`, Admin `admin`). A role without a level, or a role value the
  file doesn't name, gives no access. A file that isn't a roles file stops the app at start. The
  Dockerfiles copy the folder with `COPY .platfor[m] …`: the `[m]` makes it optional (BuildKit
  allows a wildcard that matches nothing). Not `COPY .platform/roles.jso[n]`: without the file
  BuildKit sends no `.platform/` in the build context, and the build fails.
- **The default policy**, on every `/api` route, deny by default: `GET`/`HEAD` need `read`, other
  methods `write`, `/api/admin/**` and `/api/settings/**` `admin`; signed in without a level is
  403, not signed in 401. Non-`/api` paths (health probes, the page) are not under it. A route
  declares an exception only on its own declaration: `read`, `write`, `admin`, `user` (any
  signed-in user) or `public` (no sign-in). The policy refuses with its own message (`ACCESS_REFUSED`,
  `AccessPolicy.RefusedMessage`), so the contract test tells it from a route's stricter guard.
- **The contract test** walks every registered `/api` route and checks anonymous, a user without a
  level, Reader, Editor and Admin against the route's level, with its own test roles (whatever the
  repository's roles file says). It writes the policy's table again, so a weakened policy fails it.
- **Markers** for `platform check` PC066: the file that installs the policy contains
  `saf:access-policy`, the contract test `saf:access-contract-test`.
- **`GET /api/me`** (access `user`): `{id, name, email, roles: [{value, displayName, description,
  level}], level, isDevUser}`: only the roles the file names that the user has, the user's highest
  level (`null`: no role yet), and `isDevUser` for the fake user from `DEV_FAKE_USER`.
- **The user menu** in the page's header: name, email, the roles with what each may do, **Sign
  out** (`/.auth/logout?post_logout_redirect_uri=/`) and **Sign in as another user**
  (`/.auth/login/aad?prompt=select_account&post_login_redirect_uri=/`); locally a note instead of
  the links. A user without a level sees a "no role in this app yet" page instead of failing
  requests. PC068 looks for `/.auth/logout` in the client code.

| | node-ts | python-fastapi | dotnet |
|---|---|---|---|
| Roles file | `src/server/auth/roles.ts`, loaded in `index.ts` (from the working directory) | `app/roles.py`, loaded in `__main__.py` (next to `app/`) | `src/App/Auth/AppRoles.cs`, a singleton in `Program.cs`; `App.csproj` copies the file next to `App.dll` |
| Policy | `src/server/auth/access.ts`: an `onRequest` hook after `registerAuth` | `app/access.py`: `access_policy`, a dependency of the whole app | `src/App/Auth/AccessPolicy.cs`: `app.UseAccessPolicy()` after `UseAuthentication()`, whatever an endpoint's own authorization says |
| Exception | `config: { access: 'user' }` on the route | `@access("user")` under `@app.get(...)` | `.WithAccess(Access.User)` or `[Access(Access.User)]` |
| Contract test | `test/accessContract.test.ts` (routes from an `onRoute` hook, `listApiRoutes`) | `tests/test_access_contract.py` (`fastapi.routing.iter_route_contexts`; also checks every `/api` route is a FastAPI route that runs the policy) | `tests/App.Tests/AccessContractTests.cs` (`EndpointDataSource`) |
| User menu | `src/client/UserMenu.tsx` in `App.tsx`; `NoRole` | `app/static/` (`index.html`, `app.js`, `styles.css`), served at `/` | `src/App/wwwroot/` (the same three files), served at `/` |

Finer rules still work on top of the policy: `requireRole(...)`, `require_role(...)`,
`RequireAuthorization(p => p.RequireRole(...))`.

## The dev container (ADR-0083 section 7)

Every starter carries a dev container: the stack's toolchain, the platform CLI and, for an app, Docker for `platform
check`. VS Code with its Dev Containers extension, a codespace or any other editor that reads dev containers builds it
from three files in an app's repository, two in a website's:

- **`.devcontainer/devcontainer.json`**, a file of the stack (`stacks/<stack>/.devcontainer/`), so the app owns it
  after creation, like its Dockerfile: a team adds a database service, an extension or a port there, and the platform
  never rewrites it. A `managed` file would overwrite those additions, and `mergeJson` can't change a value the file
  already has. What must follow the platform, where the CLI comes from, isn't in it.
- **`.devcontainer/devcontainer-lock.json`** (an app's stacks, which have features), also a file of the stack: the
  features' digests, as the dev container CLI writes it (below).
- **`.devcontainer/install-platform-cli.sh`**, an agent file (`agent-files/install-platform-cli.sh.tmpl`, mode
  `managed`, `"ifPresent": ".devcontainer/devcontainer.json"`; not in `onboarding`, so bring your own gets no dev
  container). `postStartCommand` runs it at every start, and `"waitFor": "postStartCommand"` makes the editor connect
  only after it, so the CLI is there when its terminal opens. It reads `.platform/cli-version` and runs `npm install
  --global --ignore-scripts <releases>/releases/download/v<version>/simple-apps-foundry-platform-cli-<version>.tgz`,
  the command of AGENTS.md's install row, unless `platform --version` already prints that version. `<releases>` is the
  placeholder `PLATFORM_CLI_RELEASES`, the instance's `coreReleases.repository`; without one the script says the
  platform team has the file and exits 0. The releases repository and the tarball's name are platform values, so the
  script is managed: `platform agent-files update` writes it again with the releases repository AGENTS.md gets (the
  portal's `cli.releases`), wherever the repository has `.devcontainer/devcontainer.json` (also when the script was
  deleted), and never where it hasn't; PC057 names the script when it is behind or missing there. The version isn't in
  the script: it reads `.platform/cli-version` at each start. A CLI test runs the script against stand-ins for `npm`
  and `platform` and compares the command with AGENTS.md's (`test/devcontainer.test.ts`).

| Stack | Image (the toolchain of its Dockerfile) | Docker | Port |
|---|---|---|---|
| node-ts | `mcr.microsoft.com/devcontainers/javascript-node`, Node.js 22 | yes | 5173 (`npm run dev`) |
| python-fastapi | `mcr.microsoft.com/devcontainers/python`, Python 3.13; Node.js 22 for the CLI from the feature `node` | yes | 8080 |
| dotnet | `mcr.microsoft.com/devcontainers/dotnet`, .NET SDK 10.0.4xx as `global.json` asks; Node.js 22 from the feature `node` | yes | 8080 |
| static | `mcr.microsoft.com/devcontainers/javascript-node`, Node.js 22 for the CLI | no: a website's `platform check` builds and starts nothing | the one `platform preview --serve` prints |

- **Node.js** for the CLI: the python and dotnet images carry nvm without a Node.js, so their dev containers add the
  feature `node` with an exact Node.js 22 release, and `"pnpmVersion": "none"` (its default installs the newest pnpm).
  The feature's `nvmVersion` is unused: the images already have nvm.
- **Docker** is the feature `docker-in-docker`: an engine of its own inside the dev container. `platform check` starts
  the app's container with its port on `127.0.0.1` and calls it there, which reaches the container only when the
  engine runs inside the dev container; with the host's engine (`docker-outside-of-docker`) the port would be the
  host's. The feature makes the container privileged. `"moby": false` installs Docker's own packages: the feature's
  Moby packages aren't built for Debian trixie, and its build fails there. `"dockerDashComposeVersion": "none"`: no
  Compose, which `platform check` doesn't use. The engine and buildx are what the pinned feature installs when the
  container is built (the newest): they aren't pinned, because only `platform check`'s local build uses them; the
  delivery builds the image the app runs.
- **Pins.** The image is pinned by an exact version and a digest (`<name>:<version>@sha256:<digest>`, never `latest`
  or a major alone); Docker reads that form itself, and the dev container CLI 0.89.0, which can't parse it for its
  registry lookup, logs that and reads the image's metadata from the pulled image instead (tested: its `remoteUser`
  kept). A feature is named by an exact version only (`<name>:<version>`), and its digest is in
  `devcontainer-lock.json`. A feature's name with both a version and a digest needs the dev container CLI 0.90.0 or
  later (0.89.0 refuses it), and a digest alone (`<name>@sha256:<digest>`) would lose the version that the weekly
  check compares and a reader sees; the lock file keeps both, and 0.89.0 and 0.93.0 alike refuse a feature whose
  digest doesn't match it (tested with those two; `TODO(verify)`: VS Code's Dev Containers extension, a codespace in
  GH-29). The lock file is as the dev container CLI writes it: without it, building the container leaves a new file
  that `platform check` reports as a change without a CHANGELOG line (PC040).
  The weekly upstream check (`tools/scripts/check-tool-updates.mjs`) reports a moved tag and a newer version of the
  same variant of the image and the features (a feature's digest from the lock file), and a newer Node.js release of
  the feature `node`'s line; updating one: [tool-updates](../docs/runbooks/tool-updates.md#update-a-starters-dev-container).
- **Windows.** `.gitattributes` (`* text=auto eol=lf`) keeps the script's line endings LF in a Windows checkout,
  which `sh` needs, and `sh` runs it without an executable bit, which Windows doesn't keep.
- Verify in sandbox: GH-29 (a codespace from the starter's dev container, `platform check` with its Docker build in it).

## How a repo is instantiated

The kind of the app definition (`kind`, ADR-0080) picks the manifest entries: an app's, or a website's.

| Case | What is written |
|---|---|
| **New app, starter stack** (portal wizard, `repository.template` `node-ts`, `python-fastapi` or `dotnet`) | 1. all files of `stacks/<stack>/` (mode `create`); 2. every entry of `files` in the manifest (the `"when": "theme"` entries only when the app has a theme). Placeholders come from the app definition, the instance config, the core release and the stack's `values`. Provisioning pushes the result as the one commit that creates `main` of the new, empty repository ([ADR-0039](../docs/adr/0039-app-repos-created-and-seeded-by-provisioning.md)). |
| **New website** (portal wizard, `kind: website`, `repository.template: static`) | 1. all files of `stacks/static/`; 2. every entry of `files` without `kind` or with `"kind": "website"` (the theme entry only with a theme: a website preset or its own brand, the default). Pushed by provisioning as for a stack, but only once the website's delivery pipeline exists (ADR-0080 amended 2026-11-30), so the push publishes the starter page |
| **On a GitHub instance** (an app's stack, or `static` for a website; no bring your own, ADR-0086) | the same files as above, from the same renderer, and the platform's caller `.github/workflows/saf-delivery.yml`, which calls core's `saf-delivery.yml` (an app) or `saf-website.yml` (a website) at the instance's release: the unit `github` commits them on GitHub's first commit (`src/github/seed.ts`, [ADR-0090](../docs/adr/0090-provisioning-and-delivery-on-github-instances.md) section 7), only on a core release that ships the workflow the caller calls. Its `AGENTS.md` says in the Delivery row that the caller is the platform's, and the `deploy-and-rollback` skill how to restore it; `platform check` reports it changed or missing (PC058) |
| **Bring your own container** ("I already have an app", `repository.template: byo`) | only the `files` entries whose target is listed in `onboarding` (the agent files and `platform.yaml`), applied to the existing repo, with stack `byo`. `create` never overwrites existing files; `mergeLines` appends missing lines to existing `.gitignore`, `.dockerignore`, `.gitattributes`; an existing `AGENTS.md` without the `app-notes` block moves into that block. Provisioning proposes the result in a pull request from a `platform/` branch and never pushes to the default branch (ADR-0039). The app's agent then adapts the app using the BYO checklist in the `app-contract-and-docker` skill. |
| **Template update** (`platform agent-files update` in the app's repository, [ADR-0076](../docs/adr/0076-app-repositories-pull-their-agent-files.md)) | only the paths listed in `syncAgentFiles`, rendered again from the templates the CLI carries: `managed` files are rewritten (an `ifPresent` one only where the repository has the path it names), `AGENTS.md` keeps its `app-notes` block, `.agents/skills/` gets the new platform skills (app-own skill folders stay), `.claude/skills/` is regenerated as a mirror, `create` files are written only if missing. Stack files and docs are never touched after creation. `platform sync-agent-files` only keeps the skill mirrors and the stub files, and the platform never pushes agent files into an app's repository. |

The generator is `platform repo render --instance <instance.yaml> --app <apps/<slug>/app.yaml>
--out <dir>` (and `renderAppRepo` inside the CLI, which provisioning's Azure DevOps stage calls);
template updates are `platform agent-files update`. The template set used is the one of the
instance's pinned core release: in the pipelines the CLI runs from the core checkout at that tag
and reads this folder next to it. The output is deterministic (same inputs, `--date` and templates
give the same bytes); `--out` may hold the repo's current files, and the modes apply to them.

## manifest.json (formatVersion 1)

Source paths are relative to `templates/`; target paths are relative to the app repo root.

This file is the **single source of truth** for the app repo layout. The platform CLI reads it
too (`platform sync-agent-files --manifest templates/app/manifest.json`, `platform check
--agent-manifest ...`, or the env var `PLATFORM_AGENT_FILES_MANIFEST`) and derives from it which
mirrors and stub files exist: the `mirror` entries (skills source and mirrors), and the targets in
`syncAgentFiles` (the stub files `CLAUDE.md`, `.gemini/settings.json`, `.claude/settings.json`,
`.gitattributes`, `.github/copilot-instructions.md`, plus any other single file listed there, which
the CLI creates when missing). How a stub is judged (for example "`CLAUDE.md` must start with
`@AGENTS.md`") is the CLI's rule; what is written when it is missing is the template source file.
Without `--manifest` the CLI uses a built-in layout equal to this one (a CLI test compares them),
so an app repo needs no copy of the manifest. Details: [tools/platform-cli](../tools/platform-cli/README.md#agent-files-and-sync-agent-files).

- `placeholders`: every placeholder that may appear in a `.tmpl` file, with where the value comes
  from: `app` (portal request), `stack` (the stack's `values`), `instance` (instance config),
  `core` (release metadata, or text core writes the same for every app). The generator fails when a `.tmpl` file uses a
  name not listed here or a listed value is missing. Sources in `platform repo render`: `APP_NAME` = `title`,
  `APP_DESCRIPTION` = `description` ("No description yet." when absent), `APP_DATA` = the
  database and file storage of `data` in plain words ("none yet" without either), `APP_ROLES` = the
  app's roles and what each may do, "Reader: …; Editor: …" (`authentication.roles`, else the
  instance's default roles with `defaultAppRoleDescriptions` or the core's descriptions, `src/roles.ts`),
  `APP_ROLES_JSON` = the same roles with their levels as `.platform/roles.json` (ADR-0078: one line,
  `{signIn, roles: [{value, displayName, description, level}]}`, read by the starters' access policy),
  `CREATED_DATE` =
  `--date` (default today, UTC); `PORTAL_URL` = instance `portal.apiBaseUrl` and `APP_PORTAL_URL`
  = `<apiBaseUrl>/apps/<slug>` ("not configured yet" without it); `PLATFORM_DOCS_URL` = "ask the
  platform team" (the instance has no documentation link yet); `ENVIRONMENT_NAMES` = the
  instance's environments in pipeline order; `DELIVERY_TRIGGER` = AGENTS.md's Delivery row (a website's Publishing
  row) by `scm.provider`: on GitHub that a push runs `.github/workflows/saf-delivery.yml`, the platform's file, never
  to be edited, renamed, moved or deleted; on Azure DevOps the platform's pipeline outside the repository, no file
  (`src/repo/render.ts`). `platform check` reports a missing caller (PC058) only where the row names it, and
  `platform agent-files update` keeps the row's form (the GitHub one also for an older AGENTS.md without the row in a
  repository that has the caller); `DELIVERY_BRANCHES`, `DELIVERY_BRANCHES_SETTING` and `DELIVERY_BRANCHES_COMMENT` =
  which pushes deliver (`deliveryBranches` in `src/repo/render.ts`, the one place), the same on both providers
  (ADR-0091 section 2): every push of a branch `deploy.branches` matches delivers to the build environments, and only
  the default branch promotes; `TEMPLATE_VERSION` = `coreVersion`;
  `PLATFORM_CLI_VERSION` = the CLI's own version; `PLATFORM_CLI_INSTALL` = the command that installs it,
  `npm install --global --ignore-scripts <its tarball>` from the instance's `coreReleases.repository`
  (`src/repo/cli-install.ts`; the file name alone when the instance names none); `PLATFORM_CLI_RELEASES` = that
  `coreReleases.repository` for the dev container's install script, `none` without one; `MANIFEST_SCHEMA_VERSION`
  from the bundled schema.
- `files`: ordered entries:
  - `{ "source", "target", "mode" }`: one file. `"type": "dir"` copies a directory recursively.
  - `{ "type": "mirror", "from", "target" }`: after all other entries, make `target` a
    byte-identical copy of `from` **in the app repo** (so app-own skills are mirrored too), deleting
    extra files. Real files, never symlinks.
  - `"when": "theme"` on a file entry: written only when the app has a theme (`ui.theme` is a
    theme id or `custom`), never for `none`. Such a target can't be in `syncAgentFiles`.
  - `"ifPresent": "<path>"` on a `managed` single-file entry in `syncAgentFiles`: a new repository gets it like any
    entry, and `platform agent-files update` writes it only where the repository has that other path, also when the
    file itself was deleted; PC057 then names it. The dev container's install script names
    `.devcontainer/devcontainer.json`: a repository without a dev container gets no lone script. `platform
    sync-agent-files` never treats such an entry as a stub.
  - `"kind": "app" | "website"` on a file entry (ADR-0080): written only for that kind of app definition; without it,
    for both. Two entries may write the same target only for different kinds, or both with mode `mergeJson` (an app's
    `.claude/settings.json` adds `platform app roles` to the common one); a mirror has no kind. An entry with a kind is
    never one of the CLI's stubs, but may be synced (`AGENTS.md`, `.agents/skills`).
  - `{ "generate", "target", "mode", "when": "theme" }`: a file without a source, made by the
    CLI from the app's theme: `themeCss` (`theme/theme.css`) or `themeJson` (`theme/theme.json`);
    mode `create` or `managed`.
- `mode`:
  - `create`: write only if the target doesn't exist. The app owns the file afterwards.
  - `managed`: always write (platform-owned). For `type: dir`, files present in the source are
    overwritten and other files in the target are left alone.
  - `mergeLines`: create if missing; otherwise append each non-empty, non-comment line of the
    source that the target lacks (exact line match), under `# Added by the platform template`.
  - `mergeJson` (`.claude/settings.json`): create if missing; otherwise add each string of the
    source's arrays the target's same array lacks, and each key it lacks. Nothing the team added is
    removed or changed; a target that isn't a JSON object stays as it is (ADR-0076).
  - `preserveBlock: "<id>"` (with `managed`): keep the existing text between
    `<!-- <id>:start` (the rest of that line belongs to the marker) and `<!-- <id>:end -->` in
    the target. An existing target without the block is kept whole inside the block.
- `syncAgentFiles`: the agent files: what `platform sync-agent-files` keeps in an existing repo, and
  what `platform agent-files update` renders again from the templates the CLI carries (ADR-0076).
- `retiredSkills` (optional): `{ name, kind?, since, reason }` per skill the platform no longer ships. `platform
  agent-files update` removes such a folder from `.agents/skills` (and so its mirror) when its `SKILL.md` frontmatter
  names that skill, and PC057 counts it as behind; a team's own skill is never touched. Today `website-publish` and
  `website-docs` (websites, 2026-11-30).
- `onboarding`: targets of `files` that make up the bring-your-own set (`byo`): the agent files
  and `platform.yaml`, not the starter docs. Every `syncAgentFiles` target is in it, except an `ifPresent` one (a
  repository brought in gets no dev container).

An app definition without `repository.template` (from before ADR-0039) is **unmanaged**: the
platform doesn't create, seed or onboard its repository, and `platform repo render` has nothing to
render for it (exit 1 unless `--template` is given). Only an explicit `byo` means onboarding.
- `stacks.<id>`: `source` (folder under `templates/`, `null` for `byo`), `values` for the
  stack placeholders, `default: true` for the wizard's default, `kind` when the stack is for one kind only
  (`static`: `website`; the others are apps' stacks; `byo` has none and serves both, with `websiteValues` for a
  website).
- **A stack's commands work in every shell** (`values.*_COMMAND`; US16.28): PowerShell 7, Windows PowerShell 5.1, cmd,
  Git Bash and POSIX shells. A command is one command line (a string) or a list of steps run one after another; a
  step that differs between systems names both: `{ "posix": ".venv/bin/python -m pytest", "windows":
  ".venv\\Scripts\\python -m pytest" }`. Nothing is chained: the loader refuses `&&`, `||`, `|` and a backtick
  in a command, and also `;` or a line break in a step (Windows PowerShell 5.1 has no `&&`, cmd no `;`). A command
  must not rely on a state an earlier one left in the shell either, such as an activated Python environment: an agent's
  shell keeps none between two calls, and PowerShell may refuse the activation script. So python-fastapi calls the
  environment's own interpreter. Each command has two placeholders: `{{TEST_COMMAND}}` for a sentence or a table cell
  (a code span per step, "`a`, then `b`", a Windows variant in brackets; write it without backticks around it) and
  `{{TEST_COMMAND_LINES}}` for a code block (one command per line, a Windows variant as a `# Windows:` comment line).
  The same holds for commands written into a skill or `AGENTS.md.tmpl` by hand: one per line, paths of
  `platform preview --path` without a leading slash (Git Bash rewrites `/settings`), scripts in Node
  (`testing-smoke/scripts/smoke-local.mjs`), not in sh. A CLI test reads every rendered stack for chains
  (`test/shell-commands.test.ts`).

### Rendering rules

- Only files ending in `.tmpl` are rendered; the suffix is removed. Every other file (all skills,
  stack code) is copied byte for byte, so `{{` in code (JSX, Go templates, f-strings) is safe.
- Placeholders are `{{UPPER_SNAKE}}`, replaced in a single pass, no expressions, no conditionals.
  Stack-specific text comes from stack `values`, not from conditionals.
- Values are inserted verbatim. No value may contain `{{` or line breaks (a command's `_LINES` form has one per
  step). Values from the app
  request (`APP_NAME`, `APP_DESCRIPTION`) must also not contain backticks, `|`, `<` or `>`
  (they land in Markdown tables, inline code, HTML and YAML comments). `platform validate app`
  rejects such a `title` or `description` (so the portal, which uses the same code, does too);
  the generator rejects violations again. Stack `values` are authored in core and may use Markdown.
- Output uses LF line endings and UTF-8 without BOM.

## Platform-injected environment variables (contract with the release module)

The stacks, `AGENTS.md` and the skills rely on these names. Their table (when each is set, what it
holds) is in [data-services](../docs/architecture/data-services.md#environment-variables-injected-by-the-platform);
the names are **reserved** in `config/schema/app-manifest.schema.json` (a developer cannot set them
in `platform.yaml`). Change them only together with `infra/app/` (release module), the schema and
that table. `infra/tests/check-infra.py` fails until they agree: `AGENTS.md.tmpl`'s "Set by the
platform" and the skill `secrets-and-config`'s "Platform-injected" row must list exactly the
contract, and no file here may name a variable of the contract's families (`DATABASE_…`,
`STORAGE_…`, `AZURE_…`, …) that isn't in it.

Local-only variables used by the stacks: `DEV_FAKE_USER`, `DEV_FAKE_ROLES`, `DATABASE_PASSWORD`
(all refused when `CONTAINER_APP_NAME` is set; `platform check` PC004 refuses them in
`platform.yaml`, and a CLI test holds its list to what the stacks refuse), `LOG_LEVEL`.

## `example.env`, not `.env.example`

The stacks ship `example.env` (fake values, committed; developers copy it to `.env`, which is
git-ignored). The name is deliberate: `.claude/settings.json` denies `Read(./.env)` and
`Read(./.env.*)` so agents never read real secrets, and `.env.example` would match that deny rule
and be unreadable for the agent. `platform check` (PC030) allows `example.env` and `.env.example`
and rejects `.env`, `.env.*` and every other `*.env` file.

## Pinning the `platform` CLI version

ADR-0013: the CLI is a versioned contract. In the pipeline the instance's pinned version always
runs. For the developer's machine and agent, the app repo carries the version of the core release
it was created from (or last updated to):

- `{{PLATFORM_CLI_VERSION}}` is the exact version of `@simple-apps-foundry/platform-cli` in that core release
  (`version` in `tools/platform-cli/package.json` at the release tag, no range). It equals the core
  version without the `v`, for example `0.2.0` or `0.2.0-rc.1`: each release commit sets it
  ([ADR-0062](../docs/adr/0062-core-releases-changelog-cut-and-checksummed-release-bundle.md) section 4).
  The generator takes it from the CLI's own `package.json`.
- It is written to `AGENTS.md` (the "Commands" section) and to **`.platform/cli-version`**
  (one line, the same version; `managed`, so a template update keeps it current). The portal and
  scripts can read the file without parsing Markdown.
- Install: the tarball of that version from the core release
  (`simple-apps-foundry-platform-cli-<version>.tgz`, a file of the GitHub Release in the public releases
  repository), `npm install --global --ignore-scripts <file>`; then the command is `platform check`.
  `AGENTS.md` carries the whole command with the instance's releases address (`{{PLATFORM_CLI_INSTALL}}`),
  and tells the agent to run it itself: the user never looks for the file.
- Not on npm, deliberately (ADR-0065): the package is `private` and never published, so `AGENTS.md` tells
  agents never to fetch it by name with `npx`. A package of that name on a public registry could be anyone's.
- Not done (deliberately): no schema field in `platform.yaml`, and the CLI does not warn when its
  own version differs from `.platform/cli-version`.

## Updating the templates

Templates are versioned with core releases: every change ships in a core release with a
`CHANGELOG.md` entry. App repos pull the agent files themselves (ADR-0076): `platform check` warns
with PC057 while they are older than the templates its CLI carries (the delivery pipeline's check
runs with the instance's core, so the portal shows it), and `platform agent-files update` renders
them again in the repo, keeping AGENTS.md's app-specific notes. The platform never pushes them. The
stack code and the docs belong to the app after creation and are never updated. The CLI bundles
`templates/app/manifest.json` and `templates/app/agent-files` in `dist/templates` for that.

1. Keep names consistent across `AGENTS.md.tmpl`, skills and stack code (env vars, header names,
   role guards, commands). Grep before changing a name.
2. `AGENTS.md.tmpl` must stay well under 32 KiB after rendering (Codex limit); put detail in skills.
3. Skill frontmatter: `name` equals the folder name, `description` ≤ 1024 characters and says
   *when* to load the skill. No tool-specific keys.
4. `skills/auth-entra/helpers/*` are copies of the stacks' principal parsers. Keep them identical:
   `diff stacks/node-ts/src/server/auth/principal.ts app/agent-files/skills/auth-entra/helpers/principal.ts`
   (likewise `principal.py`, `ClientPrincipal.cs`).
5. The start page of python-fastapi and dotnet is the same three files, keep them identical:
   `app/static/index.html.tmpl`, `app.js`, `styles.css` and `src/App/wwwroot/index.html.tmpl`,
   `static/app.js`, `static/styles.css` (both serve the scripts and styles under `/static/`).
6. Dependency or base image updates: pick exact versions, update the Dockerfiles and the
   `app-contract-and-docker/reference/dockerfiles.md` examples together. A new toolchain line (Node.js 24, Python
   3.14, .NET 11) also changes the stack's dev container image, which must carry the same line (a CLI test checks
   it). For node-ts regenerate the lockfile: render the stack into a scratch folder, `npm install`, then copy
   `package-lock.json` back as `package-lock.json.tmpl` with the root `"name"` (2 places) replaced by `{{APP_SLUG}}`.
7. Verify each stack in a scratch copy (never inside this repo, to keep build output out of git):
   - node-ts: `npm ci`, `npm run build`, `npm test`, `npm run lint`
   - python-fastapi: the commands of its rendered README and `AGENTS.md`: `python -m venv .venv`, then
     `.venv/bin/python -m pip install -r requirements-dev.txt`, `.venv/bin/python -m pytest`,
     `.venv/bin/python -m ruff check .` and `.venv/bin/python -m ruff format --check .`
   - dotnet: `dotnet build App.slnx`, `dotnet test`, `dotnet format App.slnx --verify-no-changes`
   - node-ts after a change to its styles: once rendered with a theme (`--theme meadow`) and once
     without (`--theme none`); both must build.
   - after a change to the access policy or the roles file: the tests use their own roles, so also
     put a `.platform/roles.json` into the scratch copy (unless the generator wrote one) and build
     and start the container image with it and without it (`GET /api/me` shows the file's roles).
   - generated `platform.yaml` validates against `config/schema/app-manifest.schema.json`.
   - static: render the example website (`--app config/examples/apps/hotel-news/app.yaml`), then in the scratch copy
     `platform check --strict` and `platform preview --path . --path no-such-page` (the CLI serves `public/`; the 404
     page answers the second path). Nothing to install or build.
   - the dev container, after a change to it (or to a stack's toolchain): render the stack into a scratch folder,
     `git init` it, then `npx --yes @devcontainers/cli@<version> up --workspace-folder <dir>` and `npx --yes
     @devcontainers/cli@<version> exec --workspace-folder <dir> platform check` (the Docker build and smoke test
     included). The CLI comes from the instance's releases, so render with an instance whose `coreReleases.repository`
     has a release of `.platform/cli-version`; `git status` must show no change (the lock file as the CLI writes it).
     After a change of a feature, also build one app stack with an older dev container CLI (`devcontainer build` of
     0.89.0, the last that refuses a feature named with both a version and a digest). Remove the container and its two
     `dind-var-lib-*` volumes afterwards.
   - `platform check --skip-runtime` on a generated repo: `node tools/platform-cli/dist/src/cli.js
     repo render --instance config/examples/instance.example.yaml --app
     config/examples/apps/hotel-inventory/app.yaml --template <stack> --out <scratch dir>`, then
     `node tools/platform-cli/dist/src/cli.js check <dir> --skip-runtime`; it must pass with no
     errors (the CLI tests do this for every stack). (planned) the same including the container
     smoke test, for each stack.
