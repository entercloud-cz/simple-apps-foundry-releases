// Names the platform pipeline needs for the hosted portal demo's part of plan.sh and deploy.sh (plan_demo, deploy_demo,
// ADR-0079), in every environment: the demo is deployed in demo.environment and removed from any other. Not deployed:
// plat-lib.sh plat_names evaluates it offline with
//   bicep snapshot demo-names.bicepparam --subscription-id <environment subscription> --tenant-id <tenant>
//     --location <region>
// and the scripts and `platform environment demo-removal` read `outputs`, so every name comes from naming.bicep
// (ADR-0020, AGENTS.md rule 6): the demo's deployment record, resource group, Container App and identity, its Easy Auth
// secret in the public environment vault and its DNS owner mark, its Front Door objects in the environment's profile
// (with the endpoint of its route), and the platform resource group and registry (the scopes of the identity's role
// assignments). The environment's own part reads platform-names.bicep and the portal's part portal-names.bicep, both in
// this folder (US17.31); a name two parts read is in both.

targetScope = 'subscription'

import {
  demoContainerApp as nameDemoContainerApp
  demoDeployment as nameDemoDeployment
  demoDnsOwner as nameDemoDnsOwner
  demoEasyAuthSecret as nameDemoEasyAuthSecret
  demoIdentity as nameDemoIdentity
  demoResourceGroup as nameDemoResourceGroup
  environmentContainerRegistry as nameEnvironmentContainerRegistry
  environmentFrontDoorEndpoint as nameEnvironmentFrontDoorEndpoint
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentKeyVault as nameEnvironmentKeyVault
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
  frontDoorDemoOrigin as nameFrontDoorDemoOrigin
  frontDoorDemoOriginGroup as nameFrontDoorDemoOriginGroup
  frontDoorDemoRoute as nameFrontDoorDemoRoute
} from '../../modules/naming/naming.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@description('The environment\'s naming input (ADR-0084): `platform environment inputs` writes it as environmentNaming. The platform resource group, registry and Front Door names follow it; the demo\'s and the vault\'s take its token.')
param environmentNaming environmentNamingType

@description('environments[].vaultGeneration (seed of the environment vault names, as environment.bicep).')
@minValue(0)
param vaultGeneration int

@description('The platform resource group and registry: the scopes of the demo identity\'s role assignments (demo.bicep).')
output platformResourceGroup string = nameEnvironmentResourceGroup(prefix, environmentNaming)
output platformRegistry string = nameEnvironmentContainerRegistry(prefix, environmentNaming, subscription().subscriptionId)

@description('The public environment vault, named as environment.bicep names it: the demo\'s Easy Auth secret is in it.')
output environmentVaultPublic string = nameEnvironmentKeyVault(
  prefix,
  environmentNaming.token,
  'public',
  subscription().subscriptionId,
  subscriptionResourceId('Microsoft.Resources/resourceGroups', nameEnvironmentResourceGroup(prefix, environmentNaming)),
  vaultGeneration
)

@description('The hosted demo (demo.bicep, ADR-0079): its deployment record, resource group, Container App and identity, its Easy Auth secret (in environmentVaultPublic) and DNS owner mark, and its Front Door objects in frontDoorProfile (with the endpoint of its route). In demo.environment the plan compares and checks them; elsewhere, or with the demo off, the deploy removes what is left of them (rule E21).')
output demoDeployment string = nameDemoDeployment(prefix, environmentNaming.token)
output demoResourceGroup string = nameDemoResourceGroup(prefix, environmentNaming.token)
output demoContainerApp string = nameDemoContainerApp(prefix, environmentNaming.token)
output demoIdentity string = nameDemoIdentity(prefix, environmentNaming.token)
output demoEasyAuthSecret string = nameDemoEasyAuthSecret()
output demoDnsOwner string = nameDemoDnsOwner()
output frontDoorProfile string = nameEnvironmentFrontDoorProfile(prefix, environmentNaming)
output frontDoorEndpoint string = nameEnvironmentFrontDoorEndpoint(prefix, environmentNaming)
output frontDoorDemoOriginGroup string = nameFrontDoorDemoOriginGroup(environmentNaming.token)
output frontDoorDemoOrigin string = nameFrontDoorDemoOrigin(environmentNaming.token)
output frontDoorDemoRoute string = nameFrontDoorDemoRoute(environmentNaming.token)
