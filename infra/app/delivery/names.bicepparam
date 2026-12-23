// Input of names.bicep (provisioning's names; the delivery's are delivery-names.bicep), set by prov-lib.sh (prov_names)
// as one JSON value:
//   SAF_NAMES_JSON={"prefix":"…","slug":"…","environmentName":"…",
//                   "environmentNaming":{"convention":"legacy"|"role","role":"apps"|"platform","token":"…"},
//                   "generation":null|<int>
//                   [,"networkMode":"externalOnly"|"externalHybrid"][,"cell":"01".."99"]
//                   [,"hostNaming":{"convention":…,"role":…,"token":…}][,"vaultName":"…"]
//                   [,"vaultGeneration":<int>][,"externalOnlyNetwork":"managed"|"vnet"]
//                   [,"incarnation":<int>]}
// environmentNaming is the environment's naming input (ADR-0084: `platform pipeline instance-env` azureNames, from
// instance.yaml; never from an app repository). It has no default: a missing one fails before anything is evaluated.
// Bicep reads and type-checks the JSON when the file is compiled, so a missing variable or a wrong
// type fails before anything is evaluated. networkMode, cell, hostNaming (the naming input of portal.hostEnvironment),
// vaultName, vaultGeneration, externalOnlyNetwork and incarnation are optional (null when absent; incarnation is
// app.yaml's, ADR-0061, and names the Entra application's uniqueName).
using 'names.bicep'

var input = union({ networkMode: null, cell: null, hostNaming: null, vaultName: null, vaultGeneration: null, externalOnlyNetwork: null, incarnation: null }, json(readEnvironmentVariable('SAF_NAMES_JSON')))

param prefix = input.prefix
param slug = input.slug
param environmentName = input.environmentName
param environmentNaming = input.environmentNaming
param generation = input.generation
param networkMode = input.networkMode
param cell = input.cell
param hostNaming = input.hostNaming
param vaultName = input.vaultName
param vaultGeneration = input.vaultGeneration
param externalOnlyNetwork = input.externalOnlyNetwork
param incarnation = input.incarnation
