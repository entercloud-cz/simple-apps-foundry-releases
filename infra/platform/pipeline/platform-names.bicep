// Names the platform pipeline (pipelines/shared/scripts/platform/plat-lib.sh plat_names, ADR-0043) needs for the
// environment's own part of plan.sh and deploy.sh, in every environment. Not deployed: the jobs evaluate it offline with
//   bicep snapshot platform-names.bicepparam --subscription-id <environment subscription> --tenant-id <tenant>
//     --location <region>
// and read `outputs`, so every name comes from naming.bicep (ADR-0020, AGENTS.md rule 6): the deployment record, the
// platform resource group and registry (the saf-jobs import, and the resource group of the environment vaults' secret
// reads), the CAE of every buildable mode (the plan's CAE network check, rule E17), the kvset and dbinit jobs of every
// enabled mode (the digest check after the deployment), the three custom roles of roles.bicep (the roles gate before the
// approval; their GUIDs are seeded with tenant and prefix) and, read only in the portal host environment, the instance
// identities whose principals instance.yaml names.
//
// The portal's part (the host only, ADR-0043 decision 10) reads portal-names.bicep and the hosted demo's part (every
// environment, ADR-0079) demo-names.bicep, both in this folder: one template for the three parts came within three of
// ARM's 64 functions (US17.31), so each holds only the names its part reads, and a name two parts read is in both.

targetScope = 'subscription'

import {
  appDeployerRoleName as nameAppDeployerRoleName
  appEnvironmentJoinerRoleName as nameAppEnvironmentJoinerRoleName
  customRoleDefinitionGuid as nameCustomRoleDefinitionGuid
  environmentContainerRegistry as nameEnvironmentContainerRegistry
  environmentDeployment as nameEnvironmentDeployment
  environmentIdentitiesResourceGroup as nameEnvironmentIdentitiesResourceGroup
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
  instanceIdentity as nameInstanceIdentity
  managedEnvironment as nameManagedEnvironment
  platformJob as namePlatformJob
  platformJobSecretWriterRoleName as namePlatformJobSecretWriterRoleName
} from '../../modules/naming/naming.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@description('The environment\'s naming input (ADR-0084): `platform environment inputs` writes it as environmentNaming. Its own names follow it; the names of network modes take its token. The environment\'s logical name is not an input here: no name this template computes follows it.')
param environmentNaming environmentNamingType

@description('Network modes with a CAE in this environment (instance.yaml environments[].networkModes keys; internalOnly is not built).')
param modes ('externalOnly' | 'externalHybrid')[]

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
