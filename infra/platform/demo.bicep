// The hosted portal demo (ADR-0079): optional (instance.yaml demo.enabled, off by default), in the
// subscription of its environment (instance.yaml demo.environment, else portal.hostEnvironment), subscription
// scope, deployment demoDeployment(prefix, env) = demo-{prefix}-{env}. Deployed by that environment's platform
// pipeline (\platform\platform-{env}, after the portal in the host) with its provisioning identity, only
// through pipeline/demo.bicepparam: plan (record, Container App digest, what-if), Approval, then pass 1 and,
// once demo.clientId is set and the demo's Easy Auth secret exists, the saf-demo import and pass 2. When
// instance.yaml turns the demo off or moves it to another environment, this environment's pipeline removes what
// this template created here (rule E21).
//
// Creates, in rg-{prefix}-demo-{env} (apart from the portal: no network path to its VNet, database or vault):
//   identity  id-{prefix}-demo-{env}, the demo's only identity; the Container App attaches it with
//             lifecycle None (image pull and the Easy Auth secret's Key Vault reference only)
//   CAE       cae-{prefix}-demo-{env} on the Azure-managed network (no VNet, only the Consumption
//             profile: no cost while nothing runs), logs to the environment's workspace
//             log-{prefix}-{env} (rg-{prefix}-platform-{env}, existing)
//   pass 2    the Container App ca-{prefix}-demo-{env} (modules/demo/demo-app.bicep) with Easy Auth: the demo
//             registration (demo.clientId), its client secret from the Key Vault reference, every request
//             signed in, one replica at most, scale to zero
// Outside that resource group, in rg-{prefix}-platform-{env} (existing, environment.bicep):
//   - Container Registry Repository Reader for id-{prefix}-demo-{env} on the platform registry
//     cr{prefix}{env}{h6} (it holds only core's public images), on every pass, so it has propagated before
//     pass 2;
//   - once the secret exists (easyAuthSecretExists, read by the pipeline through ARM): Key Vault Secrets
//     User for id-{prefix}-demo-{env} on that one secret, easyauth-portal, of the public environment vault
//     kv{prefix}{env}p{h5} (written by a person through the kvset job: instance.sh demo-secret);
//   - the demo's origin group, origin, custom domain and route in the profile afd-{prefix}-{env}
//     (modules/demo/demo-frontdoor.bicep, every pass, so the domain validates before pass 2), and the CNAME
//     and _dnsauth TXT in frontDoor.dnsZoneId's zone (or listed in the output frontDoor.dnsRecords, to
//     create by hand).
// Both roles are in types.builtInRoles, which the provisioning identity may assign.
//
// Prerequisites (existing, never created here): environment.bicep pass 1 of the demo's environment (platform
// RG, workspace, registry, the managed-network External-only CAE's public vault and kvset job, the Front Door
// profile).
//
// Two passes, like portal.bicep:
//   1. demoImageDigest = '': everything except the Container App. Outputs the CAE default domain and the
//      demo's own address (the Front Door origin).
//   2. after `az acr import` of saf-demo by digest into the platform registry: the same parameters with
//      demoImageDigest, demoClientId and easyAuthSecretExists true (all three required then).
// Region: every resource uses `location` (no default), so the Container App's region equals its CAE's.

targetScope = 'subscription'

import {
  demoContainerApp as nameDemoContainerApp
  demoEasyAuthSecret as nameDemoEasyAuthSecret
  demoIdentity as nameDemoIdentity
  demoManagedEnvironment as nameDemoManagedEnvironment
  demoResourceGroup as nameDemoResourceGroup
  environmentContainerRegistry as nameEnvironmentContainerRegistry
  environmentDiagnosticSetting as nameEnvironmentDiagnosticSetting
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentKeyVault as nameEnvironmentKeyVault
  environmentLogAnalyticsWorkspace as nameEnvironmentLogAnalyticsWorkspace
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
} from '../modules/naming/naming.bicep'
import {
  builtInRoles
  portalFrontDoorConfig
} from '../modules/types.bicep'

// ------------------------------------------------------------------------------------------
// Parameters (environment-specific values have no defaults: a missing value fails loudly)
// ------------------------------------------------------------------------------------------

@description('Instance prefix (naming.prefix).')
@minLength(2)
@maxLength(8)
param prefix string

@description('The demo\'s environment (instance.yaml demo.environment, else portal.hostEnvironment): its subscription hosts the demo. By its logical name (the tag Environment).')
@minLength(2)
@maxLength(8)
param environmentName string

@description('The demo environment\'s naming input (ADR-0084): the environment\'s own names (group, workspace, registry, Front Door profile) follow it; the demo\'s names and the environment vault take its token. An app environment (role apps): the demo needs the managed-network CAE\'s public vault.')
param environmentNaming environmentNamingType

@description('Azure region: the demo environment\'s region, else defaultRegion (resolved by the pipeline).')
param location string

@description('Entra tenant ID (instance.yaml tenantId). Must be the tenant of the deployment: the issuer of the demo registration\'s sign-in.')
param tenantId string

@description('Digest (sha256:<64 hex>) of the saf-demo image (images/images.json) imported into the demo environment\'s platform registry. Empty string = pass 1: no Container App.')
param demoImageDigest string

@description('Client ID of the demo\'s Entra app registration (infra/entra/demo-registration.bicep output, instance.yaml demo.clientId). Required with demoImageDigest (pass 2); may be empty in pass 1.')
param demoClientId string

@description('The demo environment\'s environments[].vaultGeneration (seed of its environment vault names, as environment.bicep).')
@minValue(0)
param vaultGeneration int

@description('true when easyauth-portal exists in the demo environment\'s public environment vault (read by the pipeline through ARM before the deployment): only then the demo identity gets Key Vault Secrets User on it. Required with demoImageDigest (pass 2).')
param easyAuthSecretExists bool

@description('The demo\'s host name through the demo environment\'s managed Front Door profile, resolved by the pipeline: hostName (required), the Azure DNS zone that holds it (\'\' = records by hand) and the AzureFrontDoor.Backend ranges (required in pass 2).')
param frontDoor portalFrontDoorConfig

@description('Value of the ManagedBy tag (e.g. the instance productName).')
param managedBy string

@description('Additional tags for every resource (e.g. CostCenter).')
param tags object

// ------------------------------------------------------------------------------------------
// Derived settings and input validation
// ------------------------------------------------------------------------------------------

// Container App only once the demo image is in the platform registry (pass 2).
var appEnabled = !empty(demoImageDigest)
// sha256:<64 lowercase hex>; ranges are bounded so a short value can't index past its end.
var digestLength = length(demoImageDigest)
var digestValid = digestLength == 71 && startsWith(demoImageDigest, 'sha256:') && empty(filter(
  range(7, max(min(digestLength, 71) - 7, 0)),
  i => !contains('0123456789abcdef', substring(demoImageDigest, i, 1))
))
// A GUID: 36 characters, hex digits, hyphens at 8, 13, 18 and 23.
var clientIdLower = toLower(demoClientId)
var clientIdIsGuid = length(clientIdLower) == 36 && empty(filter(
  range(0, min(length(clientIdLower), 36)),
  i => contains([8, 13, 18, 23], i) ? substring(clientIdLower, i, 1) != '-' : !contains('0123456789abcdef', substring(clientIdLower, i, 1))
))

// The demo's host name (lowercase, at least three labels, so its CNAME is never a zone apex), below its
// DNS zone, if any: the shape portal.bicep requires of the portal's.
var hostCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789-.'
var hostLabels = split(frontDoor.hostName, '.')
var hostIsPlain = length(frontDoor.hostName) <= 244 && length(hostLabels) >= 3 && empty(filter(
  map(range(0, length(frontDoor.hostName)), i => substring(frontDoor.hostName, i, 1)),
  c => !contains(hostCharacters, c)
)) && empty(filter(hostLabels, l => empty(l) || length(l) > 63 || startsWith(l, '-') || endsWith(l, '-')))
var withZone = !empty(frontDoor.dnsZoneId)
var zoneSegments = split(frontDoor.dnsZoneId, '/')
var zoneSegmentsLower = map(range(0, 9), i => toLower(zoneSegments[?i] ?? ''))
var zoneIdIsPublicZone = length(zoneSegments) == 9 && empty(zoneSegmentsLower[0]) && zoneSegmentsLower[1] == 'subscriptions' && zoneSegmentsLower[3] == 'resourcegroups' && !empty(zoneSegmentsLower[4]) && zoneSegmentsLower[5] == 'providers' && zoneSegmentsLower[6] == 'microsoft.network' && zoneSegmentsLower[7] == 'dnszones' && !empty(zoneSegmentsLower[8])

// What replaces {env} in the names that keep their form (R3 the demo's, R4 the vaults): the role convention's token, a
// legacy environment's name.
var token = environmentNaming.token

var inputErrors = filter(
  [
    environmentNaming.convention == 'legacy' && environmentNaming.token != environmentName
      ? 'environmentNaming: a legacy environment\'s token is its name "${environmentName}", not "${environmentNaming.token}" (ADR-0084 section 2).'
      : ''
    environmentNaming.role != 'apps'
      ? 'The demo runs in an app environment, not the platform environment (ADR-0084 section 2): demo.environment needs network modes.'
      : ''
    toLower(tenantId) != toLower(tenant().tenantId)
      ? 'tenantId "${tenantId}" is not the tenant of this deployment (${tenant().tenantId}).'
      : ''
    appEnabled && !digestValid
      ? 'demoImageDigest must be empty (pass 1) or sha256:<64 lowercase hex> (images/images.json saf-demo).'
      : ''
    appEnabled && !clientIdIsGuid
      ? 'demoClientId must be the client ID (a GUID) of the demo\'s Entra app registration when demoImageDigest is set (pass 2).'
      : ''
    !appEnabled && !empty(demoClientId) && !clientIdIsGuid
      ? 'demoClientId must be empty or the client ID (a GUID) of the demo\'s Entra app registration.'
      : ''
    appEnabled && !easyAuthSecretExists
      ? 'easyAuthSecretExists must be true when demoImageDigest is set (pass 2): the Container App\'s sign-in reads the secret easyauth-portal from the public environment vault (instance.sh demo-secret writes it).'
      : ''
    empty(frontDoor.hostName)
      ? 'frontDoor.hostName is required: the demo is reached only through its environment\'s managed Front Door profile, on its own host name (ADR-0079).'
      : ''
    !empty(frontDoor.hostName) && !hostIsPlain
      ? 'frontDoor.hostName "${frontDoor.hostName}" must be a lowercase host name with at least three labels (a-z, 0-9, inner hyphens), no wildcard, scheme or trailing dot, at most 244 characters.'
      : ''
    withZone && !zoneIdIsPublicZone
      ? 'frontDoor.dnsZoneId must be \'\' or the resource ID of a public Azure DNS zone (/subscriptions/{id}/resourceGroups/{rg}/providers/Microsoft.Network/dnszones/{zone}).'
      : ''
    withZone && zoneIdIsPublicZone && zoneSegmentsLower[2] != toLower(subscription().subscriptionId)
      ? 'frontDoor.dnsZoneId is in subscription ${zoneSegments[2]}, not in this deployment\'s: pass \'\' and create the records by hand (output frontDoor.dnsRecords; lessons-from-v1).'
      : ''
    withZone && zoneIdIsPublicZone && !endsWith(frontDoor.hostName, '.${zoneSegmentsLower[8]}')
      ? 'frontDoor.hostName "${frontDoor.hostName}" is not below the DNS zone "${zoneSegmentsLower[8]}" (records at the zone apex are not supported).'
      : ''
    appEnabled && empty(frontDoor.backendIpRanges)
      ? 'frontDoor.backendIpRanges must list the AzureFrontDoor.Backend IPv4 ranges in pass 2: they are the demo\'s only allowed ingress sources.'
      : ''
  ],
  message => !empty(message)
)

var demoRgName = empty(inputErrors)
  ? nameDemoResourceGroup(prefix, token)
  : fail('demo.bicep: ${join(inputErrors, ' ')}')

var sub = subscription().subscriptionId
var platformRgName = nameEnvironmentResourceGroup(prefix, environmentNaming)

// The public environment vault (the managed-network External-only CAE's, ADR-0003), named as
// environment.bicep names it: the kvset job of that CAE writes the demo's Easy Auth secret there.
var publicVaultName = nameEnvironmentKeyVault(
  prefix,
  token,
  'public',
  sub,
  subscriptionResourceId('Microsoft.Resources/resourceGroups', platformRgName),
  vaultGeneration
)
var easyAuthSecretName = nameDemoEasyAuthSecret()

var identityName = nameDemoIdentity(prefix, token)
// Resource IDs are computed from names (never taken from module outputs) so what-if can predict every
// resource on a re-run; explicit dependsOn keeps the order.
var identityId = resourceId(sub, demoRgName, 'Microsoft.ManagedIdentity/userAssignedIdentities', identityName)
var containerAppName = nameDemoContainerApp(prefix, token)

var commonTags = union(tags, {
  Environment: environmentName
  ManagedBy: managedBy
})

// The demo's own address: the Front Door origin.
var containerAppFqdn = '${containerAppName}.${cae.outputs.defaultDomain}'

// Port of the saf-demo image (PORT and the ingress target port).
var demoPort = 8080
// Repository of the demo image (images/images.json saf-demo.repository), imported by digest.
var demoRepository = 'saf-demo'

// ------------------------------------------------------------------------------------------
// Existing resources of the demo's environment (environment.bicep pass 1)
// ------------------------------------------------------------------------------------------

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  scope: resourceGroup(platformRgName)
  name: nameEnvironmentLogAnalyticsWorkspace(prefix, environmentNaming)
}

resource platformRegistry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  scope: resourceGroup(platformRgName)
  name: nameEnvironmentContainerRegistry(prefix, environmentNaming, sub)
}

// The profile, read for its Front Door ID (the X-Azure-FDID the demo accepts): an existing resource, so
// what-if evaluates it on a re-run.
resource frontDoorProfile 'Microsoft.Cdn/profiles@2025-04-15' existing = {
  scope: resourceGroup(platformRgName)
  name: nameEnvironmentFrontDoorProfile(prefix, environmentNaming)
}

// ------------------------------------------------------------------------------------------
// The demo's resource group, identity and CAE
// ------------------------------------------------------------------------------------------

resource demoRg 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: demoRgName
  location: location
  tags: commonTags
}

module identity '../modules/identity/user-assigned-identities.bicep' = {
  scope: demoRg
  params: {
    names: [
      identityName
    ]
    location: location
    tags: commonTags
  }
}

module cae '../modules/cae/managed-environment.bicep' = {
  scope: demoRg
  params: {
    name: nameDemoManagedEnvironment(prefix, token)
    location: location
    // The Azure-managed network: no VNet, so no network path to the portal's private endpoints.
    infrastructureSubnetId: ''
    workspaceId: workspace.id
    diagnosticSettingName: nameEnvironmentDiagnosticSetting(prefix, environmentNaming)
    tags: commonTags
  }
}

// ------------------------------------------------------------------------------------------
// Its two roles, both in the platform RG (types.builtInRoles)
// ------------------------------------------------------------------------------------------

// The registry is in the repository-permissions (ABAC) mode, where AcrPull is not honoured; Repository
// Reader without a repository condition acts like plain RBAC on the registry (as for the portal). On every
// pass, so it has propagated before pass 2.
module demoOnPlatformRegistry '../modules/rbac/role-assignments.bicep' = {
  scope: resourceGroup(platformRgName)
  params: {
    target: {
      kind: 'containerRegistry'
      name: platformRegistry.name
    }
    principalId: identity.outputs.principalIds[0]
    principalResourceId: identityId
    roleDefinitionGuid: builtInRoles.containerRegistryRepositoryReader
    assignmentDescription: 'Hosted portal demo pulls the saf-demo image from the platform registry (ADR-0079).'
  }
}

// The demo's Easy Auth client secret, this one secret only (a role on a secret needs the secret).
// Verify in sandbox: DEMO-3.
module demoOnEasyAuthSecret '../modules/rbac/role-assignments.bicep' = if (easyAuthSecretExists) {
  scope: resourceGroup(platformRgName)
  params: {
    target: {
      kind: 'keyVaultSecret'
      name: publicVaultName
      secretName: easyAuthSecretName
    }
    principalId: identity.outputs.principalIds[0]
    principalResourceId: identityId
    roleDefinitionGuid: builtInRoles.keyVaultSecretsUser
    assignmentDescription: 'Hosted portal demo\'s Easy Auth reads its client secret, this one secret only (ADR-0079).'
  }
}

// ------------------------------------------------------------------------------------------
// Front Door and the Container App (pass 2)
// ------------------------------------------------------------------------------------------

// The demo's own host name in its environment's Front Door profile, on every pass, so the custom
// domain validates while pass 2 is still ahead.
module demoFrontDoor '../modules/demo/demo-frontdoor.bicep' = {
  scope: resourceGroup(platformRgName)
  params: {
    prefix: prefix
    environmentName: environmentName
    environmentNaming: environmentNaming
    hostName: frontDoor.hostName
    originHostName: containerAppFqdn
    dnsZoneId: frontDoor.dnsZoneId
  }
}

module demoApp '../modules/demo/demo-app.bicep' = if (appEnabled) {
  scope: demoRg
  params: {
    name: containerAppName
    location: location
    environmentId: cae.outputs.id
    identityId: identityId
    registryLoginServer: platformRegistry.properties.loginServer
    imageRepository: demoRepository
    imageDigest: demoImageDigest
    port: demoPort
    tenantId: toLower(tenantId)
    clientId: clientIdLower
    easyAuthSecretUri: 'https://${publicVaultName}${environment().suffixes.keyvaultDns}/secrets/${easyAuthSecretName}'
    frontDoor: {
      frontDoorId: frontDoorProfile.properties.frontDoorId
      hostName: frontDoor.hostName
      backendIpRanges: frontDoor.backendIpRanges
    }
    tags: commonTags
  }
  dependsOn: [
    identity
    demoOnPlatformRegistry
    demoOnEasyAuthSecret
    demoFrontDoor
  ]
}

// ------------------------------------------------------------------------------------------
// Outputs
// ------------------------------------------------------------------------------------------

output demoResourceGroupName string = demoRg.name
output managedEnvironmentDefaultDomain string = cae.outputs.defaultDomain

@description('The Container App\'s own address, ca-{prefix}-demo.{CAE default domain}: known from pass 1, before the Container App exists; the Front Door origin.')
output demoFqdn string = containerAppFqdn

@description('The demo\'s public host name (frontDoor.hostName). The redirect URI of the demo registration is https://{demoHostName}/.auth/login/aad/callback.')
output demoHostName string = frontDoor.hostName

@description('The demo\'s public base URL, https://{demoHostName}.')
output demoUrl string = 'https://${frontDoor.hostName}'

@description('The demo behind Front Door: its host name, the CNAME target, and the DNS records to create by hand (none when the template wrote them in frontDoor.dnsZoneId).')
output frontDoor object = {
  hostName: frontDoor.hostName
  endpointHostName: demoFrontDoor.outputs.endpointHostName
  dnsRecords: demoFrontDoor.outputs.dnsRecords
}

@description('The demo\'s only identity: name, client ID, principal ID.')
output identity object = {
  name: identityName
  clientId: identity.outputs.clientIds[0]
  principalId: identity.outputs.principalIds[0]
}

@description('The demo\'s Easy Auth secret: the public environment vault, the secret name, and whether the demo identity got Key Vault Secrets User on it (only once it exists).')
output easyAuthSecret object = {
  vault: publicVaultName
  name: easyAuthSecretName
  role: easyAuthSecretExists
}

@description('The demo Container App (null in pass 1, without demoImageDigest).')
output containerApp object? = appEnabled
  ? {
      id: demoApp!.outputs.id
      name: demoApp!.outputs.name
      fqdn: demoApp!.outputs.fqdn
    }
  : null
