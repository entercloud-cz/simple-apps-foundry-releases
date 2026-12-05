// The portal's Container App (ADR-0036), in the portal resource group of the portal host
// environment. Deployed by platform/portal.bicep in pass 2 only, once saf-portal is imported by
// digest into the host environment's platform registry.
//
// - Its only identity is the portal runtime identity id-{prefix}-portal (bootstrap.bicep). It
//   pulls the image by digest from the platform registry with that identity (Container Registry
//   Repository Reader, assigned by portal.bicep) and is the identity the API uses for the Azure
//   DevOps token, or on GitHub for the Key Vault signature of the portal App's JWT (AZURE_CLIENT_ID).
//   Verify in sandbox: PORTAL-1, GH-22.
// - External ingress on the image's port, HTTPS only (allowInsecure false). The SPA's static files are
//   public and hold no data; every API call needs a token (ADR-0036). With its own host name through
//   Front Door (ADR-0071, frontDoor.hostName set) the ingress allows only the AzureFrontDoor.Backend
//   ranges, and the API refuses requests whose X-Azure-FDID isn't SAF_FRONT_DOOR_ID (Microsoft's two
//   steps for locking an origin to one Front Door profile); without, no IP restriction. One replica at
//   least, so the first request doesn't wait for a cold start.
// - No secrets: the portal registration has no client secret (ADR-0036), and the ADO token and
//   the database token (ADR-0038) come from the managed identity; on GitHub the App's private key
//   never leaves its vault (ADR-0081 section 6).
// - Environment variables: the fixed contract between portal.bicep and the image (portal/,
//   W1). The image itself stays instance-neutral; the SPA reads tenant, client ID and scope
//   from the API (GET /config.json). One list per source (adoEnv, githubEnv), picked by
//   settings.configSource. APPLICATIONINSIGHTS_CONNECTION_STRING is not set in W1.
//   SAF_SMTP_PASSWORD_VAULT_URI has a value only when portal.bicep assigned the SMTP secret's role.
//   SAF_FRONT_DOOR_ID is empty without the portal's own host name.

@description('Container App name (naming.portalContainerApp).')
param name string

@description('Azure region: the portal CAE\'s region (the same location parameter portal.bicep creates the CAE with).')
param location string

@description('Resource ID of the portal CAE (cae-{prefix}-portal-{env}).')
param environmentId string

@description('Resource ID of the portal runtime identity id-{prefix}-portal, the app\'s only identity.')
param identityId string

@description('Client ID of the portal runtime identity (AZURE_CLIENT_ID).')
param identityClientId string

@description('Login server of the host environment\'s platform registry, read from the registry (never built by hand).')
param registryLoginServer string

@description('Repository of the portal image in the platform registry (images/images.json).')
param imageRepository string

@description('Digest of the portal image, sha256:<64 hex> (validated by the caller).')
param imageDigest string

@description('Port the image listens on (PORT and the ingress target port).')
param port int

@description('Values of the portal\'s environment variable contract (validated by the caller).')
param settings {
  @description('Entra tenant ID (instance.yaml tenantId): SAF_TENANT_ID.')
  tenantId: string

  @description('Client ID of the portal\'s Entra app registration (portal-registration.bicep): SAF_PORTAL_CLIENT_ID.')
  portalClientId: string

  @description('Where the portal reads platform-config (instance.yaml scm.provider): ado (Azure DevOps) or github (ADR-0081). SAF_CONFIG_SOURCE, and which of ado and github is set.')
  configSource: 'ado' | 'github'

  @description('Source ado: scm.azureDevOps organizationUrl, platformProject, platformConfigRepo and platformConfigDefaultBranch: SAF_ADO_ORGANIZATION_URL, SAF_ADO_PROJECT, SAF_ADO_REPOSITORY, SAF_ADO_BRANCH.')
  ado: {
    organizationUrl: string
    project: string
    repository: string
    branch: string
  }?

  @description('Source github (ADR-0081 sections 6 and 9): scm.github host and organization, {prefix}-platform-config and its default branch, the portal App\'s client ID and the App keys vault https://{vault}.vault.azure.net: SAF_GITHUB_HOST, SAF_GITHUB_ORGANIZATION, SAF_GITHUB_REPOSITORY, SAF_GITHUB_BRANCH, SAF_GITHUB_APP_CLIENT_ID, SAF_GITHUB_APP_KEY_VAULT_URI.')
  github: {
    host: string
    organization: string
    repository: string
    branch: string
    appClientId: string
    appKeyVaultUri: string
  }?

  @description('FQDN of the portal\'s Azure SQL server (public name, resolved to the private endpoint inside the portal VNet; ADR-0070): SAF_DATABASE_HOST.')
  databaseHost: string

  @description('Database on it (naming.portalSqlDatabase): SAF_DATABASE_NAME.')
  databaseName: string


  @description('https://{vault}.vault.azure.net of the environment vault that holds the SMTP relay\'s password (ADR-0012, ADR-0025): SAF_SMTP_PASSWORD_VAULT_URI, set only when the portal identity holds Key Vault Secrets User on that secret; empty = not set (SMTP with a password is "unsupported").')
  smtpPasswordVaultUri: string
}

@description('The portal behind the managed Front Door profile of its host environment (ADR-0071): frontDoorId = the profile\'s Front Door ID (the X-Azure-FDID the API accepts), hostName = the portal\'s own host name, backendIpRanges = the AzureFrontDoor.Backend IPv4 prefixes (the only allowed sources). hostName \'\' = not behind Front Door: no IP restriction, frontDoorId \'\' (validated by the caller).')
param frontDoor {
  frontDoorId: string
  hostName: string
  backendIpRanges: string[]
}

param tags object

// Behind Front Door: only the AzureFrontDoor.Backend ranges (Container Apps takes IPv4 CIDR ranges only,
// all rules with one action), as release.bicep does for the apps (FD-3).
var ipRestrictions = empty(frontDoor.hostName)
  ? []
  : map(range(0, length(frontDoor.backendIpRanges)), i => {
      name: 'afd-backend-${i}'
      description: 'AzureFrontDoor.Backend'
      ipAddressRange: frontDoor.backendIpRanges[i]
      action: 'Allow'
    })

// One plain list per source, each exactly the image's contract for it (portal/api/src/settings.ts refuses the other
// source's variables). Variables are evaluated whether used or not, so the other source's values read as ''.
var adoEnv = [
  {
    name: 'PORT'
    value: string(port)
  }
  {
    name: 'AZURE_CLIENT_ID'
    value: identityClientId
  }
  {
    name: 'SAF_TENANT_ID'
    value: settings.tenantId
  }
  {
    name: 'SAF_PORTAL_CLIENT_ID'
    value: settings.portalClientId
  }
  {
    // In Azure the portal reads platform-config through the Azure DevOps REST API with its managed identity
    // (ADR-0036), or from GitHub as the portal App (githubEnv); `dir` (with SAF_CONFIG_DIR) is for local development only.
    name: 'SAF_CONFIG_SOURCE'
    value: 'ado'
  }
  {
    name: 'SAF_ADO_ORGANIZATION_URL'
    value: settings.?ado.?organizationUrl ?? ''
  }
  {
    name: 'SAF_ADO_PROJECT'
    value: settings.?ado.?project ?? ''
  }
  {
    name: 'SAF_ADO_REPOSITORY'
    value: settings.?ado.?repository ?? ''
  }
  {
    name: 'SAF_ADO_BRANCH'
    value: settings.?ado.?branch ?? ''
  }
  {
    name: 'SAF_DATABASE_HOST'
    value: settings.databaseHost
  }
  {
    name: 'SAF_DATABASE_NAME'
    value: settings.databaseName
  }
  {
    // Always present, empty without the SMTP secret's role: the image treats an empty value as unset
    // (portal/api/src/settings.ts trims it), so the list stays a plain array (no concat) and what-if
    // and the offline checks can read every variable. Verify in sandbox: PLAT-7 (the Container App
    // takes the empty value; the next what-if shows no change for it).
    name: 'SAF_SMTP_PASSWORD_VAULT_URI'
    value: settings.smtpPasswordVaultUri
  }
  {
    // Always present, empty without Front Door (as SAF_SMTP_PASSWORD_VAULT_URI): the API refuses a request
    // whose X-Azure-FDID differs, except its probes /healthz and /readyz (ADR-0071).
    name: 'SAF_FRONT_DOOR_ID'
    value: frontDoor.frontDoorId
  }
]

// GitHub (ADR-0081 sections 6 and 9): the portal mints the portal App's installation tokens with a JWT that Key Vault
// signs as AZURE_CLIENT_ID (GitHub App Key Signer on the key github-app-portal, bootstrap.bicep); no secret. The
// rest as adoEnv. Verify in sandbox: GH-22.
var githubEnv = [
  {
    name: 'PORT'
    value: string(port)
  }
  {
    name: 'AZURE_CLIENT_ID'
    value: identityClientId
  }
  {
    name: 'SAF_TENANT_ID'
    value: settings.tenantId
  }
  {
    name: 'SAF_PORTAL_CLIENT_ID'
    value: settings.portalClientId
  }
  {
    name: 'SAF_CONFIG_SOURCE'
    value: 'github'
  }
  {
    name: 'SAF_GITHUB_HOST'
    value: settings.?github.?host ?? ''
  }
  {
    name: 'SAF_GITHUB_ORGANIZATION'
    value: settings.?github.?organization ?? ''
  }
  {
    name: 'SAF_GITHUB_REPOSITORY'
    value: settings.?github.?repository ?? ''
  }
  {
    name: 'SAF_GITHUB_BRANCH'
    value: settings.?github.?branch ?? ''
  }
  {
    name: 'SAF_GITHUB_APP_CLIENT_ID'
    value: settings.?github.?appClientId ?? ''
  }
  {
    name: 'SAF_GITHUB_APP_KEY_VAULT_URI'
    value: settings.?github.?appKeyVaultUri ?? ''
  }
  {
    name: 'SAF_DATABASE_HOST'
    value: settings.databaseHost
  }
  {
    name: 'SAF_DATABASE_NAME'
    value: settings.databaseName
  }
  {
    name: 'SAF_SMTP_PASSWORD_VAULT_URI'
    value: settings.smtpPasswordVaultUri
  }
  {
    name: 'SAF_FRONT_DOOR_ID'
    value: frontDoor.frontDoorId
  }
]

var portalEnv = settings.configSource == 'github' ? githubEnv : adoEnv

resource portal 'Microsoft.App/containerApps@2025-01-01' = {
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
      identitySettings: [
        {
          identity: identityId
          lifecycle: 'All'
        }
      ]
      registries: [
        {
          server: registryLoginServer
          identity: identityId
        }
      ]
      secrets: []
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
          name: 'portal'
          image: '${registryLoginServer}/${imageRepository}@${imageDigest}'
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: portalEnv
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
                path: '/readyz'
                port: port
              }
              periodSeconds: 5
              failureThreshold: 3
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
    }
  }
}

output id string = portal.id
output name string = portal.name
output fqdn string = portal.properties.configuration.ingress.fqdn
