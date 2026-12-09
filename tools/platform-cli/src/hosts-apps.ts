/**
 * Whether an environment hosts apps (ADR-0082): it offers at least one network mode. The portal's host may offer none;
 * then it hosts the portal and the instance's shared parts only, and every list of environments for apps skips it.
 * An entry without `networkModes` (a partial view) counts as hosting apps, as before ADR-0082.
 *
 * The platform environment (ADR-0084 section 1) is `!hostsApps(env)`: no helper of its own, so behaviour reads the
 * modes, as every guard does, and nothing behaves differently because of a name (hard rule 5).
 */
export function hostsApps(env: { networkModes?: object | null | undefined }): boolean {
  return env.networkModes == null || Object.keys(env.networkModes).length > 0;
}

/**
 * The logical name of the platform environment (ADR-0084 section 1): reserved, and the one environment that hosts no
 * app. Only the naming functions, the schema, validation and `generate` read the literal; behaviour reads the modes
 * (`hostsApps`, hard rule 5). Here, with no import, so the browser-safe onboarding plan can use it too.
 */
export const PLATFORM_ENVIRONMENT = "platform";

/** An environment's naming convention (ADR-0084 section 2): `legacy` is what every environment had before. */
export type NamingConvention = "legacy" | "role";
/** The role word of the role convention: `platform` for the platform environment, `apps` for one that hosts apps. */
export type NamingRole = "platform" | "apps";

/**
 * An environment's naming input, the same as naming.bicep's `environmentNaming` (ADR-0084 sections 2 and 3): what the
 * environment-level name functions take. `token` is the effective token: the token of the role convention, the
 * environment's name for a legacy one. `role` is not read by the legacy convention.
 */
export interface AzureNames {
  convention: NamingConvention;
  role: NamingRole;
  token: string;
}

/** What instance.yaml writes: `environments[].azureNames` (instance.schema.json). */
export interface AzureNamesSetting {
  convention?: NamingConvention;
  token?: string;
}

/**
 * The effective naming input of an environment (ADR-0084 section 2): a missing `azureNames` means the legacy
 * convention, with the environment's name as its token; the role convention carries its token explicitly, with no
 * default at runtime. The role follows the modes: `platform` when the environment hosts no app, else `apps`.
 *
 * It refuses what the names can't mean (a view that is too partial to be read, or an environment no validation would
 * let through): an unknown convention; the role convention for an environment whose `networkModes` is missing (the role
 * is read from the modes, and an absent field would count as "hosts apps"); and an environment whose name and modes
 * disagree, `(name === "platform") === !hostsApps(env)`: the platform environment is the one that offers no mode, and no
 * other does. Validation reports those as findings of their own and never calls this on such an environment.
 */
export function azureNamesOf(env: { name: string; networkModes?: object | null | undefined; azureNames?: AzureNamesSetting | null | undefined }): AzureNames {
  const setting = env.azureNames;
  if (setting != null && setting.convention !== "legacy" && setting.convention !== "role") {
    throw new Error(`environment "${env.name}": unknown naming convention "${String(setting.convention).slice(0, 20)}" in azureNames (legacy or role, ADR-0084 section 2).`);
  }
  if (setting?.convention === "role" && env.networkModes === undefined) {
    throw new Error(`environment "${env.name}": the role convention reads the environment's role from its networkModes, and this view has none (ADR-0084 section 2).`);
  }
  const apps = hostsApps(env);
  if ((env.name === PLATFORM_ENVIRONMENT) === apps) {
    throw new Error(
      env.name === PLATFORM_ENVIRONMENT
        ? `environment "${env.name}" is the platform environment, which offers no network mode, but this one has modes or none were given (ADR-0084 section 1).`
        : `environment "${env.name}" offers no network mode, so it is the platform environment and must be named ${PLATFORM_ENVIRONMENT} (ADR-0084 section 1).`,
    );
  }
  const role: NamingRole = apps ? "apps" : "platform";
  if (setting?.convention !== "role") return { convention: "legacy", role, token: env.name };
  if (!setting.token) throw new Error(`environment "${env.name}": azureNames.convention role needs a token (ADR-0084 section 2: there is no default).`);
  return { convention: "role", role, token: setting.token };
}

/**
 * `azureNamesOf`, or undefined for an environment it refuses (an unknown convention, a name and modes that disagree, the
 * role convention without modes or a token). Validation uses it: those environments get findings of their own, and a check
 * that needs the names skips them instead of stopping.
 */
export function tryAzureNamesOf(env: Parameters<typeof azureNamesOf>[0]): AzureNames | undefined {
  try {
    return azureNamesOf(env);
  } catch {
    return undefined;
  }
}
