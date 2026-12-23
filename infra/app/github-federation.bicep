// The delivery identity's credentials of one app or public website in one environment of a GitHub instance: the
// GitHub-only provisioning unit `federation` (ADR-0090 section 11). Azure DevOps never deploys it: there the landing
// zone writes the service connection's credential fic-ado-{slug}-{env}.
//
// Scope: the app's resource group rg-{prefix}-app-{slug}-{env} (the environment's token, ADR-0084 section 5), which
// its landing zone created. Deployment name: federationDeployment(slug, token) = fed-{slug}-{token}, checked below.
// Run by the environment's provisioning identity in the step that follows the landing zones (azure_post_{env},
// scripts/provisioning/azure-post.sh), once the unit github's phase repository has created the repository whose IDs
// the credentials name. Its Contributor role on the environment subscription (ADR-0031) covers both writes below.
// Delivery identities never get these rights.
//
// Writes, on the landing zone's delivery identity id-{prefix}-{slug}-deploy-{env} (read as existing):
//   one flexible federated credential per GitHub environment the identity signs in from (ADR-0090 section 11): an
//   app's {env} (github-{env}), and {env}-preview (github-{env}-preview) for the what-if before a reviewed promotion;
//   a website's {env} and {env}-draft (github-{env}-draft). Each claimsMatchingExpression is rendered by `platform
//   provisioning inputs --step federation` (sub with exactly that environment, job_workflow_ref matching core's
//   saf-delivery.yml or saf-website.yml of {organization}/{prefix}-core at any v* tag, repository_id and
//   repository_owner_id equal), and must equal, whole, the expression this template renders from its own parameters
//   in the form bootstrap.bicep writes for the platform identities: a substring check would accept an expression with
//   an `or` that widens it. One write at a time (@batchSize(1)): concurrent
//   credential writes on one identity fail (409). Credentials of a role the app no longer has (a promotion removed)
//   stay until the landing zone goes: an incremental deployment deletes nothing, and the credential still names only
//   the app's own repository and environment.
// A website's live account web{...}{h6} (read as existing; its generation names it): the account's management policy
//   `default`, one rule that deletes the block blobs under saf-release/runs/ 365 days after their last change, the
//   live publishes' records (ADR-0090 section 10). A management policy is one object per account, written whole; no
//   other template writes it. It is here and not in website.bicep, so the landing zone's fingerprint, the same unit
//   on Azure DevOps, doesn't change for an Azure DevOps website, where no publish writes a record.
// Nothing else. Outputs: the IDs and the credentials' names, for the record. The IDs always come from the same run's
// phase repository (the plan runs the unit github with every federation that runs), never from this record: a
// failed deployment's record has no outputs.
//
// TODO(verify) GH-30: `matches` with a trailing * on job_workflow_ref for an app's delivery identity (GH-20 checks it
// for the platform identities), and the website's management policy written by the provisioning identity.

import {
  appResourceGroup as nameAppResourceGroup
  deliveryIdentity as nameDeliveryIdentity
  environmentNaming as environmentNamingType
  federationDeployment as nameFederationDeployment
  githubAppDraftEnvironment as nameGithubAppDraftEnvironment
  githubAppEnvironment as nameGithubAppEnvironment
  githubAppPreviewEnvironment as nameGithubAppPreviewEnvironment
  githubCoreRepository as nameGithubCoreRepository
  githubDeliveryCredential as nameGithubDeliveryCredential
  githubRepository as nameGithubRepository
  websiteReleaseContainer as nameWebsiteReleaseContainer
  websiteStorageAccount as nameWebsiteStorageAccount
} from '../modules/naming/naming.bicep'

// ------------------------------------------------------------------------------------------
// Parameters (no defaults: a missing value fails loudly)
// ------------------------------------------------------------------------------------------

@description('Instance prefix (naming.prefix).')
@minLength(2)
@maxLength(8)
param prefix string

@description('environments[].name of the app\'s environment: the logical name, which its GitHub environments and credentials take.')
@minLength(2)
@maxLength(8)
param environmentName string

@description('The environment\'s naming input (ADR-0084; instance.yaml environments[].azureNames, a missing one is legacy): the app\'s resource group, identity and deployment take its token. A legacy environment\'s token is its name.')
param environmentNaming environmentNamingType

@description('App slug.')
@minLength(3)
@maxLength(20)
param slug string

@description('The OIDC issuer of GitHub Actions (https://token.actions.githubusercontent.com on github.com).')
param issuer string

@description('The instance\'s GitHub organisation (scm.github.organization): the owner of the app\'s repository and of core.')
@minLength(1)
@maxLength(39)
param organization string

@description('The app repository\'s ID (repository_id), from the unit github\'s phase repository in the same run.')
@minValue(1)
param repositoryId int

@description('The ID of the repository\'s owner, the organisation (repository_owner_id).')
@minValue(1)
param ownerId int

@description('One credential per GitHub environment the delivery identity signs in from: role live ({env}), draft ({env}-draft, a website) or preview ({env}-preview, an app with a reviewed promotion), each with its claimsMatchingExpression.')
@minLength(1)
@maxLength(2)
param credentials {
  role: ('live' | 'draft' | 'preview')
  @minLength(1)
  @maxLength(1000)
  expression: string
}[]

@description('A public website (app.yaml kind website, ADR-0080): its generation, which names its live account (the lifecycle rule of its records). Null for an app.')
param website {
  @minValue(0)
  generation: int
}?

// ------------------------------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------------------------------

var token = environmentNaming.token
var deploymentName = nameFederationDeployment(slug, token)
var appRgName = nameAppResourceGroup(prefix, slug, token)
var roles = map(credentials, c => c.role)
// A website signs in from {env} and {env}-draft; an app from {env}, and {env}-preview with a reviewed promotion.
var rolesValid = website != null ? roles == ['live', 'draft'] : roles == ['live'] || roles == ['live', 'preview']
var workflowFile = website != null ? 'saf-website.yml' : 'saf-delivery.yml'

var repositoryName = nameGithubRepository(prefix, slug)
var workflowRef = '${organization}/${nameGithubCoreRepository(prefix)}/.github/workflows/${workflowFile}'

func githubEnvironmentOf(env string, role string) string =>
  role == 'draft'
    ? nameGithubAppDraftEnvironment(env)
    : role == 'preview' ? nameGithubAppPreviewEnvironment(env) : nameGithubAppEnvironment(env)

// The one expression a credential may have (bootstrap.bicep's form): sub with the owner and the repository by name
// and ID and exactly its own environment, core's workflow of the kind at any v* tag, both IDs.
func deliveryExpression(org string, owner int, repo string, repoId int, environment string, workflow string) string =>
  'claims[\'sub\'] eq \'repo:${org}@${owner}/${repo}@${repoId}:environment:${environment}\' and claims[\'job_workflow_ref\'] matches \'${workflow}@refs/tags/v*\' and claims[\'repository_id\'] eq \'${repoId}\' and claims[\'repository_owner_id\'] eq \'${owner}\''

var inputErrors = filter(
  concat(
    [
      toLower(resourceGroup().name) != appRgName
        ? 'deploy into the app\'s resource group ${appRgName}, not ${resourceGroup().name}.'
        : ''
      deployment().name != deploymentName ? 'the deployment name must be ${deploymentName}, not ${deployment().name}.' : ''
      environmentNaming.convention == 'legacy' && environmentNaming.token != environmentName
        ? 'environmentNaming.token must be the environment\'s name in the legacy convention (ADR-0084 section 2).'
        : ''
      !startsWith(issuer, 'https://') ? 'issuer must be an https:// URL.' : ''
      // A quote would end the claim's literal in the rendered expression, which then compares equal to itself.
      contains(organization, '\'') || contains(organization, ' ')
        ? 'organization must be a GitHub organisation\'s name (no quote, no space).'
        : ''
      !rolesValid
        ? 'credentials ${join(roles, ', ')}: a website has live and draft, an app live, then preview with a reviewed promotion.'
        : ''
    ],
    map(
      credentials,
      c =>
        c.expression == deliveryExpression(organization, ownerId, repositoryName, repositoryId, githubEnvironmentOf(environmentName, c.role), workflowRef)
          ? ''
          : 'the expression of ${c.role} must be exactly: ${deliveryExpression(organization, ownerId, repositoryName, repositoryId, githubEnvironmentOf(environmentName, c.role), workflowRef)}'
    )
  ),
  message => !empty(message)
)

var valid = empty(inputErrors)
var identityName = valid ? nameDeliveryIdentity(prefix, slug, token) : fail('github-federation.bicep: ${join(inputErrors, ' ')}')

// ------------------------------------------------------------------------------------------
// The delivery identity's GitHub credentials
// ------------------------------------------------------------------------------------------

resource deliveryIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: identityName
}

// Flexible federated credentials (ARM 2025-01-31-preview, GH-1), one write at a time (409 on concurrent writes).
@batchSize(1)
resource githubCredentials 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-01-31-preview' = [
  for c in credentials: {
    parent: deliveryIdentity
    name: nameGithubDeliveryCredential(environmentName, c.role)
    properties: {
      issuer: issuer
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
// A website's publish records: deleted after 365 days (ADR-0090 section 10)
// ------------------------------------------------------------------------------------------

var websiteAccountName = website != null
  ? nameWebsiteStorageAccount(prefix, slug, token, subscription().subscriptionId, website.?generation ?? 0)
  : ''

resource websiteAccount 'Microsoft.Storage/storageAccounts@2025-01-01' existing = if (website != null) {
  name: websiteAccountName
}

resource websiteRecordsLifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2025-01-01' = if (website != null) {
  parent: websiteAccount
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'saf-release-runs'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [
                'blockBlob'
              ]
              prefixMatch: [
                '${nameWebsiteReleaseContainer()}/runs/'
              ]
            }
            actions: {
              baseBlob: {
                delete: {
                  daysAfterModificationGreaterThan: 365
                }
              }
            }
          }
        }
      ]
    }
  }
}

// ------------------------------------------------------------------------------------------
// Outputs (the record fed-{slug}-{env})
// ------------------------------------------------------------------------------------------

@description('The repository\'s IDs the credentials name.')
output repositoryId int = repositoryId
output ownerId int = ownerId

@description('The credentials written, by name.')
output credentials string[] = [for c in credentials: nameGithubDeliveryCredential(environmentName, c.role)]

@description('A website: the live account whose records the lifecycle rule deletes; \'\' for an app.')
output recordsAccount string = websiteAccountName
