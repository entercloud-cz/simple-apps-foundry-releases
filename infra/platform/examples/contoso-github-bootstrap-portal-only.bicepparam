// Fictional Contoso instance on GitHub whose portal host hosts no app (ADR-0082): platform identities bootstrap of
// the `prod` subscription, shared with services that aren't SAF's (instance.yaml networkModes {} for prod). As
// contoso-github-bootstrap-prod.bicepparam, but the provisioning identity gets no write right on the subscription:
// this deployment creates rg-contoso-platform-prod and rg-contoso-portal-prod with its Contributor and conditioned
// RBAC Administrator there, Reader and Platform Deployment Operator (contoso) at the subscription, and Managed Identity
// Operator on id-contoso-portal. Placeholder IDs only.
using '../bootstrap.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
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
