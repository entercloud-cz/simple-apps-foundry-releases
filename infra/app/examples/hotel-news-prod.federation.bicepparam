// The delivery credentials of the fictional public website `hotel-news` in prod on a GitHub instance (ADR-0090
// sections 10 and 11): the unit federation, deployed into rg-contoso-app-hotel-news-prod with the deployment name
// fed-hotel-news-prod. A website's delivery identity signs in from the GitHub environments prod (github-prod, the
// live publish) and prod-draft (github-prod-draft, the draft), and its live account web{...}{h6} gets the rule that
// deletes the publish records under saf-release/runs/ after 365 days. The provisioning pipeline deploys this through
// infra/app/provisioning/federation.bicepparam; by hand only for a repair. Placeholder IDs only.
using '../github-federation.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param slug = 'hotel-news'
param issuer = 'https://token.actions.githubusercontent.com'
param organization = 'contoso'
param repositoryId = 123456790
param ownerId = 987654321
param credentials = [
  {
    role: 'live'
    expression: 'claims[\'sub\'] eq \'repo:contoso@987654321/contoso-hotel-news@123456790:environment:prod\' and claims[\'job_workflow_ref\'] matches \'contoso/contoso-core/.github/workflows/saf-website.yml@refs/tags/v*\' and claims[\'repository_id\'] eq \'123456790\' and claims[\'repository_owner_id\'] eq \'987654321\''
  }
  {
    role: 'draft'
    expression: 'claims[\'sub\'] eq \'repo:contoso@987654321/contoso-hotel-news@123456790:environment:prod-draft\' and claims[\'job_workflow_ref\'] matches \'contoso/contoso-core/.github/workflows/saf-website.yml@refs/tags/v*\' and claims[\'repository_id\'] eq \'123456790\' and claims[\'repository_owner_id\'] eq \'987654321\''
  }
]
// The website's generation names its live account.
param website = {
  generation: 0
}
