import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { instanceDefault } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import type { AppData } from "../validate-app.js";
import { requireOwner } from "./bootstrap.js";
import type { GithubClient } from "./client.js";
import { githubApp, githubDeliveryProperty, githubInstanceProperty, githubRepository } from "./names.js";

/**
 * An app's or website's repository on a GitHub instance (ADR-0090 section 6): the one place that builds the call that
 * creates it. `instance.sh github repository <slug>` makes it with an organisation owner's token for the first
 * repository, while the automation App has no installation (bash makes the one `gh api` call with the body below,
 * ADR-0088); `platform github app apply --phase repository` makes the same call as the App for every later one.
 */

/** The marks of an app or website repository, set by the create call itself: saf-instance and saf-delivery, both the prefix. */
export function repositoryMarks(prefix: string): Record<string, string> {
  return { [githubInstanceProperty()]: prefix, [githubDeliveryProperty()]: prefix };
}

export interface RepositoryCreateCall {
  method: "POST";
  /** Below the instance's API base. */
  path: string;
  body: {
    name: string;
    description: string;
    visibility: "private" | "internal";
    /** GitHub's first commit: the Git database API, which seeds the repository, answers 409 on an empty one (ADR-0090 section 7). */
    auto_init: true;
    custom_properties: Record<string, string>;
  };
}

/**
 * POST /orgs/{org}/repos for an app or website: its name ({prefix}-{slug}, app.yaml repository.name), its title as
 * the description, the instance's repositoryVisibility, `auto_init`, and both marks from its first moment, so it is
 * never unmarked and no second call (or reach into the repository) is needed to mark it. Verify in sandbox: GH-38.
 */
export function repositoryCreateCall(inst: Instance, app: Pick<AppData, "slug" | "title" | "repository">): RepositoryCreateCall {
  const gh = inst.scm.github;
  if (inst.scm.provider !== "github" || !gh) throw new CheckFailed(["instance.yaml scm.provider must be github."]);
  const prefix = inst.naming.prefix;
  const name = githubRepository(prefix, app.slug);
  if (app.repository.provider !== "github" || app.repository.name !== name) {
    throw new CheckFailed([`apps/${app.slug}/app.yaml: repository must be provider github with name ${name} (platform validate app).`]);
  }
  return {
    method: "POST",
    path: `/orgs/${encodeURIComponent(gh.organization)}/repos`,
    body: {
      name,
      description: app.title,
      visibility: gh.repositoryVisibility ?? instanceDefault<"private" | "internal">("$defs/scm/properties/github/properties/repositoryVisibility"),
      auto_init: true,
      custom_properties: repositoryMarks(prefix),
    },
  };
}

/** What `platform github repository plan` decided: one field for bash's `case` (ADR-0088 section 4). */
export type RepositoryAction = "create" | "exists";

export interface RepositoryPlan {
  action: RepositoryAction;
  /** {organisation}/{name}. */
  repository: string;
  /** The create call (made only when action is create). */
  create: RepositoryCreateCall;
  /** The automation App's installation page, where an organisation owner selects the repository. */
  installPage: string;
  /** For a person: what was read and what comes next. */
  lines: string[];
}

/**
 * The owner's plan for an app's first repository: the token is an organisation owner's; the repository is absent
 * (create), or exists with both marks (exists). An existing repository of that name without both marks is refused
 * (exit 1): the instance never takes over a repository (GH-15), and one of the instance without saf-delivery would sit
 * outside {prefix}-workflows. The page is the automation App's installation page (ADR-0090 section 6).
 */
export async function planRepository(client: GithubClient, inst: Instance, app: Pick<AppData, "slug" | "title" | "repository">): Promise<RepositoryPlan> {
  const create = repositoryCreateCall(inst, app);
  const org = inst.scm.github!.organization;
  const prefix = inst.naming.prefix;
  const name = create.body.name;
  const full = `${org}/${name}`;
  const lines: string[] = [];
  const me = await client.get("/user");
  const login = isObject(me) ? own(me, "login") : undefined;
  if (typeof login !== "string") throw new CheckFailed(["GET /user returned no login: the token isn't a person's."]);
  await requireOwner(client, org, login, "an organisation owner creates the first app repository (it sets the organisation's properties on it) and installs the automation App on it (ADR-0090 section 6).");
  lines.push(`${login} is an owner of ${org}`);
  const installPage = `${client.host.web}/apps/${encodeURIComponent(githubApp(org, prefix, "automation"))}/installations/new`;
  const repoPath = `/repos/${encodeURIComponent(org)}/${encodeURIComponent(name)}`;
  const found = await client.find(repoPath);
  if (!isObject(found)) {
    lines.push(`${full} doesn't exist: create it (${create.method} ${create.path}), private or internal as instance.yaml says, with GitHub's first commit and the marks ${marksText(prefix)}`);
    return { action: "create", repository: full, create, installPage, lines };
  }
  const values = await client.get(`${repoPath}/properties/values`);
  const marks = repositoryMarks(prefix);
  const lacking = Object.entries(marks).filter(([k, v]) => !(Array.isArray(values) && values.some((x) => isObject(x) && own(x, "property_name") === k && own(x, "value") === v)));
  if (lacking.length) {
    throw new CheckFailed([
      `${full} exists without ${lacking.map(([k, v]) => `${k}=${v}`).join(" and ")}: ${lacking.some(([k]) => k === githubInstanceProperty()) ? "it isn't this instance's, and the instance never takes over a repository: rename or delete it (GH-15)" : `the organisation ruleset that keeps its workflow files holds only repositories marked ${githubDeliveryProperty()}: an owner sets ${githubDeliveryProperty()}=${prefix} on it (its settings, Custom properties), then runs this again`}.`,
    ]);
  }
  lines.push(`${full} exists, marked ${marksText(prefix)}: nothing to create`);
  return { action: "exists", repository: full, create, installPage, lines };
}

const marksText = (prefix: string): string =>
  Object.entries(repositoryMarks(prefix))
    .map(([k, v]) => `${k}=${v}`)
    .join(" and ");
