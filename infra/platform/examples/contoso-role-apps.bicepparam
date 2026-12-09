// Fictional Contoso instance: an app environment in the role convention (ADR-0084), `prod` with the token `prod`:
// its names are rg-contoso-apps-prod, log-contoso-apps-prod, afd-contoso-apps-prod, id-contoso-kvset-apps-prod and
// cr<contoso><apps><prod><h6>, where a legacy `prod` has rg-contoso-platform-prod, log-contoso-prod and
// afd-contoso-prod (contoso-prod.bicepparam). Its network modes' names, vaults and apps' names keep their form with the
// token. Managed network in External only. Placeholder IDs only. The pipeline's example input is
// pipeline/examples/contoso-role-apps.environment.json.
using '../environment.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'role'
  role: 'apps'
  token: 'prod'
}
param environmentKind = 'prod'
param location = 'westeurope'
param vaultGeneration = 0
param hub = null
param networkModes = {
  externalOnly: {
    network: 'managed'
  }
}
param frontDoor = {
  environment: 'prod'
}
param logRetentionDays = 90
param platformAlertEmails = [
  'platform-team@contoso.com'
]
param managedBy = 'SAF'
param tags = {}
param platformJobsImageDigest = 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
param entraProvisioningPrincipalId = '00000000-0000-0000-0000-00000000d101'
param portalIdentityPrincipalId = '00000000-0000-0000-0000-00000000e102'
