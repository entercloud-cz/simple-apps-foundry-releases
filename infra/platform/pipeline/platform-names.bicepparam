// Input of platform-names.bicep, set by scripts/platform/plat-lib.sh (plat_names environment) as one JSON value, the same
// one portal-names.bicepparam and demo-names.bicepparam read:
//   SAF_PLATFORM_NAMES_JSON={"prefix":"…","environmentNaming":{"convention":"legacy"|"role","role":"platform"|"apps","token":"…"},"modes":["externalOnly"|"externalHybrid", …],"vaultGeneration":0}
// This file takes prefix, environmentNaming and modes. Bicep reads and type-checks it when the file is compiled, so a
// missing variable or a wrong type fails before anything is evaluated.
using 'platform-names.bicep'

var input = json(readEnvironmentVariable('SAF_PLATFORM_NAMES_JSON'))

param prefix = input.prefix
param environmentNaming = input.environmentNaming
param modes = input.modes
