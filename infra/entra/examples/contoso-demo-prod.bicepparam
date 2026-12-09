// Entra app registration of the fictional Contoso instance's hosted portal demo in its default environment, the host `prod`
// (ADR-0079). Run by a person with Cloud Application Administrator through `instance.sh demo-registration`:
// deployment entra-portal-prod--demo in rg-contoso-entra, `validate` first (Graph has no what-if).
// demoHostName is demo.{the default zone contoso.com}; accessGroupId is instance.yaml
// authentication.allEmployeesGroup.objectId (no demo.accessGroup); tenantId is instance.yaml tenantId.
// Running it grants the tenant's consent for the four sign-in scopes. Placeholder IDs only.
using '../demo-registration.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentKind = 'prod'
param hostNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param productName = 'SAF'
param demoHostName = 'demo.contoso.com'
param accessGroupId = '00000000-0000-0000-0000-00000000c201'
param tenantId = '00000000-0000-0000-0000-000000000001'
