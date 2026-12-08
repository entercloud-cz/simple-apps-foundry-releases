// The only parameter file the platform pipeline of the demo's environment (\platform\platform-{demo.environment},
// default portal.hostEnvironment; ADR-0079) deploys demo.bicep with (deployment demo-{prefix}-{env}, Azure
// provisioning identity of that environment), only when instance.yaml demo.enabled is true.
//
// Input: SAF_DEMO_JSON, written by `platform environment demo-inputs --pass 1|2|auto` from instance.yaml and
// core's images/images.json (pass 1: demoImageDigest '' and demoClientId '', no Container App; pass 2: the
// saf-demo digest and demo.clientId, once the Easy Auth secret exists), `--secret present|absent` (whether
// easyauth-portal exists in the public environment vault, read by the pipeline through ARM:
// easyAuthSecretExists) and `--fd-ranges` (the AzureFrontDoor.Backend ranges the run resolved). Every value
// comes from that JSON: the CLI resolves schema defaults and fails on missing values, and Bicep type-checks the
// JSON when this file is compiled (keys it doesn't use are ignored). No other --parameters.

using '../demo.bicep'

var demo = json(readEnvironmentVariable('SAF_DEMO_JSON'))

param prefix = demo.prefix
param environmentName = demo.environmentName
param environmentNaming = demo.environmentNaming
param location = demo.location
param tenantId = demo.tenantId
param demoImageDigest = demo.demoImageDigest
param demoClientId = demo.demoClientId
param vaultGeneration = demo.vaultGeneration
param easyAuthSecretExists = demo.easyAuthSecretExists
param frontDoor = demo.frontDoor
param managedBy = demo.managedBy
param tags = demo.tags
