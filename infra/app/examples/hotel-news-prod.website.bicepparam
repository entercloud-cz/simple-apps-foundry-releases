// Landing zone of the fictional public website `hotel-news` in Contoso's `prod` environment, the one it is published in
// (ADR-0080; config/examples/apps/hotel-news/app.yaml). In a real instance the provisioning pipeline
// renders its inputs from app.yaml and instance.yaml (website.bicepparam). Deploy at subscription scope
// with the deployment name lz-hotel-news-prod. Placeholder IDs only. Values the pipeline learns
// during the run come from environment variables.
using '../website.bicep'

var federationIssuer = readEnvironmentVariable('SAF_DELIVERY_FIC_ISSUER', '')
var federationSubject = readEnvironmentVariable('SAF_DELIVERY_FIC_SUBJECT', '')

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param environmentKind = 'prod'
param location = 'westeurope'
param slug = 'hotel-news'
param generation = 0
param owner = {
  principalId: '00000000-0000-0000-0000-00000000e001'
  principalType: 'User'
  email: 'jane.owner@contoso.com'
}
param deputy = {
  principalId: '00000000-0000-0000-0000-00000000e002'
  principalType: 'User'
  email: 'john.deputy@contoso.com'
}
param developers = []
param alertEmails = [
  'jane.owner@contoso.com'
  'john.deputy@contoso.com'
  'platform-team@contoso.com'
]
param budget = {
  amount: 5
  startDate: '2026-11-01'
  notifyAtPercent: [
    80
    100
  ]
  forecastNotifyAtPercent: [
    100
  ]
}
param deliveryFederation = empty(federationIssuer)
  ? null
  : {
      issuer: federationIssuer
      subject: federationSubject
    }
param website = {
  indexDocument: 'index.html'
  notFoundDocument: '404.html'
}
param managedBy = 'SAF'
param costCenter = 'CC-4711'
param portalIdentityPrincipalId = '00000000-0000-0000-0000-00000000e102'
