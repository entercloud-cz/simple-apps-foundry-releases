// Fictional Contoso instance: the platform environment `platform` (ADR-0084): the portal's host, no network mode, in
// the role convention with the token `prod`, so its names are rg-contoso-platform-prod, log-contoso-platform-prod,
// afd-contoso-platform-prod, id-contoso-kvset-platform-prod, and so on. It holds the platform registry, the public
// environment vault of the portal's SMTP password and the managed Front Door profile the portal's host name goes
// through; no CAE, spoke, DNS group or platform job. Placeholder IDs only. The pipeline's example input is
// pipeline/examples/contoso-role-platform.environment.json.
using '../environment.bicep'

param prefix = 'contoso'
param environmentName = 'platform'
param environmentNaming = {
  convention: 'role'
  role: 'platform'
  token: 'prod'
}
param environmentKind = 'prod'
param location = 'westeurope'
param vaultGeneration = 0
param hub = null
param networkModes = {}
param frontDoor = {
  environment: 'platform'
}
param logRetentionDays = 90
param platformAlertEmails = [
  'platform-team@contoso.com'
]
param managedBy = 'SAF'
param tags = {}
param platformJobsImageDigest = ''
// Bootstrap output entraProvisioningIdentity.principalId of this environment's subscription (the portal host).
param entraProvisioningPrincipalId = '00000000-0000-0000-0000-00000000d101'
param portalIdentityPrincipalId = '00000000-0000-0000-0000-00000000e102'
