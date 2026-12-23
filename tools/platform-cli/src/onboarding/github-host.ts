/**
 * The kind of a GitHub instance's host (scm.github.host): github.com, or a GHE.com subdomain (<name>.ghe.com).
 * Browser-safe and import-free: the onboarding plan (which the portal bundles) and the instance validation share it,
 * and the validation, which provisioning runs, reaches this module only, never the plan.
 */

/** A GHE.com host, where GitHub documents no quick-creation link of a codespace (ADR-0083 section 7). */
export function isGheHost(host: string | undefined): boolean {
  return host !== undefined && host.toLowerCase().endsWith(".ghe.com");
}
