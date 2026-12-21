// Names the platform pipeline needs for the portal's part of plan.sh and deploy.sh (plan_portal, deploy_portal), in the
// portal host environment only (ADR-0043 decision 10). Not deployed: plat-lib.sh plat_names evaluates it offline with
//   bicep snapshot portal-names.bicepparam --subscription-id <environment subscription> --tenant-id <tenant>
//     --location <region>
// and the scripts read `outputs`, so every name comes from naming.bicep (ADR-0020, AGENTS.md rule 6): the portal's
// deployment record, resource group and Container App (the portal's compare and its image check), the Front Door profile
// of its own host name (ADR-0071), the objects of its former PostgreSQL database, which the platform pipeline removes once
// the portal runs on Azure SQL (ADR-0070 decision 6), and the environment vaults (the SMTP password secret's existence,
// ADR-0025 amendment 2026-11-14). The environment's own part reads platform-names.bicep and the hosted demo's part
// demo-names.bicep, both in this folder (US17.31); a name two parts read is in both.

targetScope = 'subscription'

import {
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentKeyVault as nameEnvironmentKeyVault
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
  portalContainerApp as namePortalContainerApp
  portalDeployment as namePortalDeployment
  portalPostgresServer as namePortalPostgresServer
  portalResourceGroup as namePortalResourceGroup
  privateDnsZone as namePrivateDnsZone
  privateDnsZoneLink as namePrivateDnsZoneLink
  privateEndpoint as namePrivateEndpoint
  virtualNetwork as nameVirtualNetwork
} from '../../modules/naming/naming.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@description('The environment\'s naming input (ADR-0084): `platform environment inputs` writes it as environmentNaming. The Front Door profile follows it; the names of the portal and the vaults take its token.')
param environmentNaming environmentNamingType

@description('environments[].vaultGeneration (seed of the environment vault names, as environment.bicep).')
@minValue(0)
param vaultGeneration int

@description('The deployment record portal-{prefix}-{env}, the portal resource group and its Container App (portal.bicep, ADR-0043 decision 10).')
output portalDeployment string = namePortalDeployment(prefix, environmentNaming.token)
output portalResourceGroup string = namePortalResourceGroup(prefix, environmentNaming.token)
output portalContainerApp string = namePortalContainerApp(prefix)
// The Front Door profile the portal's own host name goes through (ADR-0071), named in the plan's report.
output frontDoorProfile string = nameEnvironmentFrontDoorProfile(prefix, environmentNaming)

@description('What portal.bicep created for its PostgreSQL database before ADR-0070 (decision 6), in the portal resource group: the server, its private endpoint, the portal\'s postgres zone and that zone\'s link to the portal VNet. The plan reads whether the server exists; the deploy removes the four once the portal runs a ready revision on Azure SQL.')
output portalFormerPostgresServer string = namePortalPostgresServer(prefix, environmentNaming.token, subscription().subscriptionId)
output portalFormerPostgresEndpoint string = namePrivateEndpoint(namePortalPostgresServer(prefix, environmentNaming.token, subscription().subscriptionId), '')
output portalFormerPostgresZone string = namePrivateDnsZone('postgres')
output portalFormerPostgresZoneLink string = namePrivateDnsZoneLink(nameVirtualNetwork(prefix, 'portal', environmentNaming.token))

@description('The environment vaults by variant, named as environment.bicep names them (they exist only for the variants the environment has, ADR-0003). The plan reads the SMTP password secret\'s metadata in one of them (portal.bicep: Key Vault Secrets User on that secret, ADR-0025 amendment 2026-11-14).')
output environmentVaultPublic string = nameEnvironmentKeyVault(
  prefix,
  environmentNaming.token,
  'public',
  subscription().subscriptionId,
  subscriptionResourceId('Microsoft.Resources/resourceGroups', nameEnvironmentResourceGroup(prefix, environmentNaming)),
  vaultGeneration
)
output environmentVaultPrivate string = nameEnvironmentKeyVault(
  prefix,
  environmentNaming.token,
  'private',
  subscription().subscriptionId,
  subscriptionResourceId('Microsoft.Resources/resourceGroups', nameEnvironmentResourceGroup(prefix, environmentNaming)),
  vaultGeneration
)
