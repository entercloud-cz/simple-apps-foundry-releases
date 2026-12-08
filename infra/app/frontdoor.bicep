// One app on its own custom domain through the managed Front Door profile of its environment
// (ADR-0010, amended 2026-11-01), or one public website on its company address (ADR-0080).
//
// Scope: the environment's platform RG, which holds the profile. The environment's own names (this
// header writes them as in the legacy convention: rg-{prefix}-platform-{env}, afd-{prefix}-{env}) come from
// the environment's naming input, environmentNaming (ADR-0084): the role convention names them
// {role}-{token} instead of {env}, which the app's own names (token class: modes, apps) never do.
// Deployment name: frontDoorDeployment(slug, token) = fd-{slug}-{token}, checked below (the environment's token).
// Run by the environment's Azure provisioning identity id-{prefix}-provisioning-{env}: its
// Contributor role on the environment subscription (ADR-0031) covers the platform RG and the RG of a
// DNS zone in the same subscription, so it needs no new role. By hand until the provisioning
// pipeline runs it (infra/README.md). Delivery identities never get Front Door rights (ADR-0021).
//
// Creates, in the profile (modules/frontdoor/app-route.bicep):
//   origin group og-{slug}-{env} and origin orig-{slug}-{env}: the Container App's default FQDN
//     ca-{slug}.{CAE default domain} as origin and origin host header, no health probe; for a website
//     (parameter website, ADR-0080 section 4) the host of its storage account's static website endpoint
//     (primaryEndpoints.web of web{...}{h6} in the website's own resource group, read as existing);
//   custom domain cd-{host} with a Front Door-managed certificate (TLS 1.2 minimum);
//   route route-{slug}-{env} on the endpoint fde-{prefix}-{env}, serving ONLY the custom domain
//     (never the endpoint's default host), HTTP redirected to HTTPS, HTTPS to the origin, no caching
//     for an app; for a website caching on (query strings ignored; Front Door follows the files'
//     Cache-Control, which the delivery sets, ADR-0080 section 9) and compression of text types;
//     during a host change also the previous custom domain cd-{retainedHostName}, which exists
//     already and is not changed here (ADR-0010, amended 2026-11-11: the old host keeps working until
//     Front Door serves the new one; then provisioning deploys without it and deletes it).
// No security policy: the environment's WAF policy is linked by secp-{prefix}-{env}, and a WAF
// policy can be linked through only one security policy per profile (verified in the sandbox
// 2026-11-01). The app's custom domain is NOT covered by the WAF yet: open decision, ADR-0010
// (amended 2026-11-01).
// With dnsZoneId (a public Azure DNS zone in this subscription), in the zone's RG
// (modules/frontdoor/dns-records.bicep): TXT _dnsauth.{sub} = validation token, CNAME {sub} =
// endpoint host name, all marked with the metadata saf-app = {slug}, saf-env = {env} (ADR-0052) and
// saf-instance = {prefix} (ADR-0084 section 10: another instance's record in a shared zone is not this one's).
// With dnsZoneId = '': output dnsRecords lists both records to create by hand.
//
// It never deletes anything (an incremental deployment): removing a domain, and the previous domain
// after a host change, is provisioning's front_door_cleanup (ADR-0010, amended 2026-11-11).
//
// It never changes the Container App. Locking the app's ingress to Front Door (AzureFrontDoor.Backend
// ranges, FRONT_DOOR_ID, Easy Auth forwardProxy) is release.bicep's frontDoor input (FD-3, FD-1); a
// website has no ingress to lock (its static website endpoint stays reachable, ADR-0080 section 4).
// Verify in sandbox: FD-2, WEB-5.

import {
  cellManagedEnvironment as nameCellManagedEnvironment
  appResourceGroup as nameAppResourceGroup
  containerApp as nameContainerApp
  dnsRelativeRecordName as nameDnsRelativeRecord
  environmentFrontDoorEndpoint as nameEnvironmentFrontDoorEndpoint
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentNaming as environmentNamingType
  environmentResourceGroup as nameEnvironmentResourceGroup
  frontDoorCustomDomain as nameFrontDoorCustomDomain
  frontDoorDeployment as nameFrontDoorDeployment
  frontDoorOrigin as nameFrontDoorOrigin
  frontDoorOriginGroup as nameFrontDoorOriginGroup
  frontDoorRoute as nameFrontDoorRoute
  frontDoorValidationRecord as nameFrontDoorValidationRecord
  websiteStorageAccount as nameWebsiteStorageAccount
} from '../modules/naming/naming.bicep'

// ------------------------------------------------------------------------------------------
// Parameters (no defaults: a missing value fails loudly)
// ------------------------------------------------------------------------------------------

@description('Instance prefix (naming.prefix).')
@minLength(2)
@maxLength(8)
param prefix string

@description('environments[].name of the app\'s environment (the profile\'s environment): the logical name, the mark saf-env of its DNS records.')
@minLength(2)
@maxLength(8)
param environmentName string

@description('The environment\'s naming input (ADR-0084; instance.yaml environments[].azureNames, a missing one is legacy): its group, Front Door profile and endpoint follow its convention, role and token; the app\'s objects in the profile and its CAE take its token. A legacy environment\'s token is its name.')
param environmentNaming environmentNamingType

@description('App slug.')
@minLength(3)
@maxLength(20)
param slug string

@description('The app\'s network mode in this environment: its CAE gives the origin host ca-{slug}.{CAE default domain}. Null for a website (it has none).')
param networkMode ('externalOnly' | 'externalHybrid')?

@description('The app\'s capacity cell in this environment (app.yaml environments.<env>.cell, default 01; ADR-0053): with networkMode it names the CAE whose default domain the origin host has. Two digits; an invalid id fails in naming.bicep. Null for a website.')
@minLength(2)
@maxLength(2)
param cell string?

@description('A public website (app.yaml kind website, ADR-0080): its generation, which names its storage account; the origin is the account\'s static website endpoint and the route caches. Null for an app.')
param website {
  @minValue(0)
  generation: int
}?

@description('The app\'s custom host name in this environment, e.g. hotel-inventory-test.contoso.com: lowercase, at least three labels, no wildcard, scheme or trailing dot.')
param hostName string

@description('Resource ID of the public Azure DNS zone (Microsoft.Network/dnsZones) in THIS subscription that holds hostName: the template writes the _dnsauth TXT and the CNAME there. \'\' = create both by hand (output dnsRecords), also for a zone in another subscription.')
param dnsZoneId string

@description('A host change (ADR-0010, amended 2026-11-11): the previous custom host, whose custom domain cd-{host} already exists and stays on the route until Front Door serves hostName; then provisioning deploys again with \'\' and deletes it. \'\' = none. Its custom domain and DNS records are not touched here.')
param retainedHostName string

@description('The zone the previous deployment wrote retainedHostName\'s records in (its dnsZoneId), or \'\' (records made by hand, or no retained host). Recorded only, so provisioning knows which records it may delete later.')
param retainedDnsZoneId string

// ------------------------------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------------------------------

// ADR-0084 section 5: the environment's own names follow its naming input, the app's names its token.
var token = environmentNaming.token
var platformRgName = nameEnvironmentResourceGroup(prefix, environmentNaming)
var deploymentName = nameFrontDoorDeployment(slug, token)

// Host: lowercase letters, digits, dots and inner hyphens; at least three labels (a subdomain,
// because the CNAME can't sit at a zone apex); room for the _dnsauth. prefix within 253.
var hostCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789-.'
var hostLabels = split(hostName, '.')
var hostIsPlain = length(hostName) <= 244 && length(hostLabels) >= 3 && empty(filter(
  map(range(0, length(hostName)), i => substring(hostName, i, 1)),
  c => !contains(hostCharacters, c)
)) && empty(filter(hostLabels, l => empty(l) || length(l) > 63 || startsWith(l, '-') || endsWith(l, '-')))

// DNS zone: /subscriptions/{id}/resourceGroups/{rg}/providers/Microsoft.Network/dnsZones/{zone}
// (segments compared case-insensitively; a private DNS zone can't validate a public domain).
var withZone = !empty(dnsZoneId)
var zoneSegments = split(dnsZoneId, '/')
var zoneSegmentsLower = map(range(0, 9), i => toLower(zoneSegments[?i] ?? ''))
var zoneIdIsPublicZone = length(zoneSegments) == 9 && empty(zoneSegmentsLower[0]) && zoneSegmentsLower[1] == 'subscriptions' && zoneSegmentsLower[3] == 'resourcegroups' && !empty(zoneSegmentsLower[4]) && zoneSegmentsLower[5] == 'providers' && zoneSegmentsLower[6] == 'microsoft.network' && zoneSegmentsLower[7] == 'dnszones' && !empty(zoneSegmentsLower[8])
var zoneSubscriptionId = zoneSegments[?2] ?? ''
var zoneResourceGroupName = zoneSegments[?4] ?? ''
var zoneName = zoneSegmentsLower[8]

// The retained host: the same shape as hostName, never hostName itself; its zone ID only with it.
var retained = !empty(retainedHostName)
var retainedLabels = split(retainedHostName, '.')
var retainedIsPlain = length(retainedHostName) <= 244 && length(retainedLabels) >= 3 && empty(filter(
  map(range(0, length(retainedHostName)), i => substring(retainedHostName, i, 1)),
  c => !contains(hostCharacters, c)
)) && empty(filter(retainedLabels, l => empty(l) || length(l) > 63 || startsWith(l, '-') || endsWith(l, '-')))
var retainedZoneSegments = split(retainedDnsZoneId, '/')
var retainedZoneIsPublicZone = length(retainedZoneSegments) == 9 && empty(retainedZoneSegments[0]) && toLower(retainedZoneSegments[1]) == 'subscriptions' && toLower(retainedZoneSegments[7]) == 'dnszones' && !empty(retainedZoneSegments[8])

var inputErrors = filter(
  [
    toLower(resourceGroup().name) != platformRgName
      ? 'deploy into the environment\'s platform resource group ${platformRgName}, not ${resourceGroup().name}.'
      : ''
    deployment().name != deploymentName ? 'the deployment name must be ${deploymentName}, not ${deployment().name}.' : ''
    environmentNaming.convention == 'legacy' && environmentNaming.token != environmentName
      ? 'environmentNaming.token must be the environment\'s name in the legacy convention (ADR-0084 section 2).'
      : ''
    !hostIsPlain
      ? 'hostName "${hostName}" must be a lowercase host name with at least three labels (a-z, 0-9, inner hyphens), no wildcard, scheme or trailing dot, at most 244 characters.'
      : ''
    withZone && !zoneIdIsPublicZone
      ? 'dnsZoneId must be \'\' or the resource ID of a public Azure DNS zone (/subscriptions/{id}/resourceGroups/{rg}/providers/Microsoft.Network/dnsZones/{zone}).'
      : ''
    withZone && zoneIdIsPublicZone && toLower(zoneSubscriptionId) != toLower(subscription().subscriptionId)
      ? 'dnsZoneId is in subscription ${zoneSubscriptionId}, not in this deployment\'s: pass \'\' and create the records by hand (no nested deployment into another subscription, lessons-from-v1).'
      : ''
    withZone && zoneIdIsPublicZone && !endsWith(hostName, '.${zoneName}')
      ? 'hostName "${hostName}" is not below the DNS zone "${zoneName}" (records at the zone apex are not supported).'
      : ''
    retained && !retainedIsPlain
      ? 'retainedHostName "${retainedHostName}" must be \'\' or a lowercase host name with at least three labels.'
      : ''
    retained && retainedHostName == hostName ? 'retainedHostName must differ from hostName.' : ''
    !retained && !empty(retainedDnsZoneId) ? 'retainedDnsZoneId must be \'\' without a retainedHostName.' : ''
    website == null && (networkMode == null || cell == null)
      ? 'an app needs networkMode and cell (its Container App is the origin).'
      : ''
    website != null && (networkMode != null || cell != null)
      ? 'a website has no networkMode or cell (its storage account\'s static website endpoint is the origin).'
      : ''
    !empty(retainedDnsZoneId) && !retainedZoneIsPublicZone
      ? 'retainedDnsZoneId must be \'\' or the resource ID of a public Azure DNS zone.'
      : ''
  ],
  message => !empty(message)
)

var valid = empty(inputErrors)
var routeName = valid ? nameFrontDoorRoute(slug, token) : fail('frontdoor.bicep: ${join(inputErrors, ' ')}')

// ------------------------------------------------------------------------------------------
// Origin: the app's default FQDN in its CAE (same as the landing-zone output containerAppFqdn), or the
// website's static website endpoint (same as website.bicep's output webEndpointHost)
// ------------------------------------------------------------------------------------------

resource cae 'Microsoft.App/managedEnvironments@2025-01-01' existing = if (website == null) {
  name: nameCellManagedEnvironment(prefix, networkMode ?? 'externalOnly', token, cell ?? '01')
}

// The website's own account in its own resource group, read only (ADR-0052: nothing of it is written here).
resource websiteAccount 'Microsoft.Storage/storageAccounts@2025-01-01' existing = if (website != null) {
  scope: resourceGroup(nameAppResourceGroup(prefix, slug, token))
  name: nameWebsiteStorageAccount(prefix, slug, token, subscription().subscriptionId, website.?generation ?? 0)
}

var originHostName = website == null
  ? '${nameContainerApp(slug)}.${cae!.properties.defaultDomain}'
  : replace(replace(websiteAccount!.properties.primaryEndpoints.web, 'https://', ''), '/', '')

// ------------------------------------------------------------------------------------------
// Front Door objects of the app, in the environment's profile
// ------------------------------------------------------------------------------------------

module appRoute '../modules/frontdoor/app-route.bicep' = if (website == null) {
  params: {
    profileName: nameEnvironmentFrontDoorProfile(prefix, environmentNaming)
    endpointName: nameEnvironmentFrontDoorEndpoint(prefix, environmentNaming)
    originGroupName: nameFrontDoorOriginGroup(slug, token)
    originName: nameFrontDoorOrigin(slug, token)
    routeName: routeName
    customDomainName: nameFrontDoorCustomDomain(hostName)
    hostName: hostName
    retainedCustomDomainName: retained ? nameFrontDoorCustomDomain(retainedHostName) : ''
    originHostName: originHostName
    dnsZoneId: dnsZoneId
  }
}

// A public website (ADR-0080): the same objects and names, its own origin and a route that caches.
module websiteRoute '../modules/frontdoor/website-route.bicep' = if (website != null) {
  params: {
    profileName: nameEnvironmentFrontDoorProfile(prefix, environmentNaming)
    endpointName: nameEnvironmentFrontDoorEndpoint(prefix, environmentNaming)
    originGroupName: nameFrontDoorOriginGroup(slug, token)
    originName: nameFrontDoorOrigin(slug, token)
    routeName: routeName
    customDomainName: nameFrontDoorCustomDomain(hostName)
    hostName: hostName
    retainedCustomDomainName: retained ? nameFrontDoorCustomDomain(retainedHostName) : ''
    originHostName: originHostName
    dnsZoneId: dnsZoneId
  }
}

// The outputs of whichever route module ran.
var route = website == null
  ? {
      customDomainId: appRoute!.outputs.customDomainId
      validationToken: appRoute!.outputs.validationToken
      validationTokenExpiry: appRoute!.outputs.validationTokenExpiry
      endpointHostName: appRoute!.outputs.endpointHostName
      frontDoorId: appRoute!.outputs.frontDoorId
    }
  : {
      customDomainId: websiteRoute!.outputs.customDomainId
      validationToken: websiteRoute!.outputs.validationToken
      validationTokenExpiry: websiteRoute!.outputs.validationTokenExpiry
      endpointHostName: websiteRoute!.outputs.endpointHostName
      frontDoorId: websiteRoute!.outputs.frontDoorId
    }

// ------------------------------------------------------------------------------------------
// DNS records in a public Azure DNS zone of this subscription (optional)
// ------------------------------------------------------------------------------------------

module dnsRecords '../modules/frontdoor/dns-records.bicep' = if (valid && withZone) {
  scope: resourceGroup(zoneResourceGroupName)
  params: {
    zoneName: zoneName
    instanceName: prefix
    appSlug: slug
    environmentName: environmentName
    hostRecordName: nameDnsRelativeRecord(hostName, zoneName)
    validationRecordName: nameDnsRelativeRecord(nameFrontDoorValidationRecord(hostName), zoneName)
    validationToken: route.validationToken
    endpointHostName: route.endpointHostName
  }
}

// ------------------------------------------------------------------------------------------
// Outputs
// ------------------------------------------------------------------------------------------

@description('Resource ID of the custom domain (its domainValidationState shows validation progress).')
output customDomainId string = route.customDomainId

@description('The environment endpoint\'s host name: the CNAME target of the custom host.')
output endpointHostName string = route.endpointHostName

@description('Value of the TXT record _dnsauth.{host} that validates the custom domain.')
output validationToken string = route.validationToken

@description('When the validation token expires (a new one is issued on request).')
output validationTokenExpiry string = route.validationTokenExpiry

@description('Origin host and origin host header: the Container App\'s default FQDN, or the website\'s static website endpoint.')
output originHostName string = originHostName

@description('The environment profile\'s Front Door ID (X-Azure-FDID). Provisioning reads it from this record to put the release behind Front Door (FRONT_DOOR_ID, Easy Auth forwardProxy; ADR-0010, amended 2026-11-02).')
output frontDoorId string = route.frontDoorId

@description('DNS records of the custom domain (FQDNs). writtenToZone = true: this deployment wrote them in dnsZoneId; false: create them by hand.')
output dnsRecords object = {
  writtenToZone: withZone
  txt: {
    name: nameFrontDoorValidationRecord(hostName)
    value: route.validationToken
  }
  cname: {
    name: hostName
    value: route.endpointHostName
  }
}
