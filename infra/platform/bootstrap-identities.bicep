// Identities resource group content of bootstrap.bicep (resource group scope): the platform's
// user-assigned identities (provisioning; in the portal host environment's subscription also ADO
// automation, Entra provisioning and the portal runtime identity), their federated credentials,
// Reader for the ADO automation identity on this resource group and, on GitHub, the App keys' vault
// and its signers.
//
// No management lock (ADR-0089, which amends ADR-0031): who may write in this group, and so add a
// federated credential to a platform identity, follows the roles of the subscription, which the
// instance manages. A bootstrap before ADR-0089 put the ReadOnly lock lock-{prefix}-identities-readonly
// here; instance.sh bootstrap --apply removes it and nothing puts it back.

@description('Azure region of the identities (bootstrap.bicep location).')
param location string

@description('Provisioning identity of this environment: identity name, federated credential name (= its service connection name) and the service connection\'s issuer/subject (null on pass 1).')
param provisioning identitySpec

@description('A GitHub instance\'s flexible federated credentials of the provisioning identity (ADR-0081 section 6, ADR-0090 section 4): name, issuer and claims expression each; [] elsewhere.')
param provisioningGithub githubCredential[]

@description('ADO automation identity (portal host environment\'s subscription only); null elsewhere.')
param adoAutomation identitySpec?

@description('Entra provisioning identity (portal host environment\'s subscription only); null elsewhere.')
param entraProvisioning identitySpec?

@description('A GitHub instance\'s flexible federated credentials of the Entra provisioning identity (portal host only, ADR-0090 section 4): github-entra-{env} for each environment that hosts apps, name, issuer and claims expression each; [] elsewhere, and while platform-config doesn\'t exist.')
param entraProvisioningGithub githubCredential[]

@description('Name of the portal runtime identity id-{prefix}-portal (portal host environment\'s subscription only); null elsewhere.')
param portalIdentityName string?

@description('Name of id-{prefix}-github-automation, the signer of a GitHub instance\'s automation App key (portal host only, ADR-0081 section 6); null elsewhere.')
param githubAutomationIdentityName string?

@description('The flexible federated credential of id-{prefix}-github-automation for core\'s provisioning workflow (portal host only, ADR-0090 section 4): name, issuer and claims expression; [] elsewhere, and while platform-config doesn\'t exist.')
param githubAutomation githubCredential[]

@description('A GitHub instance\'s App keys (portal host only, ADR-0081 section 6): the vault, the keys\' names, the GitHub App Key Signer role (its GUID; bootstrap.bicep defines it first) and whether the keys exist (both Apps created); null elsewhere.')
param githubAppKeys {
  vaultName: string
  automationKeyName: string
  portalKeyName: string
  signerRoleGuid: string
  appsImported: bool
}?

@description('Reader role definition GUID (types.builtInRoles.reader).')
param readerRoleGuid string

@description('A portal-only host (ADR-0082 section 2): the Managed Identity Operator role GUID (types.builtInRoles), which the provisioning identity gets on id-{prefix}-portal only, so portal.bicep can give the portal Container App that identity without Contributor on the subscription; null elsewhere.')
param portalIdentityOperatorRoleGuid string?

param tags object

type identitySpec = {
  identityName: string
  federatedCredentialName: string
  federation: {
    issuer: string
    subject: string
  }?
}

type githubCredential = {
  name: string
  issuer: string
  expression: string
}

var readerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRoleGuid)
var hasAdoAutomation = adoAutomation != null
var hasEntraProvisioning = entraProvisioning != null
var hasPortal = portalIdentityName != null
var hasGithubAutomation = githubAutomationIdentityName != null
var hasGithubAppKeys = githubAppKeys != null
var hasGithubSigners = hasGithubAppKeys && (githubAppKeys.?appsImported ?? false)
var githubSignerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', githubAppKeys.?signerRoleGuid ?? '')
var hasPortalOperator = hasPortal && portalIdentityOperatorRoleGuid != null
var portalOperatorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', portalIdentityOperatorRoleGuid ?? '')

// ------------------------------------------------------------------------------------------
// Provisioning identity (every environment subscription)
// ------------------------------------------------------------------------------------------

resource provisioningIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: provisioning.identityName
  location: location
  tags: tags
}

// Workload identity federation for sc-platform-provisioning-{env}; issuer and subject are read
// back from the service connection (`platform ado bootstrap apply --phase connections`).
resource provisioningFic 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = if (provisioning.?federation != null) {
  parent: provisioningIdentity
  name: provisioning.federatedCredentialName
  properties: {
    issuer: provisioning.?federation.?issuer ?? ''
    subject: provisioning.?federation.?subject ?? ''
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// A GitHub instance (ADR-0081 section 6): core's platform workflow in platform-config, and core's provisioning workflow
// in provisioning-{env} (ADR-0090 section 4), by a claims expression (flexible federated credentials, ARM
// 2025-01-31-preview, GH-1). One write at a time: concurrent federated credential writes on one identity fail (409).
// TODO(verify) GH-20: `matches` with a trailing * on job_workflow_ref.
@batchSize(1)
resource provisioningGithubFics 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-01-31-preview' = [
  for c in provisioningGithub: {
    parent: provisioningIdentity
    name: c.name
    properties: {
      issuer: c.issuer
      audiences: [
        'api://AzureADTokenExchange'
      ]
      claimsMatchingExpression: {
        value: c.expression
        languageVersion: 1
      }
    }
  }
]

// ------------------------------------------------------------------------------------------
// ADO automation identity (portal host environment's subscription only, ADR-0031)
// ------------------------------------------------------------------------------------------

resource adoAutomationIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (hasAdoAutomation) {
  name: adoAutomation.?identityName ?? ''
  location: location
  tags: tags
}

resource adoAutomationFic 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = if (hasAdoAutomation && adoAutomation.?federation != null) {
  parent: adoAutomationIdentity
  name: adoAutomation.?federatedCredentialName ?? ''
  properties: {
    issuer: adoAutomation.?federation.?issuer ?? ''
    subject: adoAutomation.?federation.?subject ?? ''
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// Its only Azure role: Reader on this resource group, so `az login` in AzureCLI@2 finds a
// subscription. TODO(verify): G10, whether it can be dropped.
resource adoAutomationReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hasAdoAutomation) {
  name: guid(resourceGroup().id, adoAutomationIdentity.id, readerRoleId)
  properties: {
    principalId: adoAutomationIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: readerRoleId
    description: 'ADO automation identity: Reader on its identities resource group only, so the Azure CLI login finds a subscription (ADR-0031). Its rights are in Azure DevOps.'
  }
}

// ------------------------------------------------------------------------------------------
// Entra provisioning identity (portal host environment's subscription only, ADR-0023, ADR-0033)
// ------------------------------------------------------------------------------------------

// Microsoft Graph application permissions (entra-permissions.bicep, the identity team) and one
// Azure role, Entra Deployment Operator on rg-{prefix}-entra (bootstrap.bicep). No role here: the
// role on rg-{prefix}-entra already lets `az login` find the subscription.
resource entraProvisioningIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (hasEntraProvisioning) {
  name: entraProvisioning.?identityName ?? ''
  location: location
  tags: tags
}

// Workload identity federation for sc-platform-entra, the only service connection that may use
// this identity (pass 2).
resource entraProvisioningFic 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = if (hasEntraProvisioning && entraProvisioning.?federation != null) {
  parent: entraProvisioningIdentity
  name: entraProvisioning.?federatedCredentialName ?? ''
  properties: {
    issuer: entraProvisioning.?federation.?issuer ?? ''
    subject: entraProvisioning.?federation.?subject ?? ''
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// A GitHub instance (ADR-0090 section 4): core's provisioning workflow in platform-config's platform-entra-{env}, one
// credential per environment that hosts apps, never one for every platform-entra-* environment (an environment nobody
// reviewed could get a token). The Entra job of {env} signs in there, after the platform team's review with
// approvals.entraChanges separate. A Tier-0 identity (ADR-0023): each credential names only its own environment, core's
// workflow at a release tag and platform-config's IDs. Written as the provisioning identity's are, one at a time (an
// identity holds at most 20; bootstrap.bicep refuses more). TODO(verify) GH-20: `matches` with a trailing * on
// job_workflow_ref. Verify in sandbox: GH-43.
@batchSize(1)
resource entraProvisioningGithubFics 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-01-31-preview' = [
  for c in entraProvisioningGithub: if (hasEntraProvisioning) {
    parent: entraProvisioningIdentity
    name: c.name
    properties: {
      issuer: c.issuer
      audiences: [
        'api://AzureADTokenExchange'
      ]
      claimsMatchingExpression: {
        value: c.expression
        languageVersion: 1
      }
    }
  }
]

// ------------------------------------------------------------------------------------------
// Portal runtime identity (portal host environment's subscription only, ADR-0036)
// ------------------------------------------------------------------------------------------

// No role and no federated credential here. portal.bicep assigns its one Azure role (Container
// Registry Repository Reader on the host environment's platform registry); `platform ado
// bootstrap` grants its Azure DevOps rights. Further roles come with the features that need them
// (US10.18), as a later re-run of bootstrap. Its OBO federated credential (ADR-0040) is not here: it
// lives on the portal's Entra application (infra/entra/portal-registration.bicep), with this
// identity's principal ID as subject, so it needs no write on the identity. The portal Container App
// (another resource group) uses it: assigning it is a write on the Container App plus a permission
// check on the identity (userAssignedIdentities/assign/action). Verify in sandbox: PORTAL-1.
resource portalIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (hasPortal) {
  name: portalIdentityName ?? ''
  location: location
  tags: tags
}

// A portal-only host (ADR-0082 section 2): assigning the identity to the portal Container App checks
// userAssignedIdentities/assign/action on it, which Reader on the subscription lacks. Verify in sandbox: HOST-5.
resource provisioningPortalOperator 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hasPortalOperator) {
  name: guid(portalIdentity.id, provisioningIdentity.id, portalOperatorRoleId)
  scope: portalIdentity
  properties: {
    principalId: provisioningIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: portalOperatorRoleId
    description: 'Azure provisioning identity of a portal-only host: gives this identity to the portal Container App (portal.bicep), nothing else (ADR-0082).'
  }
}

// ------------------------------------------------------------------------------------------
// A GitHub instance's App keys (portal host only, ADR-0081 section 6, open question 9)
// ------------------------------------------------------------------------------------------
// The signer of the automation App's key: the GitHub twin of the ADO automation identity. No role here but its signer.
resource githubAutomationIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (hasGithubAutomation) {
  name: githubAutomationIdentityName ?? ''
  location: location
  tags: tags
}

// Its one federated credential (ADR-0090 section 4): core's provisioning workflow in platform-config's environment
// github, where the jobs that call GitHub as the automation App sign in. Written as the provisioning identity's are, one
// at a time. TODO(verify) GH-20: `matches` with a trailing * on job_workflow_ref.
@batchSize(1)
resource githubAutomationFics 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-01-31-preview' = [
  for c in githubAutomation: if (hasGithubAutomation) {
    parent: githubAutomationIdentity
    name: c.name
    properties: {
      issuer: c.issuer
      audiences: [
        'api://AzureADTokenExchange'
      ]
      claimsMatchingExpression: {
        value: c.expression
        languageVersion: 1
      }
    }
  }
]

// The two App keys' vault, next to the identities that sign with its keys. RBAC only, purge protection,
// public network: GitHub-hosted runners have no fixed addresses, and a key here can only be read and
// signed with, never exported. The keys are imported and rotated by a person with Key Vault Crypto
// Officer on this resource group (`platform github apps create`; ADR-0089), never by a deployment.
// Verify in sandbox: GH-18.
resource githubAppKeysVault 'Microsoft.KeyVault/vaults@2025-05-01' = if (hasGithubAppKeys) {
  name: githubAppKeys.?vaultName ?? 'none'
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'None'
    }
  }
}

resource githubAutomationKey 'Microsoft.KeyVault/vaults/keys@2025-05-01' existing = {
  parent: githubAppKeysVault
  name: githubAppKeys.?automationKeyName ?? 'none'
}

resource githubPortalKey 'Microsoft.KeyVault/vaults/keys@2025-05-01' existing = {
  parent: githubAppKeysVault
  name: githubAppKeys.?portalKeyName ?? 'none'
}

// Each key's one signer, once the key exists: GitHub App Key Signer at the key, nothing at the vault.
resource githubAutomationSigner 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hasGithubSigners && hasGithubAutomation) {
  name: guid(githubAutomationKey.id, githubAutomationIdentity.id, githubSignerRoleId)
  scope: githubAutomationKey
  properties: {
    principalId: githubAutomationIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: githubSignerRoleId
    description: 'GitHub automation identity: signs the automation App\'s JWT with this key, nothing else (ADR-0081 section 6).'
  }
}

resource githubPortalSigner 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hasGithubSigners && hasPortal) {
  name: guid(githubPortalKey.id, portalIdentity.id, githubSignerRoleId)
  scope: githubPortalKey
  properties: {
    principalId: portalIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: githubSignerRoleId
    description: 'Portal identity: signs the portal App\'s JWT with this key, nothing else (ADR-0081 section 6).'
  }
}

output provisioningClientId string = provisioningIdentity.properties.clientId
output provisioningPrincipalId string = provisioningIdentity.properties.principalId
output adoAutomationClientId string? = hasAdoAutomation ? adoAutomationIdentity!.properties.clientId : null
output adoAutomationPrincipalId string? = hasAdoAutomation ? adoAutomationIdentity!.properties.principalId : null
output entraProvisioningClientId string? = hasEntraProvisioning ? entraProvisioningIdentity!.properties.clientId : null
output entraProvisioningPrincipalId string? = hasEntraProvisioning ? entraProvisioningIdentity!.properties.principalId : null
output portalClientId string? = hasPortal ? portalIdentity!.properties.clientId : null
output portalPrincipalId string? = hasPortal ? portalIdentity!.properties.principalId : null
output githubAutomationClientId string? = hasGithubAutomation ? githubAutomationIdentity!.properties.clientId : null
output githubAutomationPrincipalId string? = hasGithubAutomation ? githubAutomationIdentity!.properties.principalId : null
output githubAppKeysVaultUri string? = hasGithubAppKeys ? githubAppKeysVault!.properties.vaultUri : null
