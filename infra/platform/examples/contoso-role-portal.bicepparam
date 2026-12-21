// Fictional Contoso instance: the portal in the platform environment `platform` (ADR-0084, role convention, token
// `prod`), deployed with infra/platform/portal.bicep. The platform environment has no network mode, so the portal's own
// VNet is the only network it needs, and its environment vault is the public one (ADR-0082). The portal's names keep
// their form with the token (rg-contoso-portal-prod, cae-contoso-portal-prod), the environment's own names carry the
// role (rg-contoso-platform-prod, log-contoso-platform-prod, afd-contoso-platform-prod) and the App keys vault is in
// rg-contoso-identities-platform-prod. Pass 1: SAF_PORTAL_IMAGE_DIGEST unset or empty; pass 2 sets it and
// SAF_PORTAL_CLIENT_ID. Placeholder IDs only. The pipeline's example input is
// pipeline/examples/contoso-role-platform.portal.json.
using '../portal.bicep'

param prefix = 'contoso'
param environmentName = 'platform'
param environmentNaming = {
  convention: 'role'
  role: 'platform'
  token: 'prod'
}
param location = 'westeurope'
param tenantId = '00000000-0000-0000-0000-000000000001'
param network = {
  vnetAddressSpace: '10.40.0.0/23'
  caeSubnetPrefix: '10.40.0.0/25'
  privateEndpointSubnetPrefix: '10.40.1.0/24'
  approvalReference: 'CHG-1001'
}
param azureDevOps = null
param github = {
  host: 'github.com'
  organization: 'contoso'
  platformConfigDefaultBranch: 'main'
  portalAppClientId: 'Iv1.0000000000000000'
}
param database = {
  size: {
    skuName: 'S0'
    storageGb: 250
  }
  backupRetentionDays: 35
  backupStorageRedundancy: 'Geo'
}
param portalImageDigest = readEnvironmentVariable('SAF_PORTAL_IMAGE_DIGEST', '')
param portalClientId = readEnvironmentVariable('SAF_PORTAL_CLIENT_ID', '')
param vaultGeneration = 0
// No VNet-based CAE: the public environment vault holds the SMTP password secret, reached over its public endpoint.
param environmentVault = 'public'
param smtpPasswordSecretName = ''
param smtpPasswordSecretExists = false
param frontDoor = {
  hostName: 'portal.contoso.com'
  dnsZoneId: ''
  backendIpRanges: [
    '192.0.2.0/24'
    '198.51.100.0/24'
  ]
}
param managedBy = 'SAF'
param tags = {}
