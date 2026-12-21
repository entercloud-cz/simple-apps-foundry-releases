// Fictional Contoso instance: the hosted portal demo (ADR-0079) in its default environment, the portal host `prod`
// (config/examples/instance.example.yaml, with its commented `demo` block turned on), deployed with
// infra/platform/demo.bicep (infra/README.md#hosted-portal-demo). Placeholder IDs only. The platform
// pipeline deploys it through infra/platform/pipeline/demo.bicepparam; this hand-written file is the
// reference and break-glass: check-infra.py checks that the pipeline's example input
// (pipeline/examples/contoso-prod.demo.json) predicts exactly its resources.
//
// Pass 1: SAF_DEMO_IMAGE_DIGEST unset or empty (no Container App). Pass 2: SAF_DEMO_IMAGE_DIGEST = the
// saf-demo digest of images/images.json, imported into the platform registry, SAF_DEMO_CLIENT_ID = the client
// ID of the demo registration (infra/entra/demo-registration.bicep) and SAF_DEMO_SECRET=present (the Easy
// Auth secret easyauth-portal exists in the public environment vault: instance.sh demo-secret).
using '../demo.bicep'

param prefix = 'contoso'
param environmentName = 'prod'
param environmentNaming = {
  convention: 'legacy'
  role: 'apps'
  token: 'prod'
}
param location = 'westeurope'
param tenantId = '00000000-0000-0000-0000-000000000001'
param demoImageDigest = readEnvironmentVariable('SAF_DEMO_IMAGE_DIGEST', '')
param demoClientId = readEnvironmentVariable('SAF_DEMO_CLIENT_ID', '')
param vaultGeneration = 0
param easyAuthSecretExists = readEnvironmentVariable('SAF_DEMO_SECRET', '') == 'present'
// demo.{the default zone contoso.com}, through the managed Front Door profile afd-contoso-prod. The zone is in
// another subscription, so its two records are made by hand (output frontDoor.dnsRecords). The ranges stand
// in for the AzureFrontDoor.Backend IPv4 prefixes (RFC 5737).
param frontDoor = {
  hostName: 'demo.contoso.com'
  dnsZoneId: ''
  backendIpRanges: [
    '192.0.2.0/24'
    '198.51.100.0/24'
  ]
}
param managedBy = 'SAF'
// As the platform pipeline: no extra tags (Environment and ManagedBy are always set).
param tags = {}
