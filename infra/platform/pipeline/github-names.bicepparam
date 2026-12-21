// Input of github-names.bicep, set by pipelines/shared/scripts/provisioning/prov-lib.sh (prov_app_keys_vault) as one
// JSON value:
//   SAF_GITHUB_NAMES_JSON={"prefix":"…","environmentNaming":{"convention":"legacy"|"role","role":"platform"|"apps","token":"…"}}
// Bicep reads and type-checks it when the file is compiled, so a missing variable or a wrong type fails before anything
// is evaluated.
using 'github-names.bicep'

var input = json(readEnvironmentVariable('SAF_GITHUB_NAMES_JSON'))

param prefix = input.prefix
param environmentNaming = input.environmentNaming
