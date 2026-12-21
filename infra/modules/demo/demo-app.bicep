// The hosted portal demo's Container App (ADR-0079), in rg-{prefix}-demo-{env} of its environment
// (demo.environment). Deployed by platform/demo.bicep in pass 2 only, once saf-demo is imported by digest into
// that environment's platform registry and the demo's Easy Auth secret exists.
//
// - Its only identity is id-{prefix}-demo-{env} with lifecycle None: the platform uses it to pull the image
//   (Container Registry Repository Reader on the platform registry) and to read the Easy Auth secret (Key
//   Vault Secrets User on easyauth-portal), and no container can get a token for it. The demo reaches
//   nothing real: no Azure, Entra, Azure DevOps or portal database. Verify in sandbox: DEMO-4.
// - Easy Auth (Container Apps built-in authentication) with the demo's own single-tenant registration
//   (infra/entra/demo-registration.bicep): every request without a session is redirected to sign-in, no path
//   is excluded; only people the registration admits (appRoleAssignmentRequired, the access group) sign in.
//   The client secret is a Key Vault reference to easyauth-portal in the public environment vault, read
//   with the demo's identity. Behind Front Door: forwardProxy Standard (redirects use X-Forwarded-Host) and
//   the demo's host as the only external redirect URL. Easy Auth passes the signed-in person to the
//   container in X-MS-CLIENT-PRINCIPAL and strips that header from a client's request; the demo gives each
//   person their own world by it. Verify in sandbox: DEMO-3, DEMO-5.
// - External ingress on the image's port, HTTPS only, allowing only the AzureFrontDoor.Backend ranges; the
//   demo server answers 403 to a request whose X-Azure-FDID isn't the profile's (PORTAL_DEMO_FRONT_DOOR_ID),
//   except its probe /healthz.
// - Scale to zero, one replica at most: the visitors' worlds live in that replica's memory, so a second
//   replica would split them; with no request for the cooldown period the replica stops, and the worlds with
//   it. The first visit after that waits for a cold start.
// - Environment variables: the fixed contract of the saf-demo image (portal/demo/settings.ts): PORT,
//   PORTAL_DEMO_FRONT_DOOR_ID, PORTAL_DEMO_TENANT_ID. No SAF_* variable: the demo reads none.

@description('Container App name (naming.demoContainerApp).')
param name string

@description('Azure region: the demo CAE\'s region (the same location parameter demo.bicep creates the CAE with).')
param location string

@description('Resource ID of the demo CAE (cae-{prefix}-demo-{env}).')
param environmentId string

@description('Resource ID of id-{prefix}-demo-{env}, the app\'s only identity.')
param identityId string

@description('Login server of the environment\'s platform registry, read from the registry (never built by hand).')
param registryLoginServer string

@description('Repository of the demo image in the platform registry (images/images.json saf-demo.repository).')
param imageRepository string

@description('Digest of the demo image, sha256:<64 hex> (validated by the caller).')
param imageDigest string

@description('Port the image listens on (PORT and the ingress target port).')
param port int

@description('Entra tenant ID: the issuer of the demo registration\'s tokens and PORTAL_DEMO_TENANT_ID (the tid every visitor\'s principal must carry).')
param tenantId string

@description('Client ID of the demo\'s Entra app registration (demo-registration.bicep).')
param clientId string

@description('https://{vault}.vault.azure.net/secrets/easyauth-portal: the demo\'s Easy Auth client secret, versionless.')
param easyAuthSecretUri string

@description('The demo behind the environment\'s managed Front Door profile: its Front Door ID (the X-Azure-FDID the demo accepts), host name and the AzureFrontDoor.Backend IPv4 prefixes (the only allowed sources); validated by the caller.')
param frontDoor {
  frontDoorId: string
  hostName: string
  backendIpRanges: string[]
}

param tags object

// The name Container Apps' Easy Auth reads its client secret from (as release.bicep).
var easyAuthSecretName = 'microsoft-provider-authentication-secret'

// Only the AzureFrontDoor.Backend ranges (Container Apps takes IPv4 CIDR ranges only, all rules with one
// action), as for the apps and the portal (FD-3).
var ipRestrictions = map(range(0, length(frontDoor.backendIpRanges)), i => {
  name: 'afd-backend-${i}'
  description: 'AzureFrontDoor.Backend'
  ipAddressRange: frontDoor.backendIpRanges[i]
  action: 'Allow'
})

resource demo 'Microsoft.App/containerApps@2025-01-01' = {
  name: name
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      // The image pull and the Key Vault reference only; no container can use the identity.
      identitySettings: [
        {
          identity: identityId
          lifecycle: 'None'
        }
      ]
      registries: [
        {
          server: registryLoginServer
          identity: identityId
        }
      ]
      secrets: [
        {
          name: easyAuthSecretName
          keyVaultUrl: easyAuthSecretUri
          identity: identityId
        }
      ]
      ingress: {
        external: true
        targetPort: port
        transport: 'auto'
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
        ipSecurityRestrictions: ipRestrictions
      }
    }
    template: {
      containers: [
        {
          name: 'demo'
          image: '${registryLoginServer}/${imageRepository}@${imageDigest}'
          // Up to 50 worlds (portal/demo/worlds.ts): a fresh world took about 8 MB and 0.6 s of CPU (measured
          // 2026-11-28, ADR-0079), so 2 GiB leaves room for worlds that grow while people click through them.
          resources: {
            cpu: json('1.0')
            memory: '2Gi'
          }
          env: [
            {
              name: 'PORT'
              value: string(port)
            }
            {
              name: 'PORTAL_DEMO_FRONT_DOOR_ID'
              value: frontDoor.frontDoorId
            }
            {
              name: 'PORTAL_DEMO_TENANT_ID'
              value: tenantId
            }
          ]
          probes: [
            {
              type: 'Liveness'
              httpGet: {
                path: '/healthz'
                port: port
              }
              periodSeconds: 10
              failureThreshold: 3
            }
            {
              type: 'Readiness'
              httpGet: {
                path: '/healthz'
                port: port
              }
              periodSeconds: 5
              failureThreshold: 3
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 1
      }
    }
  }
}

resource authConfig 'Microsoft.App/containerApps/authConfigs@2025-01-01' = {
  parent: demo
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: clientId
          clientSecretSettingName: easyAuthSecretName
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenantId}/v2.0'
        }
      }
    }
    // Easy Auth compares a signed-in browser's Origin with the Container App's host behind Front Door
    // (release.bicep, FD-9): the demo's own host is trusted.
    login: {
      allowedExternalRedirectUrls: [
        'https://${frontDoor.hostName}'
      ]
    }
    httpSettings: {
      requireHttps: true
      forwardProxy: {
        convention: 'Standard'
      }
    }
  }
}

output id string = demo.id
output name string = demo.name
output fqdn string = demo.properties.configuration.ingress.fqdn
