// Resources of one public website's landing zone (ADR-0080 section 5), deployed into the website's
// resource group by website.bicep. Only what a website needs:
//
//   storage account web{take(slugCompact,15)}{h6}: StorageV2, Standard_LRS, Hot, HTTPS only,
//     TLS 1.2, no shared key (Entra only), no anonymous blob access, no cross-tenant replication,
//     public network access on and no network rules: Front Door reaches the static website endpoint
//     over the internet, and the delivery uploads from Microsoft-hosted agents. allowBlobPublicAccess
//     false doesn't affect the static website endpoint, which serves $web anonymously (Learn, static
//     website hosting); the blob endpoint never serves anything anonymously. Verify in sandbox: WEB-4;
//   its private container saf-release: the delivery's release marker (the newer-run guard), never
//     served (only $web is). $web itself is created by turning static website on (provisioning's
//     data-plane step after this deployment), so it is not declared here; the blob service is only
//     referenced (existing), so a re-deployment never puts the blob service's properties again.
//     On a GitHub instance the live publishes also keep their records under saf-release/runs/ (ADR-0090
//     section 10); the account's lifecycle rule that deletes them after 365 days is written by the unit
//     federation (github-federation.bicep), not here, so this unit stays the same on Azure DevOps.
//     TODO(verify) WEB-1: a re-deployment of this template keeps the static website setting;
//   the draft storage account draft{take(slugCompact,13)}{h6} (ADR-0080 amended 2026-11-29): the same
//     settings and its own private container saf-release. A push to the branch draft publishes to its
//     $web; it has no Front Door and no custom domain, so it is served only on its own static website
//     endpoint: public, but listed nowhere. Provisioning turns its static website on as the live one's;
//   the delivery identity id-{prefix}-{slug}-deploy-{env} with its federated credential, and its one
//     role, Storage Blob Data Contributor, on these two accounts only (upload, list and delete blobs;
//     ADR-0080 section 5). No App Deployer: a website's delivery deploys nothing through ARM;
//   the human roles of identity-and-access.md (owner and deputy Contributor in nonprod, Reader in
//     prod; developers Reader in nonprod only), as for an app;
//   the optional budget (ADR-0017).

import {
  budget as nameBudget
  deliveryFederatedCredential as nameDeliveryFederatedCredential
  deliveryIdentity as nameDeliveryIdentity
  websiteReleaseContainer as nameWebsiteReleaseContainer
} from '../modules/naming/naming.bicep'
import {
  builtInRoles
  environmentKind as environmentKindType
  ownerRef
  principalRef
} from '../modules/types.bicep'

param prefix string
param environmentName string

@description('The environment\'s effective token (website.bicep environmentNaming.token): the website\'s names take it, the delivery identity\'s federated credential the logical name.')
param environmentToken string
param environmentKind environmentKindType
param slug string

@description('The storage account\'s name (naming.websiteStorageAccount, computed by website.bicep).')
@minLength(3)
@maxLength(24)
param storageAccountName string

@description('The draft storage account\'s name (naming.websiteDraftStorageAccount, computed by website.bicep).')
@minLength(3)
@maxLength(24)
param draftStorageAccountName string

@description('Region of the environment.')
param location string

param owner ownerRef
param deputy ownerRef
param developers principalRef[]

param alertEmails string[]

param budget {
  amount: int
  startDate: string
  notifyAtPercent: int[]
  forecastNotifyAtPercent: int[]
}?

@description('Federated credential of the delivery identity (issuer and subject returned by the ADO stage); null until known.')
param deliveryFederation {
  issuer: string
  subject: string
}?

param tags object

var isProd = environmentKind == 'prod'
var roles = builtInRoles

// ------------------------------------------------------------------------------------------
// Delivery identity
// ------------------------------------------------------------------------------------------

resource deliveryIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: nameDeliveryIdentity(prefix, slug, environmentToken)
  location: location
  tags: tags
}

// Workload identity federation for the website's service connection (ADR-0005), as for an app.
resource deliveryFederatedCredential 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = if (deliveryFederation != null) {
  parent: deliveryIdentity
  name: nameDeliveryFederatedCredential(slug, environmentName)
  properties: {
    issuer: deliveryFederation.?issuer ?? ''
    subject: deliveryFederation.?subject ?? ''
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// ------------------------------------------------------------------------------------------
// Storage accounts (static website content in $web: live and draft) and their release marker's
// container
// ------------------------------------------------------------------------------------------

// The settings of both accounts: Entra ID only, no anonymous blob access, reachable over the internet.
var accountProperties = {
  accessTier: 'Hot'
  allowSharedKeyAccess: false
  allowBlobPublicAccess: false
  defaultToOAuthAuthentication: true
  allowCrossTenantReplication: false
  minimumTlsVersion: 'TLS1_2'
  supportsHttpsTrafficOnly: true
  publicNetworkAccess: 'Enabled'
  networkAcls: {
    defaultAction: 'Allow'
    bypass: 'None'
    ipRules: []
    virtualNetworkRules: []
  }
}

resource account 'Microsoft.Storage/storageAccounts@2025-01-01' = {
  name: storageAccountName
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: accountProperties
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2025-01-01' existing = {
  parent: account
  name: 'default'
}

resource releaseContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-01-01' = {
  parent: blobService
  name: nameWebsiteReleaseContainer()
  properties: {
    publicAccess: 'None'
  }
}

// The draft (ADR-0080 amended 2026-11-29): no Front Door, no custom domain; its own release marker.
resource draftAccount 'Microsoft.Storage/storageAccounts@2025-01-01' = {
  name: draftStorageAccountName
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: accountProperties
}

resource draftBlobService 'Microsoft.Storage/storageAccounts/blobServices@2025-01-01' existing = {
  parent: draftAccount
  name: 'default'
}

resource draftReleaseContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-01-01' = {
  parent: draftBlobService
  name: nameWebsiteReleaseContainer()
  properties: {
    publicAccess: 'None'
  }
}

// ------------------------------------------------------------------------------------------
// Budget (ADR-0017)
// ------------------------------------------------------------------------------------------

var budgetNotifications = budget == null
  ? {}
  : union(
      toObject(
        budget!.notifyAtPercent,
        p => 'actual-${p}',
        p => {
          enabled: true
          operator: 'GreaterThanOrEqualTo'
          threshold: p
          thresholdType: 'Actual'
          contactEmails: alertEmails
        }
      ),
      toObject(
        budget!.forecastNotifyAtPercent,
        p => 'forecast-${p}',
        p => {
          enabled: true
          operator: 'GreaterThanOrEqualTo'
          threshold: p
          thresholdType: 'Forecasted'
          contactEmails: alertEmails
        }
      )
    )

resource websiteBudget 'Microsoft.Consumption/budgets@2026-06-01' = if (budget != null) {
  name: nameBudget(slug, environmentToken)
  properties: {
    category: 'Cost'
    amount: budget.?amount ?? 0
    timeGrain: 'Monthly'
    timePeriod: {
      startDate: budget.?startDate ?? ''
    }
    notifications: budgetNotifications
  }
}

// ------------------------------------------------------------------------------------------
// Role assignments inside the resource group (identity-and-access.md)
// ------------------------------------------------------------------------------------------

// The delivery identity's one role: upload, list and delete the website's blobs in this account only.
// TODO(verify) WEB-3: the service connection signs in with this role alone (the subscription is visible).
resource deliveryOnStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(account.id, deliveryIdentity.id, subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataContributor))
  scope: account
  properties: {
    principalId: deliveryIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataContributor)
    description: 'Delivery identity of a website: upload its content to $web (ADR-0080).'
  }
}

// The same role on the draft account: a push to the branch draft uploads there (ADR-0080 amended 2026-11-29).
resource deliveryOnDraftStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(draftAccount.id, deliveryIdentity.id, subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataContributor))
  scope: draftAccount
  properties: {
    principalId: deliveryIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataContributor)
    description: 'Delivery identity of a website: upload its draft to the draft account\'s $web (ADR-0080).'
  }
}

// Humans: owner and deputy Contributor (nonprod) or Reader (prod) on the group; developers Reader in
// nonprod only (as an app's landing zone; no Key Vault, so no Secrets Officer).
var ownerPrincipals = [
  owner
  deputy
]
var ownerRgRole = isProd ? roles.reader : roles.contributor

resource ownersOnRg 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for o in ownerPrincipals: {
    name: guid(resourceGroup().id, o.principalId, subscriptionResourceId('Microsoft.Authorization/roleDefinitions', ownerRgRole))
    properties: {
      principalId: o.principalId
      principalType: o.principalType
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', ownerRgRole)
      description: 'Website owner or deputy (identity-and-access.md, human roles).'
    }
  }
]

resource developersOnRg 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for d in (isProd ? [] : developers): {
    name: guid(resourceGroup().id, d.principalId, subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.reader))
    properties: {
      principalId: d.principalId
      principalType: d.principalType
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.reader)
      description: 'Website developer (nonprod only).'
    }
  }
]

// ------------------------------------------------------------------------------------------
// Outputs consumed by website.bicep
// ------------------------------------------------------------------------------------------

output deliveryIdentityPrincipalId string = deliveryIdentity.properties.principalId
output deliveryIdentityClientId string = deliveryIdentity.properties.clientId
output storageAccountName string = account.name
output releaseContainerName string = releaseContainer.name

// https://{account}.z{n}.web.core.windows.net/ -> {account}.z{n}.web.core.windows.net
output webEndpointHost string = replace(replace(account.properties.primaryEndpoints.web, 'https://', ''), '/', '')
output draftStorageAccountName string = draftAccount.name
output draftWebEndpointHost string = replace(replace(draftAccount.properties.primaryEndpoints.web, 'https://', ''), '/', '')
