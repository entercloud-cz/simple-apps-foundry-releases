// The only parameter file of the hosted portal demo's Entra app registration (infra/entra/demo-registration.bicep,
// ADR-0079): deployment entra-portal--demo in rg-{prefix}-entra (a legacy host: entra-portal-{env}--demo, env = demo.environment, else portal.hostEnvironment; ADR-0084 section 9), run by a
// person with Cloud Application Administrator or Application Administrator through
// infra/platform/instance/instance.sh demo-registration (validate by default: Graph has no what-if), only when
// instance.yaml demo.enabled is true.
//
// Input: SAF_INSTANCE_JSON, written by `platform instance inputs demo-registration` from instance.yaml (the
// demo's host name and access group, resolved as the platform pipeline resolves them). Every value comes from
// that JSON, and Bicep type-checks it when this file is compiled (keys it doesn't use are ignored). No other
// --parameters.

using '../../entra/demo-registration.bicep'

var instance = json(readEnvironmentVariable('SAF_INSTANCE_JSON'))

param prefix = instance.prefix
param environmentName = instance.environmentName
param environmentKind = instance.environmentKind
param hostNaming = instance.hostNaming
param productName = instance.productName
param demoHostName = instance.demoHostName
param accessGroupId = instance.accessGroupId
param tenantId = instance.tenantId
