// Fictional Contoso instance on GitHub whose portal host hosts no app (ADR-0082, ADR-0084): platform identities bootstrap
// of the platform environment `platform`, in the role convention with the token `prod`, in a subscription shared with
// services that aren't SAF's (instance.yaml networkModes {}). As contoso-github-bootstrap-prod.bicepparam, but the
// provisioning identity gets no write right on the subscription: this deployment creates rg-contoso-platform-prod and
// rg-contoso-portal-prod with its Contributor and conditioned RBAC Administrator there, Reader and Platform Deployment
// Operator (contoso) at the subscription, and Managed Identity Operator on id-contoso-portal. Its identities group is
// rg-contoso-identities-platform-prod and its provisioning identity id-contoso-provisioning-platform-prod. The Entra
// records groups are those of the environments that host apps (and those that already exist), never one for `platform`
// (ADR-0084 section 8). Placeholder IDs only.
using '../bootstrap.bicep'

param prefix = 'contoso'
param environmentName = 'platform'
param environmentNaming = {
  convention: 'role'
  role: 'platform'
  token: 'prod'
}
param location = 'westeurope'
param instanceIdentities = true
param hostsApps = false
param entraEnvironments = [
  'nonprod'
  'prod'
]
param federation = {}
param instancePrincipals = {}
param github = {
  appsImported: true
}
param githubFederation = {
  issuer: 'https://token.actions.githubusercontent.com'
  organization: 'contoso'
  ownerId: '100000001'
  platformConfig: 'contoso-platform-config'
  platformConfigId: '200000002'
}
param managedBy = 'SAF'
param tags = {}
