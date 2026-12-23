// Platform identities bootstrap of ONE environment subscription (ADR-0031), subscription scope.
// Run by a HUMAN with Owner on that subscription, once per environment subscription: what-if
// first, then create (infra/README.md). No pipeline can run it: it creates the identities the
// pipelines log in with, and grants a constrained role-assignment right that only an Owner can
// grant.
//
// Creates:
//   identities RG       rg-{prefix}-identities-{env}
//   every subscription  provisioning identity id-{prefix}-provisioning-{env} with, at this
//                       subscription: Contributor, and Role Based Access Control Administrator
//                       with an ABAC condition that allows role assignment writes and deletes
//                       only for the platform's own roles (types.builtInRoles + the two
//                       delivery roles of roles.bicep), plus three roles limited to one
//                       principal each (ADR-0043: the platform pipeline deploys environment.bicep
//                       with this identity): Log Analytics Reader and Cost Management Reader
//                       (types.platformEnvironmentRoles) only to id-{prefix}-portal, Platform Job
//                       Secret Writer only to id-{prefix}-entra-provisioning, and Container
//                       Registry Repository Contributor (types.registryPurgeRole) only to itself
//                       (ADR-0059: landing zones give it that role on each build-environment
//                       registry, to purge old images). Never Owner, User Access Administrator,
//                       RBAC Administrator itself or Entra Deployment Operator.
//   portal-only host    (hostsApps = false, ADR-0082 section 2: networkModes {}, a subscription that may be shared)
//                       instead of both roles at the subscription: rg-{prefix}-platform-{env} and
//                       rg-{prefix}-portal-{env}, each with Contributor and the same conditioned RBAC
//                       Administrator (bootstrap-group.bicep); at the subscription Reader and the custom role
//                       Platform Deployment Operator ({prefix}) (deployments read, write, validate, whatIf,
//                       cancel, operation statuses; no delete; assignable only there); Managed Identity
//                       Operator on id-{prefix}-portal. DNS Zone Contributor on the portal's zone stays the
//                       DNS team's step, as for every environment.
//   portal host only    (instanceIdentities = true)
//                       - ADO automation identity id-{prefix}-ado-automation, Reader on the
//                         identities RG only
//                       - Entra provisioning identity id-{prefix}-entra-provisioning (ADR-0023,
//                         ADR-0033) and the empty resource groups its Graph Bicep deployments run
//                         in: the instance's rg-{prefix}-entra (entra-permissions, entra-portal-{env}
//                         and the app records deployed before ADR-0063) and one records group
//                         rg-{prefix}-entra-{env} per environment of entraEnvironments (ADR-0063:
//                         ARM keeps at most 800 deployments per resource group); custom role Entra
//                         Deployment Operator ({prefix}) (Microsoft.Resources/deployments/* and
//                         resource group read, assignable only at these groups), assigned to that
//                         identity at each of them and nowhere else. Not in the provisioning
//                         identity's role set: it can never assign it. Its Microsoft Graph
//                         application permissions are a separate step by the tenant's identity
//                         team (entra-permissions.bicep).
//                       - Portal runtime identity id-{prefix}-portal (ADR-0036), no role and no
//                         federated credential here: its one Azure role (Container Registry
//                         Repository Reader on the host environment's platform registry) is
//                         assigned by portal.bicep, its Azure DevOps Read on platform-config by
//                         `platform ado bootstrap`. Further roles arrive with the features that
//                         need them (US10.18), the OBO federated credential with the first OBO
//                         feature (ADR-0014).
//   GitHub, portal host (github set; ADR-0081 section 6, open question 9)
//                       - instead of the ADO automation identity: id-{prefix}-github-automation, the
//                         signer of the automation App's key (its federated credential comes with the
//                         provisioning workflow), no role here but its signer role
//                       - the App keys' Key Vault kv{prefix}gha{h6} in the identities RG (RBAC, purge
//                         protection, public network: GitHub-hosted runners have no fixed addresses); the
//                         platform administrator's standing Key Vault Crypto Officer on the identities RG
//                         imports and rotates the keys (ADR-0089), never a deployment
//                       - custom role GitHub App Key Signer ({prefix}): keys/read and keys/sign/action,
//                         nothing else, assignable only in the identities RG; once both Apps exist
//                         (github.appsImported) assigned at each key to its one signer: github-app-portal
//                         to the portal identity, github-app-automation to id-{prefix}-github-automation.
//                         Never in the provisioning identity's role set. The keys come from GitHub's
//                         answer, imported by a person (`instance.sh github-apps`), never by a deployment.
//   GitHub, every subscription (githubFederation set; ADR-0081 section 6, ADR-0090 section 4): three flexible
//                       federated credentials on the provisioning identity, github-platform-{env} (the platform
//                       workflow's deploy job, environment platform-{env}), github-platform-{env}-plan (its plan job,
//                       platform-{env}-plan) and github-provisioning-{env} (core's provisioning workflow, environment
//                       provisioning-{env}); in the portal host one more on id-{prefix}-github-automation,
//                       github-automation (core's provisioning workflow, environment github), and one on
//                       id-{prefix}-entra-provisioning for each environment that hosts apps (github.appEnvironments),
//                       github-entra-{env} (core's provisioning workflow, environment platform-entra-{env}; at most 20,
//                       an identity's limit): platform-config's
//                       repository and owner IDs, its environment, and core's workflow at any release tag of the
//                       instance's core (job_workflow_ref matches .../saf-platform.yml@refs/tags/v* or
//                       .../saf-provisioning.yml@refs/tags/v*), whose tags a ruleset keeps from being moved or deleted.
//                       A core upgrade changes no credential. Written one at a time per identity (@batchSize(1)).
//                       Never one Entra credential for every platform-entra-* environment: an environment nobody
//                       reviewed could get a token (ADR-0090 section 4).
//   with federation     federated credentials named like their service connection
//                       (sc-platform-provisioning-{env}, sc-platform-ado, sc-platform-entra)
//   no lock             the identities RG carries no management lock (ADR-0089, amending ADR-0031): who may
//                       write there follows the subscription's roles, which the instance manages.
//                       instance.sh bootstrap --apply removes the ReadOnly lock lock-{prefix}-identities-readonly
//                       of a bootstrap before ADR-0089, and nothing puts it back.
//
// Two passes:
//   1. federation = {}: identities and roles. Their client IDs go into the platform service
//      connections (`platform ado bootstrap apply --phase connections`), which return issuer and
//      subject.
//   2. federation with issuer/subject (provisioning; in the portal host subscription also
//      adoAutomation and entra): the federated credentials.
// Any later re-run (e.g. a core version that adds an identity, such as id-{prefix}-portal) is the
// same: run with the current federation.
// Verify in sandbox: ENT-11 (Entra Deployment Operator is enough for the Graph Bicep deployments).
// A re-run that adds the environments' groups widens the role's assignable scopes, assigns it at each
// new group in the same deployment and keeps its assignment on rg-{prefix}-entra; it succeeded on the
// first create in the sandbox (ENT-14, 2026-11-16).
// A role definition at subscription scope with only a resource group as assignable scope, assigned
// in the same deployment, worked on the first create in the sandbox (2026-10-29); if replication
// ever delays it (RoleDefinitionDoesNotExist), run the deployment again.

targetScope = 'subscription'

import {
  customRoleDefinitionGuid as nameCustomRoleDefinitionGuid
  entraDeploymentOperatorRoleName as nameEntraDeploymentOperatorRoleName
  entraEnvironmentResourceGroup as nameEntraEnvironmentResourceGroup
  entraResourceGroup as nameEntraResourceGroup
  environmentGithubAppKeysVault as nameEnvironmentGithubAppKeysVault
  environmentIdentitiesResourceGroup as nameEnvironmentIdentitiesResourceGroup
  environmentNaming as environmentNamingType
  environmentProvisioningIdentity as nameEnvironmentProvisioningIdentity
  environmentResourceGroup as nameEnvironmentResourceGroup
  githubAppKey as nameGithubAppKey
  githubAppKeySignerRoleGuid as nameGithubAppKeySignerRoleGuid
  githubAppKeySignerRoleName as nameGithubAppKeySignerRoleName
  githubAutomationCredential as nameGithubAutomationCredential
  githubAutomationEnvironment as nameGithubAutomationEnvironment
  githubAutomationIdentity as nameGithubAutomationIdentity
  githubEntraCredential as nameGithubEntraCredential
  githubEntraEnvironment as nameGithubEntraEnvironment
  githubPlatformCredential as nameGithubPlatformCredential
  githubPlatformEnvironment as nameGithubPlatformEnvironment
  githubPlatformPlanCredential as nameGithubPlatformPlanCredential
  githubPlatformPlanEnvironment as nameGithubPlatformPlanEnvironment
  githubPlatformWorkflow as nameGithubPlatformWorkflow
  githubProvisioningCredential as nameGithubProvisioningCredential
  githubProvisioningEnvironment as nameGithubProvisioningEnvironment
  githubProvisioningWorkflow as nameGithubProvisioningWorkflow
  instanceIdentity as nameInstanceIdentity
  instanceServiceConnection as nameInstanceServiceConnection
  platformDeploymentOperatorRoleGuid as namePlatformDeploymentOperatorRoleGuid
  platformDeploymentOperatorRoleName as namePlatformDeploymentOperatorRoleName
  portalResourceGroup as namePortalResourceGroup
  provisioningServiceConnection as nameProvisioningServiceConnection
} from '../modules/naming/naming.bicep'
import {
  builtInRoles
  platformEnvironmentRoles
  registryPurgeRole
} from '../modules/types.bicep'

// ------------------------------------------------------------------------------------------
// Parameters (no defaults: a missing value fails loudly)
// ------------------------------------------------------------------------------------------

@description('Instance prefix (naming.prefix).')
@minLength(2)
@maxLength(8)
param prefix string

@description('environments[].name of the environment this subscription hosts: its logical name (GitHub environments, federated credentials, the tag Environment).')
@minLength(2)
@maxLength(8)
param environmentName string

@description('The environment\'s naming input (ADR-0084): the identities group, the provisioning identity, the App keys vault and a portal-only host\'s platform group follow it; a portal-only host\'s portal group takes its token.')
param environmentNaming environmentNamingType

@description('Azure region of the identities RG and identities: environments[].region, else defaultRegion.')
param location string

@description('true only in the portal host environment\'s subscription: also creates the instance identities (id-{prefix}-ado-automation, id-{prefix}-entra-provisioning, id-{prefix}-portal), rg-{prefix}-entra and the Entra records groups of entraEnvironments.')
param instanceIdentities bool

@description('false only in a portal-only host (instance.yaml networkModes {}, ADR-0082 section 2), whose subscription may be shared with services that aren\'t SAF\'s: the provisioning identity gets no write right on the subscription. This deployment then creates rg-{prefix}-platform-{env} and rg-{prefix}-portal-{env} and assigns Contributor and the conditioned RBAC Administrator there, Reader and Platform Deployment Operator ({prefix}) at the subscription, and Managed Identity Operator on id-{prefix}-portal; DNS Zone Contributor on the portal\'s zone stays the DNS team\'s step, as for every environment. true in every environment that hosts apps: both roles at the subscription (ADR-0031).')
param hostsApps bool

@description('environments[].name of every environment of the instance that hosts apps, plus every records group that already exists in the portal host subscription (instance.sh reads them, ADR-0084 section 8), with instanceIdentities: one Entra records group rg-{prefix}-entra-{env} each, where the stage entra deploys entra-{slug}-{env} (ADR-0063); it must include environmentName when that environment hosts apps, and never the platform environment, which has none. [] outside the portal host subscription. A new environment needs a re-run of this bootstrap in the portal host subscription; the list never shrinks.')
param entraEnvironments string[]

@description('Issuer and subject of the platform service connections, read back from Azure DevOps (pass 2). {} on pass 1. adoAutomation and entra only with instanceIdentities.')
param federation {
  provisioning: federationConfig?
  adoAutomation: federationConfig?
  entra: federationConfig?
}

@description('Principal (object) IDs of the two instance identities whose platform roles carry a principal limit (ADR-0043): id-{prefix}-portal (Log Analytics Reader, Cost Management Reader) and id-{prefix}-entra-provisioning (Platform Job Secret Writer). Outside the portal host subscription: the host bootstrap outputs portalIdentity.principalId and entraProvisioningIdentity.principalId. In the portal host subscription (instanceIdentities = true) pass {}: this deployment creates both identities and uses their principals.')
param instancePrincipals {
  portal: string?
  entraProvisioning: string?
}

@description('An instance on GitHub (instance.yaml scm.provider github, ADR-0081 section 6), in the portal host subscription only: appsImported = both GitHub Apps exist (instance.yaml scm.github.apps), so their keys are in the App keys vault and get their signers; appEnvironments = environments[].name of every environment of the instance that hosts apps (never one that only has a records group left), each of which gets the Entra provisioning identity\'s federated credential github-entra-{env} once githubFederation is set (ADR-0090 section 4). null for an Azure DevOps instance and outside the portal host.')
param github {
  appsImported: bool
  appEnvironments: string[]
}?

@description('A GitHub instance, in every environment subscription (ADR-0081 section 6, ADR-0090 section 4): the OIDC issuer of its host\'s Actions, the organisation (name and ID) and platform-config (name and ID), whose platform and provisioning workflows may sign in as this environment\'s provisioning identity, and in the portal host the provisioning workflow as id-{prefix}-github-automation and, in platform-entra-{env} of each environment of github.appEnvironments, as id-{prefix}-entra-provisioning. Read from GitHub by instance.sh bootstrap once platform-config exists. null for an Azure DevOps instance.')
param githubFederation githubFederationConfig?

@description('Value of the ManagedBy tag (e.g. the instance productName).')
param managedBy string

@description('Additional tags for every resource (e.g. CostCenter).')
param tags object

@description('Issuer and subject of a workload identity federation (an Azure DevOps service connection).')
type federationConfig = {
  issuer: string
  subject: string
}

@description('What a GitHub instance\'s federated credentials name (githubFederation).')
type githubFederationConfig = {
  issuer: string
  organization: string
  ownerId: string
  platformConfig: string
  platformConfigId: string
}

// ------------------------------------------------------------------------------------------
// Derived values and input validation
// ------------------------------------------------------------------------------------------

var federations = filter([federation.?provisioning, federation.?adoAutomation, federation.?entra], f => f != null)
// The environments that host apps, each with the Entra provisioning identity's credential on GitHub (ADR-0090 section 4).
var githubAppEnvironments = github.?appEnvironments ?? []

func isGuid(value string) bool =>
  length(value) == 36 && empty(filter(
    range(0, min(length(value), 36)),
    i => contains([8, 13, 18, 23], i) ? substring(toLower(value), i, 1) != '-' : !contains('0123456789abcdef', substring(toLower(value), i, 1))
  ))

func isDigits(value string) bool =>
  !empty(value) && length(value) <= 20 && empty(filter(range(0, min(length(value), 20)), i => !contains('0123456789', substring(value, i, 1))))

// ADR-0081 section 6: a flexible federated credential's claims. GitHub's immutable subject names the owner and the
// repository by ID (repositories created after 2026-07-15, GH-1), and the expression names both IDs again as the
// immutable claims Entra requires; job_workflow_ref takes any release tag of the instance's core.
func githubPlatformExpression(org string, ownerId string, repo string, repoId string, environment string, workflow string) string =>
  'claims[\'sub\'] eq \'repo:${org}@${ownerId}/${repo}@${repoId}:environment:${environment}\' and claims[\'job_workflow_ref\'] matches \'${workflow}@refs/tags/v*\' and claims[\'repository_id\'] eq \'${repoId}\' and claims[\'repository_owner_id\'] eq \'${ownerId}\''

var inputErrors = filter(
  [
    federation.?adoAutomation != null && !instanceIdentities
      ? 'federation.adoAutomation needs instanceIdentities = true (the ADO automation identity exists only in the portal host environment\'s subscription).'
      : ''
    federation.?entra != null && !instanceIdentities
      ? 'federation.entra needs instanceIdentities = true (the Entra provisioning identity exists only in the portal host environment\'s subscription).'
      : ''
    length(filter(federations, f => !startsWith(f!.issuer, 'https://'))) > 0
      ? 'federation issuers must be https:// URLs.'
      : ''
    length(filter(federations, f => empty(trim(f!.subject)))) > 0 ? 'federation subjects must not be empty.' : ''
    instanceIdentities && (instancePrincipals.?portal != null || instancePrincipals.?entraProvisioning != null)
      ? 'instancePrincipals must be {} in the portal host subscription (instanceIdentities = true): this deployment creates id-{prefix}-portal and id-{prefix}-entra-provisioning and uses their principals.'
      : ''
    !instanceIdentities && (!isGuid(instancePrincipals.?portal ?? '') || !isGuid(instancePrincipals.?entraProvisioning ?? ''))
      ? 'instancePrincipals needs portal and entraProvisioning as GUIDs outside the portal host subscription: the host bootstrap outputs portalIdentity.principalId and entraProvisioningIdentity.principalId.'
      : ''
    instanceIdentities && hostsApps && !contains(entraEnvironments, environmentName)
      ? 'entraEnvironments must list every environment that hosts apps in the portal host subscription (instanceIdentities = true), environmentName included: each gets its Entra records group rg-{prefix}-entra-{env} (ADR-0063, ADR-0084 section 8).'
      : ''
    !hostsApps && contains(entraEnvironments, environmentName)
      ? 'entraEnvironments never lists the platform environment (a portal-only host): it hosts no app, so it has no Entra records group (ADR-0084 section 8).'
      : ''
    environmentNaming.convention == 'legacy' && environmentNaming.token != environmentName
      ? 'environmentNaming: a legacy environment\'s token is its name "${environmentName}", not "${environmentNaming.token}" (ADR-0084 section 2).'
      : ''
    environmentNaming.role == 'platform' && hostsApps
      ? 'environmentNaming.role platform is the platform environment, which hosts no app (ADR-0084 section 3).'
      : ''
    environmentNaming.convention == 'role' && environmentNaming.role == 'apps' && !hostsApps
      ? 'An environment that hosts no app is the platform environment: environmentNaming.role must be platform (ADR-0084 section 3).'
      : ''
    !instanceIdentities && !empty(entraEnvironments)
      ? 'entraEnvironments must be [] outside the portal host subscription: the Entra records groups live in the portal host environment\'s subscription (ADR-0063).'
      : ''
    length(union(entraEnvironments, [])) != length(entraEnvironments) ? 'entraEnvironments lists an environment twice.' : ''
    github != null && !instanceIdentities
      ? 'github needs instanceIdentities = true: the App keys vault and its signers live in the portal host environment\'s subscription (ADR-0081).'
      : ''
    github != null && federation.?adoAutomation != null
      ? 'federation.adoAutomation is for an Azure DevOps instance: a GitHub instance has no ADO automation identity (ADR-0081).'
      : ''
    githubFederation != null && federation.?provisioning != null
      ? 'githubFederation and federation.provisioning exclude each other: an instance is on GitHub or on Azure DevOps (ADR-0081).'
      : ''
    githubFederation != null && federation.?entra != null
      ? 'githubFederation and federation.entra exclude each other: on GitHub the Entra provisioning identity signs in only through its credentials github-entra-{env} (ADR-0090 section 4).'
      : ''
    length(filter(githubAppEnvironments, env => !contains(entraEnvironments, env))) > 0
      ? 'github.appEnvironments lists ${join(filter(githubAppEnvironments, env => !contains(entraEnvironments, env)), ', ')}, which entraEnvironments doesn\'t: every environment that hosts apps has its Entra records group (ADR-0063).'
      : ''
    length(union(githubAppEnvironments, [])) != length(githubAppEnvironments) ? 'github.appEnvironments lists an environment twice.' : ''
    length(githubAppEnvironments) > 20
      ? 'github.appEnvironments lists ${length(githubAppEnvironments)} environments: the Entra provisioning identity takes one federated credential for each, and an identity holds at most 20 (ADR-0090 section 4; platform validate instance refuses a 21st environment that hosts apps on GitHub).'
      : ''
    github != null && hostsApps != contains(githubAppEnvironments, environmentName)
      ? 'github.appEnvironments must list environmentName exactly when this environment hosts apps (hostsApps): it lists every environment of the instance that hosts apps (ADR-0090 section 4).'
      : ''
    githubFederation != null && (!isDigits(githubFederation.?ownerId ?? '') || !isDigits(githubFederation.?platformConfigId ?? ''))
      ? 'githubFederation.ownerId and platformConfigId are GitHub\'s numeric IDs (the organisation\'s and platform-config\'s).'
      : ''
    githubFederation != null && !startsWith(githubFederation.?issuer ?? '', 'https://')
      ? 'githubFederation.issuer must be an https:// URL (GitHub Actions\' OIDC issuer).'
      : ''
    !hostsApps && !instanceIdentities
      ? 'hostsApps false needs instanceIdentities = true: only the portal\'s host may host no app (ADR-0082).'
      : ''
  ],
  message => !empty(message)
)

var identitiesRgName = empty(inputErrors)
  ? nameEnvironmentIdentitiesResourceGroup(prefix, environmentNaming)
  : fail('bootstrap.bicep: ${join(inputErrors, ' ')}')

var provisioningIdentityName = nameEnvironmentProvisioningIdentity(prefix, environmentNaming)
var adoAutomationIdentityName = nameInstanceIdentity(prefix, 'ado-automation')
// ADR-0081 section 6: a GitHub instance's App keys, their vault and signers, in the portal host only.
var hasGithub = instanceIdentities && github != null
var hasAdoAutomation = instanceIdentities && github == null
var githubAutomationIdentityName = nameGithubAutomationIdentity(prefix)
var githubAppKeysVaultName = nameEnvironmentGithubAppKeysVault(prefix, environmentNaming, subscription().subscriptionId)
// Each credential names platform-config's environment it signs in from and core's workflow (ADR-0090 section 4).
var githubPlatformWorkflowRef = nameGithubPlatformWorkflow(githubFederation.?organization ?? '', prefix)
var githubProvisioningWorkflowRef = nameGithubProvisioningWorkflow(githubFederation.?organization ?? '', prefix)
func githubCredential(federation githubFederationConfig, name string, environment string, workflow string) object => {
  name: name
  issuer: federation.issuer
  expression: githubPlatformExpression(
    federation.organization,
    federation.ownerId,
    federation.platformConfig,
    federation.platformConfigId,
    environment,
    workflow
  )
}
var githubCredentials = githubFederation == null
  ? []
  : [
      githubCredential(githubFederation!, nameGithubPlatformCredential(environmentName), nameGithubPlatformEnvironment(environmentName), githubPlatformWorkflowRef)
      githubCredential(githubFederation!, nameGithubPlatformPlanCredential(environmentName), nameGithubPlatformPlanEnvironment(environmentName), githubPlatformWorkflowRef)
      githubCredential(githubFederation!, nameGithubProvisioningCredential(environmentName), nameGithubProvisioningEnvironment(environmentName), githubProvisioningWorkflowRef)
    ]
// The automation App's signer, in the portal host only: the provisioning jobs that call GitHub sign in from github.
var githubAutomationCredentials = githubFederation == null || !hasGithub
  ? []
  : [
      githubCredential(githubFederation!, nameGithubAutomationCredential(), nameGithubAutomationEnvironment(), githubProvisioningWorkflowRef)
    ]
// The Entra provisioning identity, in the portal host only: the provisioning workflow's Entra job of each environment that
// hosts apps signs in from that environment's platform-entra-{env}, one credential each (ADR-0090 section 4).
var githubEntraCredentials = githubFederation == null || !hasGithub
  ? []
  : map(
      githubAppEnvironments,
      env => githubCredential(githubFederation!, nameGithubEntraCredential(env), nameGithubEntraEnvironment(env), githubProvisioningWorkflowRef)
    )
var entraProvisioningIdentityName = nameInstanceIdentity(prefix, 'entra-provisioning')
var portalIdentityName = nameInstanceIdentity(prefix, 'portal')
var entraRgName = nameEntraResourceGroup(prefix)
// ADR-0063: one Entra records group per environment, in this (the portal host) subscription.
var entraEnvironmentRgNames = map(entraEnvironments, env => nameEntraEnvironmentResourceGroup(prefix, env))
var entraEnvironmentRgIds = map(entraEnvironmentRgNames, name => subscriptionResourceId('Microsoft.Resources/resourceGroups', name))
// ADR-0082 section 2: the only groups a portal-only host's provisioning identity may write, created here.
var hostRgs = hostsApps
  ? []
  : [
      { part: 'platform', name: nameEnvironmentResourceGroup(prefix, environmentNaming) }
      { part: 'portal', name: namePortalResourceGroup(prefix, environmentNaming.token) }
    ]
var provisioningIdentityId = resourceId(
  subscription().subscriptionId,
  identitiesRgName,
  'Microsoft.ManagedIdentity/userAssignedIdentities',
  provisioningIdentityName
)
var entraProvisioningIdentityId = resourceId(
  subscription().subscriptionId,
  identitiesRgName,
  'Microsoft.ManagedIdentity/userAssignedIdentities',
  entraProvisioningIdentityName
)

var commonTags = union(tags, {
  Environment: environmentName
  ManagedBy: managedBy
})

// The platform's role set: the ONLY roles the provisioning identity may assign or remove.
// Single source: types.builtInRoles plus the two delivery custom roles (GUIDs as in roles.bicep
// and landing-zone.bicep), for any principal; plus the limited roles below, each for one
// principal only (ADR-0043). Anything else a template assigns fails at deployment (check-infra.py
// asserts every role an infra/app or infra/platform template assigns is in this set).
// Deliberately NOT in this set: Entra Deployment Operator and GitHub App Key Signer (only bootstrap.bicep assigns them).
var platformRoleGuids = concat(map(items(builtInRoles), role => role.value), [
  nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'app-deployer')
  nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'app-environment-joiner')
])
var platformRoleGuidList = join(platformRoleGuids, ', ')

// Limited roles (ADR-0043), assigned by environment.bicep: the portal's two readers only to the
// portal identity, Platform Job Secret Writer (ADR-0035, on each kvset job) only to the Entra
// provisioning identity. In the portal host subscription this deployment creates both identities
// (module outputs, known at deployment time); elsewhere they come from instancePrincipals.
var portalRoleGuidList = join([platformEnvironmentRoles.logAnalyticsReader, platformEnvironmentRoles.costManagementReader], ', ')
var jobSecretWriterRoleGuid = nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'platform-job-secret-writer')
var portalPrincipal = instanceIdentities ? identities.outputs.?portalPrincipalId ?? '' : instancePrincipals.?portal ?? ''
var entraPrincipal = instanceIdentities
  ? identities.outputs.?entraProvisioningPrincipalId ?? ''
  : instancePrincipals.?entraProvisioning ?? ''
// ADR-0059: the registry purge role, for the provisioning identity itself only (landing zones assign it
// to their deployer on the app's build-environment registry), never to a delivery or any other identity.
var provisioningPrincipal = identities.outputs.provisioningPrincipalId

// "Constrain roles" and "Constrain roles and principals" (Microsoft Learn,
// delegate-role-assignments-examples): writes are checked on the requested role and principal
// (@Request), deletes on the existing assignment's (@Resource). One clause per action: another
// action, or a platform role, or a limited role for its one principal.
// Verify in sandbox: PLAT-5 (the combined clauses are accepted; a limited role for any other
// principal is refused), REG-1 (the registry purge role for the identity itself).
var rbacWriteClause = '(!(ActionMatches{\'Microsoft.Authorization/roleAssignments/write\'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${platformRoleGuidList}}) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${portalRoleGuidList}} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${portalPrincipal}}) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${jobSecretWriterRoleGuid}} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${entraPrincipal}}) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${registryPurgeRole}} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${provisioningPrincipal}})'
var rbacDeleteClause = '(!(ActionMatches{\'Microsoft.Authorization/roleAssignments/delete\'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${platformRoleGuidList}}) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${portalRoleGuidList}} AND @Resource[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${portalPrincipal}}) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${jobSecretWriterRoleGuid}} AND @Resource[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${entraPrincipal}}) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${registryPurgeRole}} AND @Resource[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${provisioningPrincipal}})'
var rbacAdministratorCondition = '(${rbacWriteClause}) AND (${rbacDeleteClause})'

var contributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', builtInRoles.contributor)
var readerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', builtInRoles.reader)
// Role Based Access Control Administrator (built-in). Deliberately NOT in types.builtInRoles:
// that list is the set the provisioning identity may assign, and it must never assign this role.
var rbacAdministratorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'f58310d9-a9f6-439a-9e8d-f62e7b41a168'
)

// Entra Deployment Operator: exactly what a Graph Bicep deployment and its record need, nothing
// else (asserted in infra/tests/check-infra.py).
var entraDeploymentOperatorActions = [
  'Microsoft.Resources/deployments/*'
  'Microsoft.Resources/subscriptions/resourceGroups/read'
]

// Platform Deployment Operator (ADR-0082 section 2): a portal-only host's subscription-scope deployments
// (environment.bicep, portal.bicep), nothing else; no delete (asserted in infra/tests/check-infra.py). ARM
// authorizes every resource of a deployment against the identity, so these write only into its two groups.
var platformDeploymentOperatorActions = [
  'Microsoft.Resources/deployments/read'
  'Microsoft.Resources/deployments/write'
  'Microsoft.Resources/deployments/validate/action'
  'Microsoft.Resources/deployments/whatIf/action'
  'Microsoft.Resources/deployments/cancel/action'
  'Microsoft.Resources/deployments/operationstatuses/read'
]

// GitHub App Key Signer (ADR-0081 open question 9): read one key and sign with it, nothing else; not
// Key Vault Crypto User, which also updates (disables, re-tags) and backs up the key (asserted in
// infra/tests/check-infra.py).
var githubAppKeySignerDataActions = [
  'Microsoft.KeyVault/vaults/keys/read'
  'Microsoft.KeyVault/vaults/keys/sign/action'
]

// ------------------------------------------------------------------------------------------
// Resources
// ------------------------------------------------------------------------------------------

resource identitiesRg 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: identitiesRgName
  location: location
  tags: commonTags
}

// Defined before the identities module, which assigns it: a role definition lives at the subscription, with
// the identities group as its only assignable scope.
resource githubAppKeySigner 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (hasGithub) {
  name: nameGithubAppKeySignerRoleGuid(tenant().tenantId, prefix)
  properties: {
    roleName: nameGithubAppKeySignerRoleName(prefix)
    description: 'Read one GitHub App key of the instance and sign with it (the App\'s JWT), nothing else: assigned at each key of ${githubAppKeysVaultName} to its one signer (ADR-0081). Assignable only in ${identitiesRgName}.'
    type: 'CustomRole'
    permissions: [
      {
        actions: []
        notActions: []
        dataActions: githubAppKeySignerDataActions
        notDataActions: []
      }
    ]
    assignableScopes: [
      identitiesRg.id
    ]
  }
}

module identities 'bootstrap-identities.bicep' = {
  scope: identitiesRg
  // The signer role exists before the module assigns it at the App keys.
  dependsOn: [
    githubAppKeySigner
  ]
  params: {
    location: location
    provisioning: {
      identityName: provisioningIdentityName
      federatedCredentialName: nameProvisioningServiceConnection(environmentName)
      federation: federation.?provisioning
    }
    provisioningGithub: githubCredentials
    adoAutomation: hasAdoAutomation
      ? {
          identityName: adoAutomationIdentityName
          federatedCredentialName: nameInstanceServiceConnection('ado')
          federation: federation.?adoAutomation
        }
      : null
    entraProvisioning: instanceIdentities
      ? {
          identityName: entraProvisioningIdentityName
          federatedCredentialName: nameInstanceServiceConnection('entra')
          federation: federation.?entra
        }
      : null
    entraProvisioningGithub: githubEntraCredentials
    // No federated credential here (ADR-0036); on GitHub its one role here is the signer of its App's key.
    portalIdentityName: instanceIdentities ? portalIdentityName : null
    githubAutomationIdentityName: hasGithub ? githubAutomationIdentityName : null
    githubAutomation: githubAutomationCredentials
    githubAppKeys: hasGithub
      ? {
          vaultName: githubAppKeysVaultName
          automationKeyName: nameGithubAppKey('automation')
          portalKeyName: nameGithubAppKey('portal')
          signerRoleGuid: nameGithubAppKeySignerRoleGuid(tenant().tenantId, prefix)
          appsImported: github.?appsImported ?? false
        }
      : null
    readerRoleGuid: builtInRoles.reader
    // ADR-0082 section 2: a portal-only host's provisioning identity has no Contributor on the subscription.
    portalIdentityOperatorRoleGuid: hostsApps ? null : builtInRoles.managedIdentityOperator
    tags: commonTags
  }
}

resource provisioningContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hostsApps) {
  name: guid(subscription().id, provisioningIdentityId, contributorRoleId)
  properties: {
    principalId: identities.outputs.provisioningPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: contributorRoleId
    description: 'Azure provisioning identity of ${environmentName}: platform environment, landing zones and releases in this subscription (ADR-0031). Cannot delete locks.'
  }
}

resource provisioningRbacAdministrator 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (hostsApps) {
  name: guid(subscription().id, provisioningIdentityId, rbacAdministratorRoleId)
  properties: {
    principalId: identities.outputs.provisioningPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: rbacAdministratorRoleId
    description: 'Azure provisioning identity of ${environmentName}: assign and remove the platform\'s own roles only, the portal readers, Platform Job Secret Writer and the registry purge role for their one principal only (ABAC condition, ADR-0031, ADR-0043, ADR-0059). Never Owner, User Access Administrator or RBAC Administrator.'
    condition: rbacAdministratorCondition
    conditionVersion: '2.0'
  }
}

// ------------------------------------------------------------------------------------------
// A portal-only host (hostsApps false, ADR-0082 section 2): no write right on the subscription,
// which may be shared with services that aren't SAF's
// ------------------------------------------------------------------------------------------

// environment.bicep and portal.bicep still declare both groups, with the same name, location and tags (a
// re-run here drops tags they add); Contributor on a group covers that group's own update. The portal's DNS records
// need DNS Zone Contributor on its zone: the DNS team's grant (onboarding step B14), as for every environment.
// Verify in sandbox: HOST-1 (the platform pipeline deploys both templates with these rights), HOST-2 (it can
// write nothing else in the subscription).
resource hostResourceGroups 'Microsoft.Resources/resourceGroups@2025-04-01' = [
  for g in hostRgs: {
    name: g.name
    location: location
    tags: commonTags
  }
]

module hostGroupRoles 'bootstrap-group.bicep' = [
  for (g, i) in hostRgs: {
    name: 'bootstrap-provisioning-${g.part}'
    scope: hostResourceGroups[i]
    params: {
      principalId: identities.outputs.provisioningPrincipalId
      principalResourceId: provisioningIdentityId
      environmentName: environmentName
      roleDefinitionIds: {
        contributor: contributorRoleId
        rbacAdministrator: rbacAdministratorRoleId
      }
      rbacAdministratorCondition: rbacAdministratorCondition
    }
  }
]

// The plan's reads: role definitions, resource groups, the deployment records, the Entra records groups.
resource provisioningReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!hostsApps) {
  name: guid(subscription().id, provisioningIdentityId, readerRoleId)
  properties: {
    principalId: identities.outputs.provisioningPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: readerRoleId
    description: 'Azure provisioning identity of ${environmentName}, a portal-only host: the platform pipeline\'s reads only; it writes only in its two resource groups (ADR-0082).'
  }
}

resource platformDeploymentOperator 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (!hostsApps) {
  name: namePlatformDeploymentOperatorRoleGuid(tenant().tenantId, prefix)
  properties: {
    roleName: namePlatformDeploymentOperatorRoleName(prefix)
    description: 'Provisioning identity of a portal-only host: subscription-scope deployments of environment.bicep and portal.bicep, no delete; their resources need the identity\'s own rights in ${join(map(hostRgs, g => g.name), ' and ')} (ADR-0082). Assignable only at this subscription.'
    type: 'CustomRole'
    permissions: [
      {
        actions: platformDeploymentOperatorActions
        notActions: []
        dataActions: []
        notDataActions: []
      }
    ]
    assignableScopes: [
      subscription().id
    ]
  }
}

resource provisioningDeploymentOperator 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!hostsApps) {
  name: guid(subscription().id, provisioningIdentityId, platformDeploymentOperator.id)
  properties: {
    principalId: identities.outputs.provisioningPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: platformDeploymentOperator.id
    description: 'Azure provisioning identity of ${environmentName}, a portal-only host: the platform pipeline\'s subscription-scope deployments, no delete (ADR-0082).'
  }
}

// ------------------------------------------------------------------------------------------
// Entra deployments (portal host only, ADR-0033, ADR-0063): empty resource groups (the instance's
// and one per environment), a custom role assignable only there, assigned only to the Entra
// provisioning identity, at each of them
// ------------------------------------------------------------------------------------------

resource entraRg 'Microsoft.Resources/resourceGroups@2025-04-01' = if (instanceIdentities) {
  name: entraRgName
  location: location
  tags: commonTags
}

// The records of one environment's app registrations (ADR-0063): ARM keeps at most 800 deployments
// per resource group, and rg-{prefix}-entra held one per app and environment.
resource entraEnvironmentRgs 'Microsoft.Resources/resourceGroups@2025-04-01' = [
  for (env, i) in entraEnvironments: if (instanceIdentities) {
    name: entraEnvironmentRgNames[i]
    location: location
    tags: union(commonTags, {
      Environment: env
    })
  }
]

resource entraDeploymentOperator 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (instanceIdentities) {
  name: nameCustomRoleDefinitionGuid(tenant().tenantId, prefix, 'entra-deployment-operator')
  // The environments' groups must exist before they can be assignable scopes.
  dependsOn: [
    entraEnvironmentRgs
  ]
  properties: {
    roleName: nameEntraDeploymentOperatorRoleName(prefix)
    description: 'Entra provisioning identity: ARM deployments of the Entra app registrations (Graph Bicep) in ${entraRgName} and the environments\' Entra records groups ${join(entraEnvironmentRgNames, ', ')} only. Assignable only there (ADR-0033, ADR-0063).'
    type: 'CustomRole'
    permissions: [
      {
        actions: entraDeploymentOperatorActions
        notActions: []
        dataActions: []
        notDataActions: []
      }
    ]
    assignableScopes: concat([entraRg.id], entraEnvironmentRgIds)
  }
}

module entraRoles 'bootstrap-entra.bicep' = if (instanceIdentities) {
  scope: entraRg
  params: {
    principalId: identities.outputs.?entraProvisioningPrincipalId ?? ''
    principalResourceId: entraProvisioningIdentityId
    roleDefinitionId: entraDeploymentOperator.id
  }
}

// The same role at each environment's records group (ADR-0063). The nested deployment's name never
// starts with entra-, so the plan never reads it as an app's record entra-{slug}-{env}.
module entraEnvironmentRoles 'bootstrap-entra.bicep' = [
  for (env, i) in entraEnvironments: if (instanceIdentities) {
    name: 'bootstrap-entra-operator-${env}'
    scope: entraEnvironmentRgs[i]
    params: {
      principalId: identities.outputs.?entraProvisioningPrincipalId ?? ''
      principalResourceId: entraProvisioningIdentityId
      roleDefinitionId: entraDeploymentOperator.id
    }
  }
]

// ------------------------------------------------------------------------------------------
// Outputs: client IDs go into the platform service connections (platform ado bootstrap)
// ------------------------------------------------------------------------------------------

@description('Platform identity: name, client ID (service connection) and principal (object) ID.')
type identityInfo = {
  name: string
  clientId: string
  principalId: string
}

output identitiesResourceGroup string = identitiesRg.name

output provisioningIdentity identityInfo = {
  name: provisioningIdentityName
  clientId: identities.outputs.provisioningClientId
  principalId: identities.outputs.provisioningPrincipalId
}

@description('Null unless instanceIdentities on an Azure DevOps instance.')
output adoAutomationIdentity identityInfo? = hasAdoAutomation
  ? {
      name: adoAutomationIdentityName
      clientId: identities.outputs.?adoAutomationClientId ?? ''
      principalId: identities.outputs.?adoAutomationPrincipalId ?? ''
    }
  : null

@description('Null unless instanceIdentities. Its principalId is the input of entra-permissions.bicep (Microsoft Graph application permissions, granted by the identity team).')
output entraProvisioningIdentity identityInfo? = instanceIdentities
  ? {
      name: entraProvisioningIdentityName
      clientId: identities.outputs.?entraProvisioningClientId ?? ''
      principalId: identities.outputs.?entraProvisioningPrincipalId ?? ''
    }
  : null

@description('Null unless instanceIdentities. The portal runtime identity (portal.bicep, ADR-0036): an organisation administrator adds it to Azure DevOps by this principal before `platform ado bootstrap` grants it Read on platform-config.')
output portalIdentity identityInfo? = instanceIdentities
  ? {
      name: portalIdentityName
      clientId: identities.outputs.?portalClientId ?? ''
      principalId: identities.outputs.?portalPrincipalId ?? ''
    }
  : null

@description('Null unless a GitHub instance\'s portal host (ADR-0081 section 6): the signer of the automation App\'s key.')
output githubAutomationIdentity identityInfo? = hasGithub
  ? {
      name: githubAutomationIdentityName
      clientId: identities.outputs.?githubAutomationClientId ?? ''
      principalId: identities.outputs.?githubAutomationPrincipalId ?? ''
    }
  : null

@description('Null unless a GitHub instance\'s portal host: the App keys\' vault (`platform github apps create --vault-uri`), and whether both keys have their signers.')
output githubAppKeys object? = hasGithub
  ? {
      vaultName: githubAppKeysVaultName
      vaultUri: identities.outputs.?githubAppKeysVaultUri ?? ''
      signers: github.?appsImported ?? false
    }
  : null

@description('The federated credentials this deployment wrote for core\'s GitHub workflows, by name (ADR-0081 section 6, ADR-0090 section 4): the provisioning identity\'s, and in the portal host id-{prefix}-github-automation\'s and id-{prefix}-entra-provisioning\'s (github-entra-{env}); [] without githubFederation. platform instance status reads them (step B45).')
output githubFederatedCredentials string[] = map(concat(githubCredentials, githubAutomationCredentials, githubEntraCredentials), c => c.name)

@description('The instance\'s resource group of Entra deployments (entra-permissions, entra-portal-{env}, the app records deployed before ADR-0063); null unless instanceIdentities.')
output entraResourceGroup string? = instanceIdentities ? entraRgName : null

@description('The Entra records group of each environment, { <env>: rg-{prefix}-entra-{env} } (ADR-0063); null unless instanceIdentities.')
output entraEnvironmentResourceGroups object? = instanceIdentities
  ? toObject(range(0, length(entraEnvironments)), i => entraEnvironments[i], i => entraEnvironmentRgNames[i])
  : null

output tenantId string = tenant().tenantId
output subscriptionId string = subscription().subscriptionId
