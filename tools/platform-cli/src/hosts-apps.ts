/**
 * Whether an environment hosts apps (ADR-0082): it offers at least one network mode. The portal's host may offer none;
 * then it hosts the portal and the instance's shared parts only, and every list of environments for apps skips it.
 * An entry without `networkModes` (a partial view) counts as hosting apps, as before ADR-0082.
 */
export function hostsApps(env: { networkModes?: object | null | undefined }): boolean {
  return env.networkModes == null || Object.keys(env.networkModes).length > 0;
}
