// Landing zone of ONE public website in ONE environment (ADR-0080 section 5), subscription scope.
// Deployment name: provisioningDeployment(slug, env) = lz-{slug}-{env}, the same as an app's, run by
// the provisioning pipeline (stage azure_<env>, then the second pass in azure_post_<env> once the ADO
// stage has returned the service connection's issuer and subject). Parameters come from
// apps/{slug}/app.yaml (kind: website) and the environment's instance.yaml entry, resolved by
// `platform provisioning inputs --step lz` (infra/app/provisioning/website.bicepparam).
//
// Creates the app resource group WITH its tags (Kind = website), and in it only what a website needs
// (website-resources.bicep): the storage account web{take(slugCompact,15)}{h6} and the draft storage
// account draft{take(slugCompact,13)}{h6} (ADR-0080 amended 2026-11-29), each with its private container
// saf-release, the delivery identity with its federated credential, Storage Blob Data Contributor for
// that identity on those two accounts, the human roles of identity-and-access.md and the optional budget. Plus, as for an app, Reader for the portal identity on the group (ADR-0037).
// Nothing outside the group: no role on a CAE, no Easy Auth secret, no registry of another
// environment (a website is promoted by its content hash from the pipeline run, ADR-0080 section 8).
// No runtime or Easy Auth identity, registry, Key Vault, Application Insights, alerts, data service
// or Container App.
//
// Static website itself is a setting of the blob service's data plane, not an ARM property: the
// provisioning job turns it on right after this deployment with `az storage blob service-properties
// update --auth-mode login` (scripts/provisioning/azure.sh website_static), on both accounts, with the
// documents of the output staticWebsite. Verify in sandbox: WEB-1 (this template), WEB-2 (the
// data-plane step), WEB-10 (the draft account).

targetScope = 'subscription'

import {
  appResourceGroup as nameAppResourceGroup
  environmentNaming as environmentNamingType
  provisioningDeployment as nameProvisioningDeployment
  websiteDraftStorageAccount as nameWebsiteDraftStorageAccount
  websiteStorageAccount as nameWebsiteStorageAccount
} from '../modules/naming/naming.bicep'
import {
  builtInRoles
  environmentKind as environmentKindType
  ownerRef
  principalRef
} from '../modules/types.bicep'

// ------------------------------------------------------------------------------------------
// Parameters (no defaults for environment-specific values)
// ------------------------------------------------------------------------------------------

@minLength(2)
@maxLength(8)
param prefix string

@minLength(2)
@maxLength(8)
param environmentName string

@description('The environment\'s naming input (ADR-0084; instance.yaml environments[].azureNames, a missing one is legacy): a website\'s names take its token, which is the environment\'s name when legacy.')
param environmentNaming environmentNamingType

param environmentKind environmentKindType

@description('Website slug (immutable).')
@minLength(3)
@maxLength(20)
param slug string

@description('App generation (apps/{slug}/app.yaml): part of the storage account\'s name; raising it re-creates the account.')
@minValue(0)
param generation int

@description('Region of the environment (environments[].region or defaultRegion): the resource group and the storage account.')
param location string

param owner ownerRef
param deputy ownerRef

@description('Developers with Reader in nonprod (optional, may be empty).')
param developers principalRef[]

@description('Budget recipients, resolved by kind: owner + deputy, plus the platform team in prod (ADR-0012).')
param alertEmails string[]

@description('Monthly budget (budgets.*, ADR-0017); null = none. startDate is the first day of the month the budget was created, kept stable.')
param budget {
  amount: int
  startDate: string
  notifyAtPercent: int[]
  forecastNotifyAtPercent: int[]
}?

@description('Issuer and subject of the website\'s ADO service connection (returned by the ADO stage). Null on the first Azure stage run.')
param deliveryFederation {
  issuer: string
  subject: string
}?

@description('The website\'s documents (app.yaml website, defaults applied): provisioning sets them on the static website after this deployment (output staticWebsite).')
param website {
  indexDocument: string
  notFoundDocument: string
}

@description('Value of the ManagedBy tag.')
param managedBy string

@description('CostCenter tag (optional, empty = no tag).')
param costCenter string

@description('Object (principal) ID of the portal identity id-{prefix}-portal (instance.yaml portal.identityPrincipalId, ADR-0037): Reader on the resource group. Empty = no assignment.')
param portalIdentityPrincipalId string

// ------------------------------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------------------------------

// A GUID: 36 characters, hex digits, hyphens at 8, 13, 18 and 23.
var portalPrincipalLower = toLower(portalIdentityPrincipalId)
var portalPrincipalIsGuid = length(portalPrincipalLower) == 36 && empty(filter(
  range(0, min(length(portalPrincipalLower), 36)),
  i => contains([8, 13, 18, 23], i) ? substring(portalPrincipalLower, i, 1) != '-' : !contains('0123456789abcdef', substring(portalPrincipalLower, i, 1))
))

// A document: a file name at the top of the content (app.schema.json website, ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.html$).
var documentCharacters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'
var documents = [
  website.indexDocument
  website.notFoundDocument
]
var badDocuments = filter(
  documents,
  d => length(d) < 6 || length(d) > 69 || !endsWith(d, '.html') || startsWith(d, '.') || startsWith(d, '-') || startsWith(d, '_') || !empty(filter(
    map(range(0, length(d)), i => substring(d, i, 1)),
    c => !contains(documentCharacters, c)
  ))
)

// ADR-0084 section 5: a website's names take the environment's token (a legacy environment's name).
var token = environmentNaming.token

var inputErrors = filter(
  [
    deployment().name != nameProvisioningDeployment(slug, token)
      ? 'the deployment name must be ${nameProvisioningDeployment(slug, token)}, not ${deployment().name}.'
      : ''
    environmentNaming.convention == 'legacy' && environmentNaming.token != environmentName
      ? 'environmentNaming.token must be the environment\'s name in the legacy convention (ADR-0084 section 2).'
      : ''
    owner.principalId == deputy.principalId
      ? 'owner and deputy must be different principals.'
      : ''
    length(union(map(developers, d => d.principalId), [])) != length(developers)
      ? 'developers must not list the same principal twice.'
      : ''
    !empty(portalIdentityPrincipalId) && !portalPrincipalIsGuid
      ? 'portalIdentityPrincipalId must be empty or a GUID (the object ID of id-{prefix}-portal).'
      : ''
    !empty(badDocuments)
      ? 'website.indexDocument and website.notFoundDocument must be .html file names at the top of the website (letters, digits, dot, hyphen, underscore), not ${join(badDocuments, ', ')}.'
      : ''
  ],
  message => !empty(message)
)

var appRgName = empty(inputErrors)
  ? nameAppResourceGroup(prefix, slug, token)
  : fail('website.bicep: ${join(inputErrors, ' ')}')

var tags = union(
  {
    Application: slug
    Owner: owner.email
    DeputyOwner: deputy.email
    Environment: environmentName
    ManagedBy: managedBy
    Kind: 'website'
  },
  empty(costCenter) ? {} : { CostCenter: costCenter }
)

// ------------------------------------------------------------------------------------------
// The website's resource group and its resources
// ------------------------------------------------------------------------------------------

resource appRg 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: appRgName
  location: location
  tags: tags
}

module resources 'website-resources.bicep' = {
  scope: appRg
  params: {
    prefix: prefix
    environmentName: environmentName
    environmentToken: token
    environmentKind: environmentKind
    slug: slug
    storageAccountName: nameWebsiteStorageAccount(prefix, slug, token, subscription().subscriptionId, generation)
    draftStorageAccountName: nameWebsiteDraftStorageAccount(prefix, slug, token, subscription().subscriptionId, generation)
    location: location
    owner: owner
    deputy: deputy
    developers: developers
    alertEmails: alertEmails
    budget: budget
    deliveryFederation: deliveryFederation
    tags: tags
  }
}

// The portal identity (ADR-0037): Reader on the resource group, as for an app (its costs, records).
module portalReaderOnAppRg '../modules/rbac/role-assignments.bicep' = if (!empty(portalIdentityPrincipalId)) {
  scope: appRg
  params: {
    target: {
      kind: 'resourceGroup'
      name: appRgName
    }
    principalId: portalIdentityPrincipalId
    principalResourceId: portalIdentityPrincipalId
    roleDefinitionGuid: builtInRoles.reader
    assignmentDescription: 'Portal identity: read ${slug} in ${environmentName} (ADR-0037).'
  }
}

// ------------------------------------------------------------------------------------------
// Outputs: recorded by the provisioning pipeline
// ------------------------------------------------------------------------------------------

output resourceGroupName string = appRg.name
output location string = location
output deliveryIdentityClientId string = resources.outputs.deliveryIdentityClientId
output deliveryIdentityPrincipalId string = resources.outputs.deliveryIdentityPrincipalId

@description('The storage account the delivery uploads the website to ($web) and Front Door reads from (ADR-0080).')
output storageAccountName string = resources.outputs.storageAccountName

@description('Host of the storage account\'s static website endpoint (primaryEndpoints.web without scheme and slash): the Front Door origin. Verify in sandbox: WEB-1 (present before static website is on).')
output webEndpointHost string = resources.outputs.webEndpointHost

@description('The draft storage account (ADR-0080 amended 2026-11-29): a push to the branch draft uploads to its $web; no Front Door.')
output draftStorageAccountName string = resources.outputs.draftStorageAccountName

@description('Host of the draft storage account\'s static website endpoint: the draft\'s only address (the portal reads it from the account). Verify in sandbox: WEB-10.')
output draftWebEndpointHost string = resources.outputs.draftWebEndpointHost

@description('The documents provisioning sets on the static websites of both accounts right after this deployment (az storage blob service-properties update).')
output staticWebsite object = {
  indexDocument: website.indexDocument
  notFoundDocument: website.notFoundDocument
}
