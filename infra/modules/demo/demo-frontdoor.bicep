// The hosted portal demo on its own host name through the managed Front Door profile of its environment
// (demo.environment; ADR-0079, as the portal in ADR-0071). Deployed by platform/demo.bicep on every pass,
// into that environment's platform RG rg-{prefix}-platform-{env}, which holds the profile
// afd-{prefix}-{env} and its endpoint fde-{prefix}-{env} (environment.bicep, existing):
//
//   origin group og-portal-{env}--demo, origin orig-portal-{env}--demo: the demo Container App's own
//     address ca-{prefix}-demo.{demo CAE default domain} (known from pass 1) as origin and host header;
//   custom domain cd-{host} with a Front Door-managed certificate (TLS 1.2 minimum);
//   route route-portal-{env}--demo serving ONLY the custom domain, HTTP redirected to HTTPS, no caching
//     (so /.auth/* of Easy Auth is never cached).
// The objects are the apps' (modules/frontdoor/app-route.bicep) with the demo's names: each holds --, which
// no slug or environment name has, so no app's og-{slug}-{env}, orig-{slug}-{env} or route-{slug}-{env} is
// the same; the host's first label is a reserved subdomain (the CLI checks it), so no app gets cd-{host}.
// With dnsZoneId (a public Azure DNS zone in this subscription), in the zone's RG
// (modules/frontdoor/dns-records.bicep): TXT _dnsauth.{sub} and CNAME {sub}, marked saf-app = portal--demo,
// saf-env = {env}; the platform pipeline reads both record sets first and stops when one exists without
// that mark (ADR-0052). With dnsZoneId = '': output dnsRecords lists both, to create by hand.
//
// It never deletes anything (incremental); the platform pipeline removes these objects when instance.yaml
// turns the demo off (rule E21). No security policy: the environment's WAF policy is linked by
// secp-{prefix}-{env} (environment.bicep), as for the apps' and the portal's domains. Verify in sandbox:
// DEMO-2.

import {
  demoDnsOwner as nameDemoDnsOwner
  dnsRelativeRecordName as nameDnsRelativeRecord
  frontDoorCustomDomain as nameFrontDoorCustomDomain
  frontDoorDemoOrigin as nameFrontDoorDemoOrigin
  frontDoorDemoOriginGroup as nameFrontDoorDemoOriginGroup
  environmentFrontDoorEndpoint as nameEnvironmentFrontDoorEndpoint
  environmentFrontDoorProfile as nameEnvironmentFrontDoorProfile
  environmentNaming as environmentNamingType
  frontDoorDemoRoute as nameFrontDoorDemoRoute
  frontDoorValidationRecord as nameFrontDoorValidationRecord
} from '../naming/naming.bicep'

@description('Instance prefix (naming.prefix).')
param prefix string

@description('The demo\'s environment (demo.environment): the profile\'s, by its logical name (the mark saf-env of the DNS records).')
param environmentName string

@description('The demo environment\'s naming input (ADR-0084): its Front Door profile and endpoint follow its convention, the demo\'s own objects in the profile take its token.')
param environmentNaming environmentNamingType

@description('The demo\'s host name (lowercase, validated by demo.bicep).')
param hostName string

@description('The demo Container App\'s own address ca-{prefix}-demo.{demo CAE default domain}: origin host and origin host header.')
param originHostName string

@description('\'\' or the resource ID of the public Azure DNS zone in this subscription that holds hostName (validated by demo.bicep).')
param dnsZoneId string

var withZone = !empty(dnsZoneId)
var zoneSegments = split(dnsZoneId, '/')
var zoneResourceGroupName = zoneSegments[?4] ?? ''
var zoneName = toLower(zoneSegments[?8] ?? '')

module route '../frontdoor/app-route.bicep' = {
  params: {
    profileName: nameEnvironmentFrontDoorProfile(prefix, environmentNaming)
    endpointName: nameEnvironmentFrontDoorEndpoint(prefix, environmentNaming)
    originGroupName: nameFrontDoorDemoOriginGroup(environmentNaming.token)
    originName: nameFrontDoorDemoOrigin(environmentNaming.token)
    routeName: nameFrontDoorDemoRoute(environmentNaming.token)
    customDomainName: nameFrontDoorCustomDomain(hostName)
    hostName: hostName
    retainedCustomDomainName: ''
    originHostName: originHostName
    dnsZoneId: dnsZoneId
  }
}

module records '../frontdoor/dns-records.bicep' = if (withZone) {
  scope: resourceGroup(zoneResourceGroupName)
  params: {
    zoneName: zoneName
    instanceName: prefix
    appSlug: nameDemoDnsOwner()
    environmentName: environmentName
    hostRecordName: withZone ? nameDnsRelativeRecord(hostName, zoneName) : ''
    validationRecordName: withZone ? nameDnsRelativeRecord(nameFrontDoorValidationRecord(hostName), zoneName) : ''
    validationToken: route.outputs.validationToken
    endpointHostName: route.outputs.endpointHostName
  }
}

@description('CNAME target of the demo\'s host name.')
output endpointHostName string = route.outputs.endpointHostName

@description('Without dnsZoneId: the two records to create by hand in the zone that holds hostName; [] with dnsZoneId (written here).')
output dnsRecords object[] = withZone
  ? []
  : [
      {
        type: 'CNAME'
        name: hostName
        value: route.outputs.endpointHostName
      }
      {
        type: 'TXT'
        name: nameFrontDoorValidationRecord(hostName)
        value: route.outputs.validationToken
      }
    ]
