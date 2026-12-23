/**
 * Azure DevOps folders, pipelines, templates and branches the platform writes or reads. The object names of naming.bicep
 * (service connections, environments, the delivery and platform pipelines, the identities group) and DELIVERY_FOLDER are
 * in src/naming.ts, the one port of naming.bicep.
 */
/** Ownership marker of retention leases and descriptions written by the platform. */
export const MANAGED_NOTE = "managed by the platform";

/** Folder and name of the provisioning pipeline (pipelines/provisioning.yml in platform-config). */
export const PLATFORM_FOLDER = "\\platform";
export const PROVISIONING_PIPELINE = "provisioning";
/** Entry templates in core that the platform service connections accept (Required template). */
export const PROVISIONING_TEMPLATE = "pipelines/azure-devops/app-provisioning.yml";
export const PLATFORM_TEMPLATE = "pipelines/azure-devops/platform-environment.yml";
/**
 * The PR validation pipeline of platform-config (ADR-0040): \platform\validation from
 * pipelines/validation.yml (VALIDATION_YAML, written by `platform generate`); a build validation
 * policy on platform-config's default branch runs it (`platform ado bootstrap --phase policies`).
 */
export const VALIDATION_PIPELINE = "validation";

/** Branch of the onboarding pull request in a bring-your-own app repository (ADR-0039). */
export const ONBOARDING_BRANCH = "platform/onboarding";
/** Branch folder of the portal's request branches in platform-config (ADR-0040). */
export const PORTAL_REQUESTS_FOLDER = "portal/requests";
