// Input of portal-names.bicep, set by scripts/platform/plat-lib.sh (plat_names portal) as one JSON value, the same one
// platform-names.bicepparam reads (see there): this file takes prefix, environmentNaming and vaultGeneration. Bicep reads
// and type-checks it when the file is compiled, so a missing variable or a wrong type fails before anything is evaluated.
using 'portal-names.bicep'

var input = json(readEnvironmentVariable('SAF_PLATFORM_NAMES_JSON'))

param prefix = input.prefix
param environmentNaming = input.environmentNaming
param vaultGeneration = input.vaultGeneration
