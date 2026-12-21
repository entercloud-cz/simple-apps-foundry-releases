// The fictional public website `hotel-news` on its company address through Contoso's prod Front
// Door profile afd-contoso-prod (ADR-0080 section 4). Deploy into rg-contoso-platform-prod with
// the deployment name fd-hotel-news-prod. The origin is the website's storage account's static
// website endpoint (read from the account web{...}{h6} in rg-contoso-app-hotel-news-prod), and the
// route caches. Placeholder IDs only.
using '../frontdoor.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param slug = 'hotel-news'
// A website: no network mode or cell; its generation names the storage account.
param networkMode = null
param cell = null
param website = {
  generation: 0
}
param hostName = 'hotel-news.contoso.com'
// The zone lives in another subscription than prod's (instance.example.yaml): its records are created by hand.
param dnsZoneId = ''
param retainedHostName = ''
param retainedDnsZoneId = ''
