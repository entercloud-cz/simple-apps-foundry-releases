# infra/platform: the instance and its environments

Templates deployed once per instance or per environment, not per app. Who runs each one matters, because some hold
roles no pipeline may hold:

| Template | Run by | ADR |
|---|---|---|
| `roles.bicep` | a person with Owner, once per instance | [0021](../../docs/adr/0021-delivery-permissions-app-deployer-and-pipeline-protection.md), [0035](../../docs/adr/0035-kvset-job-and-automated-easy-auth-secret.md) |
| `bootstrap.bicep` (+ `bootstrap-identities.bicep`, `bootstrap-entra.bicep`, `bootstrap-group.bicep`) | a person with Owner, in each environment subscription; `what-if`, then `create` | [0031](../../docs/adr/0031-platform-identities-and-instance-bootstrap.md), [0082](../../docs/adr/0082-portal-only-host-environment-and-app-environments-from-the-setup-wizard.md), [0089](../../docs/adr/0089-no-lock-on-the-identities-group-subscription-access-is-the-instances.md) |
| `entra-permissions.bicep` | the tenant's identity team, once | [0023](../../docs/adr/0023-dedicated-entra-provisioning-identity.md) |
| `entra-audit-alert.bicep` | the tenant's identity team (or the platform team with them), once, after `entra-permissions.bicep` | [0023](../../docs/adr/0023-dedicated-entra-provisioning-identity.md) |
| `environment.bicep` | the platform pipeline `\platform\platform-{env}` through `pipeline/environment.bicepparam` | [0043](../../docs/adr/0043-platform-pipeline.md) |
| `portal.bicep` | the portal host's platform pipeline through `pipeline/portal.bicepparam` | [0036](../../docs/adr/0036-portal-image-built-by-core-deployed-by-the-instance.md), [0043](../../docs/adr/0043-platform-pipeline.md) |

`pipeline/` holds the platform pipeline's only parameter files and its names, evaluated offline: `platform-names.bicep`
for the environment's own part of a run, `portal-names.bicep` for the portal's, `demo-names.bicep` for the hosted
demo's (US17.31). `examples/` holds fictional Contoso parameter files with placeholder GUIDs.

The steps, the parameters and what each run needs are in [../README.md](../README.md): Platform identities
bootstrap, Entra provisioning identity permissions, Platform pipeline, Portal. Instance onboarding:
[onboard-instance](../../docs/runbooks/onboard-instance.md). Never run `az deployment ... create` against a real
subscription from an agent session unless asked; `what-if` is the safe default.
