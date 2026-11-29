// The fictional public website `hotel-news` on its company address through Contoso's nonprod Front
// Door profile afd-contoso-nonprod (ADR-0080 section 4). Deploy into rg-contoso-platform-nonprod with
// the deployment name fd-hotel-news-nonprod. The origin is the website's storage account's static
// website endpoint (read from the account web{...}{h6} in rg-contoso-app-hotel-news-nonprod), and the
// route caches. Placeholder IDs only.
using '../frontdoor.bicep'

param prefix = 'contoso'
param environmentName = 'nonprod'
param slug = 'hotel-news'
// A website: no network mode or cell; its generation names the storage account.
param networkMode = null
param cell = null
param website = {
  generation: 0
}
param hostName = 'hotel-news-test.contoso.com'
param dnsZoneId = '/subscriptions/00000000-0000-0000-0000-00000000a001/resourceGroups/rg-dns/providers/Microsoft.Network/dnsZones/contoso.com'
param retainedHostName = ''
param retainedDnsZoneId = ''
