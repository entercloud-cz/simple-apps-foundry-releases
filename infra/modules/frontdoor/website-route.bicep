// One public website on its company address in the managed Front Door profile of its environment
// (ADR-0080 sections 4 and 9). The objects of an app's route (app-route.bicep), with the website's
// origin and a route that caches; a module of its own, so the apps', the portal's and the demo's routes
// stay exactly as they were. Deployed into the environment's platform RG, which holds the profile
// (profile.bicep), by infra/app/frontdoor.bicep:
//
//   origin group  og-{slug}-{env}     one origin, no health probe, no session affinity
//   origin        orig-{slug}-{env}   the storage account's static website endpoint host
//                                     ({account}.z{n}.web.core.windows.net) as host and host header,
//                                     HTTPS 443 with certificate name check
//   custom domain cd-{host}           Front Door-managed certificate, minimum TLS 1.2, validated
//                                     with the _dnsauth TXT record
//   route         route-{slug}-{env}  on the environment endpoint, serving ONLY the custom domain
//                                     (linkToDefaultDomain Disabled), /*, HTTP redirected to
//                                     HTTPS, forwarded over HTTPS, no rule sets; caching on (query
//                                     strings ignored: Front Door follows each file's Cache-Control,
//                                     which the delivery sets: hashed assets a year, everything else
//                                     no-cache, which Front Door doesn't cache; no purge) and
//                                     compression of text types; during
//                                     a host change also the previous custom domain, which this
//                                     module only references (retainedCustomDomainName)
//
// No security policy and no reference to the environment's WAF policy, as for an app: the website's
// domain has the same WAF coverage as an app's custom domain (ADR-0010's open decision). DNS records
// are not written here (dns-records.bicep, in the zone's RG). Verify in sandbox: WEB-5 (origin, the
// cache following Cache-Control, compression, the 404 document's status), FD-2.

@description('Profile name (naming.frontDoorProfile), in this RG.')
param profileName string

@description('Endpoint name (naming.frontDoorEndpoint).')
param endpointName string

@description('Origin group name (naming.frontDoorOriginGroup).')
param originGroupName string

@description('Origin name (naming.frontDoorOrigin).')
param originName string

@description('Route name (naming.frontDoorRoute).')
param routeName string

@description('Custom domain resource name (naming.frontDoorCustomDomain).')
param customDomainName string

@description('The custom host name (lowercase, validated by the caller).')
param hostName string

@description('Name (naming.frontDoorCustomDomain) of an existing custom domain of this app that the route keeps serving until Front Door serves hostName (a host change, ADR-0010 amended 2026-11-11); \'\' = none. It is not created or changed here.')
param retainedCustomDomainName string

@description('The host of the website\'s static website endpoint: origin host and origin host header.')
param originHostName string

@description('Resource ID of the public Azure DNS zone that holds the host, or \'\' (records created by hand).')
param dnsZoneId string

resource profile 'Microsoft.Cdn/profiles@2025-04-15' existing = {
  name: profileName
}

resource endpoint 'Microsoft.Cdn/profiles/afdEndpoints@2025-04-15' existing = {
  parent: profile
  name: endpointName
}

// A single origin: Microsoft recommends disabling health probes for it (Learn, "Health probes"),
// so healthProbeSettings is left out. The load-balancing values are Front Door's defaults.
resource originGroup 'Microsoft.Cdn/profiles/originGroups@2025-04-15' = {
  parent: profile
  name: originGroupName
  properties: {
    loadBalancingSettings: {
      sampleSize: 4
      successfulSamplesRequired: 3
      additionalLatencyInMilliseconds: 50
    }
    sessionAffinityState: 'Disabled'
  }
}

resource origin 'Microsoft.Cdn/profiles/originGroups/origins@2025-04-15' = {
  parent: originGroup
  name: originName
  properties: {
    hostName: originHostName
    originHostHeader: originHostName
    httpPort: 80
    httpsPort: 443
    priority: 1
    weight: 1000
    enabledState: 'Enabled'
    enforceCertificateNameCheck: true
  }
}

// Front Door-managed certificate. Validation: TXT _dnsauth.{host} = validationToken; then the
// certificate is issued. TODO(verify): validation and issuance time, the issuing CA (CAA
// records) and whether issuance needs the CNAME in place. Verify in sandbox: FD-2.
resource customDomain 'Microsoft.Cdn/profiles/customDomains@2025-04-15' = {
  parent: profile
  name: customDomainName
  properties: {
    hostName: hostName
    tlsSettings: {
      certificateType: 'ManagedCertificate'
      minimumTlsVersion: 'TLS12'
    }
    azureDnsZone: empty(dnsZoneId)
      ? null
      : {
          id: dnsZoneId
        }
  }
}

// The website caches (ADR-0080 section 9): a new version is visible within the HTML's max-age, so no
// purge (it would need a right on the shared profile).
resource route 'Microsoft.Cdn/profiles/afdEndpoints/routes@2025-04-15' = {
  parent: endpoint
  name: routeName
  properties: {
    customDomains: concat(
      [
        {
          id: customDomain.id
        }
      ],
      empty(retainedCustomDomainName)
        ? []
        : [
            {
              id: resourceId('Microsoft.Cdn/profiles/customDomains', profileName, retainedCustomDomainName)
            }
          ]
    )
    originGroup: {
      id: originGroup.id
    }
    ruleSets: []
    supportedProtocols: [
      'Http'
      'Https'
    ]
    patternsToMatch: [
      '/*'
    ]
    forwardingProtocol: 'HttpsOnly'
    linkToDefaultDomain: 'Disabled'
    httpsRedirect: 'Enabled'
    enabledState: 'Enabled'
    cacheConfiguration: {
      queryStringCachingBehavior: 'IgnoreQueryString'
      compressionSettings: {
        isCompressionEnabled: true
        contentTypesToCompress: [
          'text/html'
          'text/css'
          'text/javascript'
          'text/plain'
          'application/javascript'
          'application/json'
          'application/manifest+json'
          'application/xml'
          'image/svg+xml'
        ]
      }
    }
  }
  // The origin group must not be empty when the route is created.
  dependsOn: [
    origin
  ]
}

output customDomainId string = customDomain.id
@description('The _dnsauth TXT value. TODO(verify): whether it stays set on a re-deploy after validation (FD-2).')
output validationToken string = customDomain.properties.validationProperties.validationToken
output validationTokenExpiry string = customDomain.properties.validationProperties.expirationDate
@description('CNAME target of the custom host.')
output endpointHostName string = endpoint.properties.hostName
output routeId string = route.id
@description('The profile\'s Front Door ID: the X-Azure-FDID value of requests that came through this profile.')
output frontDoorId string = profile.properties.frontDoorId
