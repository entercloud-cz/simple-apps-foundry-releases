// Fictional Contoso instance on GitHub (ADR-0081): platform identities bootstrap of the `prod` subscription,
// which hosts the portal, once both GitHub Apps exist (instance.yaml scm.github.apps): the provisioning
// identity, id-contoso-github-automation instead of the ADO automation identity, the Entra provisioning
// identity, the portal runtime identity, the App keys' vault kvcontosogha{h6} with GitHub App Key Signer
// (contoso) at each key for its one signer, rg-contoso-entra and the Entra records groups; the provisioning identity's
// two flexible federated credentials for core's platform workflow in contoso-platform-config (github-platform-prod
// and github-platform-prod-plan) and one for its provisioning workflow (github-provisioning-prod), the automation App's
// signer's (github-automation) and the Entra provisioning identity's, one per environment that hosts apps
// (github-entra-nonprod, github-entra-prod; ADR-0090 section 4). Placeholder IDs only.
using '../bootstrap.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param location = 'westeurope'
param instanceIdentities = true
// An environment with apps: the provisioning identity's rights on the whole subscription (ADR-0031).
param hostsApps = true
param entraEnvironments = [
  'nonprod'
  'prod'
]
param federation = {}
param instancePrincipals = {}
param github = {
  appsImported: true
  appEnvironments: [
    'nonprod'
    'prod'
  ]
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
