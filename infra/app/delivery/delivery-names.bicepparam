// Input of delivery-names.bicep, set by release-lib.sh (saf_names) as one JSON value:
//   SAF_NAMES_JSON={"prefix":"…","slug":"…","environmentName":"…",
//                   "environmentNaming":{"convention":"legacy"|"role","role":"apps"|"platform","token":"…"},
//                   "generation":null|<int>}
// environmentNaming is the environment's naming input (ADR-0084: `platform pipeline instance-env` azureNames, from
// instance.yaml; never from an app repository). No key has a default: Bicep reads and type-checks the JSON when the file
// is compiled, so a missing variable, a missing key or a wrong type fails before anything is evaluated.
using 'delivery-names.bicep'

var input = json(readEnvironmentVariable('SAF_NAMES_JSON'))

param prefix = input.prefix
param slug = input.slug
param environmentName = input.environmentName
param environmentNaming = input.environmentNaming
param generation = input.generation
