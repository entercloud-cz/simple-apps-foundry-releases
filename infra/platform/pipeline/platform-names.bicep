// Names the platform pipeline (pipelines/azure-devops/scripts/platform/plat-lib.sh, ADR-0043)
// needs. Not deployed: the jobs evaluate it offline with
//   bicep snapshot platform-names.bicepparam --subscription-id <environment subscription> --tenant-id <tenant>
//     --location <region>
// and read `outputs`, so every name comes from naming.bicep (ADR-0020, AGENTS.md rule 6): the
// deployment record, the platform resource group and registry (the saf-jobs import), the kvset and
// dbinit jobs of every enabled CAE (the digest check after the deployment), the three custom
// roles of roles.bicep (the roles gate before the approval; their GUIDs are seeded with tenant and
// prefix) and, read only in the portal host environment, the portal's deployment record, resource
// group and Container App (ADR-0043 decision 10: the portal's compare and its image check) and the
// environment vaults (the SMTP password secret's existence, ADR-0025 amendment 2026-11-14), its Front
// Door profile (the portal's own host name, ADR-0071), and the
// objects of the portal's former PostgreSQL database, which the platform pipeline removes once the
// portal runs on Azure SQL (ADR-0070 decision 6), and the hosted portal demo's names (ADR-0079).

targetScope = 'subscription'

import {
  appDeployerRoleName as nameAppDeployerRoleName
  appEnvironmentJoinerRoleName as nameAppEnvironmentJoinerRoleName
  customRoleDefinitionGuid as nameCustomRoleDefinitionGuid
  demoContainerApp as nameDemoContainerApp
  demoDeployment as nameDemoDeployment
  demoDnsOwner as nameDemoDnsOwner
  demoEasyAuthSecret as nameDemoEasyAuthSecret
  demoIdentity as nameDemoIdentity
  demoResourceGroup as nameDemoResourceGroup
  environmentContainerRegistry as nameEnvironmentContainerRegistry
  environmentDeployment as nameEnvironmentDeployment
  environmentFrontDoorEndpoint as nameEnvironmentFrontDoorEndpoint
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentIdentitiesResourceGroup as nameEnvironmentIdentitiesResourceGroup
  environmentKeyVault as nameEnvironmentKeyVault
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
  frontDoorDemoOrigin as nameFrontDoorDemoOrigin
  frontDoorDemoOriginGroup as nameFrontDoorDemoOriginGroup
  frontDoorDemoRoute as nameFrontDoorDemoRoute
  instanceIdentity as nameInstanceIdentity
  managedEnvironment as nameManagedEnvironment
  platformJob as namePlatformJob
  platformJobSecretWriterRoleName as namePlatformJobSecretWriterRoleName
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

@description('The environment\'s naming input (ADR-0084): `platform environment inputs` writes it as environmentNaming. Its own names follow it; the names of network modes, the portal, the demo and the vaults take its token. The environment\'s logical name is not an input here: no name this template computes follows it.')
param environmentNaming environmentNamingType

@description('Network modes with a CAE in this environment (instance.yaml environments[].networkModes keys; internalOnly is not built).')
param modes ('externalOnly' | 'externalHybrid')[]

@description('environments[].vaultGeneration (seed of the environment vault names, as environment.bicep).')
@minValue(0)
param vaultGeneration int

output platformDeployment string = nameEnvironmentDeployment(prefix, environmentNaming)
output platformResourceGroup string = nameEnvironmentResourceGroup(prefix, environmentNaming)
output platformRegistry string = nameEnvironmentContainerRegistry(prefix, environmentNaming, subscription().subscriptionId)

@description('The CAE of each buildable mode, enabled or not: a CAE of a mode the instance no longer enables is reported, never deleted.')
output managedEnvironments { mode: string, name: string }[] = [
  for mode in ['externalOnly', 'externalHybrid']: {
    mode: mode
    name: nameManagedEnvironment(prefix, mode, environmentNaming.token)
  }
]

@description('In the portal host environment: the instance identities whose principals instance.yaml names (identities.entraProvisioningPrincipalId, portal.identityPrincipalId).')
output identitiesResourceGroup string = nameEnvironmentIdentitiesResourceGroup(prefix, environmentNaming)
output entraProvisioningIdentity string = nameInstanceIdentity(prefix, 'entra-provisioning')
output portalIdentity string = nameInstanceIdentity(prefix, 'portal')

@description('In the portal host environment (portal.bicep, ADR-0043 decision 10): the deployment record portal-{prefix}-{env}, the portal resource group and its Container App.')
output portalDeployment string = namePortalDeployment(prefix, environmentNaming.token)
output portalResourceGroup string = namePortalResourceGroup(prefix, environmentNaming.token)
output portalContainerApp string = namePortalContainerApp(prefix)
// The Front Door profile the portal's own host name goes through (ADR-0071), named in the plan's report.
output frontDoorProfile string = nameEnvironmentFrontDoorProfile(prefix, environmentNaming)

@description('In the portal host environment (ADR-0070 decision 6): what portal.bicep created for its PostgreSQL database before ADR-0070, in the portal resource group: the server, its private endpoint, the portal\'s postgres zone and that zone\'s link to the portal VNet. The plan reads whether the server exists; the deploy removes the four once the portal runs a ready revision on Azure SQL.')
output portalFormerPostgresServer string = namePortalPostgresServer(prefix, environmentNaming.token, subscription().subscriptionId)
output portalFormerPostgresEndpoint string = namePrivateEndpoint(namePortalPostgresServer(prefix, environmentNaming.token, subscription().subscriptionId), '')
output portalFormerPostgresZone string = namePrivateDnsZone('postgres')
output portalFormerPostgresZoneLink string = namePrivateDnsZoneLink(nameVirtualNetwork(prefix, 'portal', environmentNaming.token))

@description('The environment vaults by variant, named as environment.bicep names them (they exist only for the variants the environment has, ADR-0003). In the portal host the plan reads the SMTP password secret\'s metadata in one of them (portal.bicep: Key Vault Secrets User on that secret, ADR-0025 amendment 2026-11-14).')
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

@description('kvset and dbinit job per enabled mode, in the platform resource group.')
output jobs { mode: string, kvset: string, dbinit: string }[] = [
  for mode in modes: {
    mode: mode
    kvset: namePlatformJob(prefix, 'kvset', mode)
    dbinit: namePlatformJob(prefix, 'dbinit', mode)
  }
]

@description('The custom roles of roles.bicep: role definition GUID (the definition\'s name) and role name.')
output customRoles { key: string, id: string, roleName: string }[] = [
  {
    key: 'appDeployer'
    id: nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'app-deployer')
    roleName: nameAppDeployerRoleName(prefix)
  }
  {
    key: 'appEnvironmentJoiner'
    id: nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'app-environment-joiner')
    roleName: nameAppEnvironmentJoinerRoleName(prefix)
  }
  {
    key: 'platformJobSecretWriter'
    id: nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'platform-job-secret-writer')
    roleName: namePlatformJobSecretWriterRoleName(prefix)
  }
]

@description('In every environment (demo.bicep, ADR-0079): the hosted portal demo\'s deployment record, resource group, Container App and identity, its Easy Auth secret (in environmentVaultPublic) and DNS owner mark, and its Front Door objects in frontDoorProfile (with the endpoint of its route). In demo.environment the plan compares and checks them; elsewhere, or with the demo off, the deploy removes what is left of them (rule E21).')
output demoDeployment string = nameDemoDeployment(prefix, environmentNaming.token)
output demoResourceGroup string = nameDemoResourceGroup(prefix, environmentNaming.token)
output demoContainerApp string = nameDemoContainerApp(prefix, environmentNaming.token)
output demoIdentity string = nameDemoIdentity(prefix, environmentNaming.token)
output demoEasyAuthSecret string = nameDemoEasyAuthSecret()
output demoDnsOwner string = nameDemoDnsOwner()
output frontDoorEndpoint string = nameEnvironmentFrontDoorEndpoint(prefix, environmentNaming)
output frontDoorDemoOriginGroup string = nameFrontDoorDemoOriginGroup(environmentNaming.token)
output frontDoorDemoOrigin string = nameFrontDoorDemoOrigin(environmentNaming.token)
output frontDoorDemoRoute string = nameFrontDoorDemoRoute(environmentNaming.token)
