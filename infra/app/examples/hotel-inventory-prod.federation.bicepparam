// The delivery credentials of the fictional app `hotel-inventory` in prod on a GitHub instance (ADR-0090 section 11):
// the unit federation, deployed into rg-contoso-app-hotel-inventory-prod with the deployment name
// fed-hotel-inventory-prod. prod promotes from nonprod with a review, so the delivery identity signs in from the
// GitHub environments prod (github-prod) and prod-preview (github-prod-preview, the what-if before the review).
// The provisioning pipeline deploys this through infra/app/provisioning/federation.bicepparam, with the IDs of the
// repository contoso/contoso-hotel-inventory; by hand only for a repair. Placeholder IDs only.
using '../github-federation.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param slug = 'hotel-inventory'
param issuer = 'https://token.actions.githubusercontent.com'
param organization = 'contoso'
param repositoryId = 123456789
param ownerId = 987654321
param credentials = [
  {
    role: 'live'
    expression: 'claims[\'sub\'] eq \'repo:contoso@987654321/contoso-hotel-inventory@123456789:environment:prod\' and claims[\'job_workflow_ref\'] matches \'contoso/contoso-core/.github/workflows/saf-delivery.yml@refs/tags/v*\' and claims[\'repository_id\'] eq \'123456789\' and claims[\'repository_owner_id\'] eq \'987654321\''
  }
  {
    role: 'preview'
    expression: 'claims[\'sub\'] eq \'repo:contoso@987654321/contoso-hotel-inventory@123456789:environment:prod-preview\' and claims[\'job_workflow_ref\'] matches \'contoso/contoso-core/.github/workflows/saf-delivery.yml@refs/tags/v*\' and claims[\'repository_id\'] eq \'123456789\' and claims[\'repository_owner_id\'] eq \'987654321\''
  }
]
// An app: no live account, no lifecycle rule.
param website = null
