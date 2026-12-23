import { CheckFailed, isObject, own } from "../pipeline/common.js";
import { instanceDefault } from "../provisioning/model.js";
import type { Instance } from "../provisioning/model.js";
import { isWebsite } from "../validate-app.js";
import type { AppData } from "../validate-app.js";
import { definitionMarksByDefault, holdsValue, requireOwner } from "./bootstrap.js";
import type { GithubClient } from "./client.js";
import { githubApp, githubDeliveryProperty, githubInstanceProperty, githubRepository, githubWebsiteProperty } from "./names.js";

/**
 * An app's or website's repository on a GitHub instance (ADR-0090 section 6): the one place that builds the call that
 * creates it. `instance.sh github repository <slug>` makes it with an organisation owner's token for the first
 * repository, while the automation App has no installation (bash makes the one `gh api` call with the body below,
 * ADR-0088); `platform github app apply --phase repository` makes the same call as the App for every later one.
 */

/**
 * The marks every app and website repository carries, both the prefix: saf-instance and saf-delivery. A repository
 * without them is never taken over or marked by the instance (GH-15); the create call sets them.
 */
export function requiredMarks(prefix: string): Record<string, string> {
  return { [githubInstanceProperty()]: prefix, [githubDeliveryProperty()]: prefix };
}

/**
 * The marks the create call sets: the required ones, and a website's saf-website, also the prefix (ADR-0091 section 4).
 * The organisation ruleset {prefix}-checks excludes saf-website, so a website's live publish stays a push. The unit
 * `github` writes it on a website created before it; on an app it would take the app out of that ruleset, so an app
 * that carries it is refused (websiteMarkProblem).
 */
export function repositoryMarks(prefix: string, app: Pick<AppData, "kind">): Record<string, string> {
  return { ...requiredMarks(prefix), ...(isWebsite(app) ? { [githubWebsiteProperty()]: prefix } : {}) };
}

/** A repository's custom property values (GET .../properties/values) as name -> value; anything but a list is none. */
export function propertyValues(values: unknown): Map<string, unknown> {
  return new Map((Array.isArray(values) ? values : []).filter(isObject).map((x) => [String(own(x, "property_name")), own(x, "value")]));
}

/** The required marks a repository's values lack, as `name=value`. */
export function lackingMarks(props: ReadonlyMap<string, unknown>, prefix: string): string[] {
  return Object.entries(requiredMarks(prefix))
    .filter(([k, v]) => props.get(k) !== v)
    .map(([k, v]) => `${k}=${v}`);
}

/**
 * Why an app's repository can't be the instance's as it stands: it carries saf-website = the prefix, the mark of a
 * website, which takes it out of the organisation ruleset {prefix}-checks, so its pull requests would merge unchecked
 * (fails open, ADR-0091 section 4). Only organisation actors set the property, so the instance doesn't take the value
 * away: it refuses the repository, as one without its required marks, until an organisation owner removes it. A
 * list value that holds the prefix counts as the mark too. A website, or an app with another value (another
 * instance's prefix, which takes it out of no ruleset of this one): undefined. The text ends before what comes next,
 * which the caller says.
 */
export function websiteMarkProblem(app: Pick<AppData, "kind">, props: ReadonlyMap<string, unknown>, prefix: string, full: string): string | undefined {
  if (isWebsite(app) || !holdsValue(props.get(githubWebsiteProperty()), prefix)) return undefined;
  return `${full} is an app's repository, but carries ${githubWebsiteProperty()}=${prefix}, the mark of a website, which takes it out of the organisation ruleset that checks an app's pull requests before they merge (ADR-0091 section 4)`;
}

/**
 * What a website's mark needs of the organisation (ADR-0091 section 4): saf-website defined (GET
 * /orgs/{org}/properties/schema/saf-website answered `definition`; undefined for GitHub's 404) as onboarding's
 * organization phase defines it (B33). That is a string that only organisation actors set, not required and without
 * the prefix as its default value. Undefined: waiting for an organisation owner's step. Not a string, or editable by
 * a repository's admin: that admin could set the mark on an app and take it out of the ruleset, blocked. Required, or
 * with the prefix as its default value: every app repository is a website by default (definitionMarksByDefault, the
 * bootstrap's check), blocked. undefined when it is fine.
 */
export function websitePropertyProblem(definition: unknown, prefix: string): { waiting: boolean; problem: string } | undefined {
  const name = githubWebsiteProperty();
  const owner = "an organisation owner runs instance.sh github organization --apply (B33)";
  if (!isObject(definition)) {
    return { waiting: true, problem: `the organisation's custom property ${name} isn't defined (GitHub answered 404), so no website repository can carry it: ${owner}` };
  }
  const type = own(definition, "value_type");
  const editable = own(definition, "values_editable_by");
  if (type !== "string" || editable !== "org_actors") {
    return {
      waiting: false,
      problem: `the organisation's custom property ${name} is defined as ${String(type)}, its values editable by ${String(editable ?? "unknown")}: a website's mark needs a string only organisation actors may set, or a repository's admin could take an app out of the ruleset that checks its pull requests (ADR-0091 section 4). An owner looks at who defined it, then ${owner}`,
    };
  }
  const marks = definitionMarksByDefault(definition, prefix);
  if (!marks) return undefined;
  return {
    waiting: false,
    problem: `the organisation's custom property ${name} is ${marks === "default" ? `defined with the default value ${prefix}, so every repository nobody gave another value is a website` : "required, so every repository of the organisation gets a value, its default when nobody sets one"}: the instance's app repositories would leave the organisation ruleset that checks an app's pull requests (ADR-0091 section 4). An owner makes it not required, without a default value (Settings, Custom properties)`,
  };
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
 * the description, the instance's repositoryVisibility, `auto_init`, and its marks from its first moment (a website's
 * saf-website among them, ADR-0091 section 4), so it is never unmarked and no second call (or reach into the
 * repository) is needed to mark it. Verify in sandbox: GH-38, GH-47.
 */
export function repositoryCreateCall(inst: Instance, app: Pick<AppData, "slug" | "title" | "repository" | "kind">): RepositoryCreateCall {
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
      custom_properties: repositoryMarks(prefix, app),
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
 * (create), or exists with both required marks (exists). An existing repository of that name without them is refused
 * (exit 1): the instance never takes over a repository (GH-15), and one of the instance without saf-delivery would sit
 * outside {prefix}-workflows. A website's create call also sets saf-website (ADR-0091 section 4), so it waits until the
 * organisation defines it (B33); an existing website without it is fine here, as the unit `github` writes it. An app
 * that carries saf-website = the prefix is refused (websiteMarkProblem). The page is the automation App's installation
 * page (ADR-0090 section 6).
 */
export async function planRepository(client: GithubClient, inst: Instance, app: Pick<AppData, "slug" | "title" | "repository" | "kind">): Promise<RepositoryPlan> {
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
    if (isWebsite(app)) {
      const problem = websitePropertyProblem(await client.find(`/orgs/${encodeURIComponent(org)}/properties/schema/${encodeURIComponent(githubWebsiteProperty())}`), prefix);
      if (problem) throw new CheckFailed([`${full} isn't created: ${problem.problem}, then runs this again.`]);
    }
    lines.push(`${full} doesn't exist: create it (${create.method} ${create.path}), private or internal as instance.yaml says, with GitHub's first commit and the marks ${marksText(create.body.custom_properties)}`);
    return { action: "create", repository: full, create, installPage, lines };
  }
  const props = propertyValues(await client.get(`${repoPath}/properties/values`));
  const lacking = lackingMarks(props, prefix);
  if (lacking.length) {
    throw new CheckFailed([
      `${full} exists without ${lacking.join(" and ")}: ${lacking.some((m) => m.startsWith(`${githubInstanceProperty()}=`)) ? "it isn't this instance's, and the instance never takes over a repository: rename or delete it (GH-15)" : `the organisation ruleset that keeps its workflow files holds only repositories marked ${githubDeliveryProperty()}: an owner sets ${githubDeliveryProperty()}=${prefix} on it (its settings, Custom properties), then runs this again`}.`,
    ]);
  }
  const wrong = websiteMarkProblem(app, props, prefix, full);
  if (wrong) throw new CheckFailed([`${wrong}: an owner removes the value (its settings, Custom properties), then runs this again.`]);
  const marks = Object.fromEntries(Object.entries(create.body.custom_properties).filter(([k, v]) => props.get(k) === v));
  lines.push(`${full} exists, marked ${marksText(marks)}: nothing to create`);
  if (isWebsite(app) && props.get(githubWebsiteProperty()) !== prefix) {
    lines.push(`${full} lacks ${githubWebsiteProperty()}=${prefix}, a website's mark: the unit github writes it in the next provisioning run (ADR-0091 section 4)`);
  }
  return { action: "exists", repository: full, create, installPage, lines };
}

/** "a=x and b=y", "a=x, b=y and c=z". */
const marksText = (marks: Record<string, string>): string => {
  const all = Object.entries(marks).map(([k, v]) => `${k}=${v}`);
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)!}` : all.join("");
};
