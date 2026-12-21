// Names the provisioning workflow of a GitHub instance needs of its portal host environment
// (pipelines/shared/scripts/provisioning/prov-lib.sh prov_app_keys_vault; ADR-0090 section 5, "The App keys vault").
// Not deployed: the jobs that sign as the automation App (the plan's read of GitHub, github_repository and
// github_delivery) evaluate it offline with
//   bicep snapshot github-names.bicepparam --subscription-id <the host's subscription> --location <its region>
// and read `outputs`, so the vault's name comes from naming.bicep (ADR-0020), the one bootstrap.bicep gives the vault it
// makes, and no variable or secret carries it. A template of its own: platform-names.bicep is near ARM's 64 functions.

targetScope = 'subscription'

import {
  environmentGithubAppKeysVault as nameEnvironmentGithubAppKeysVault
  environmentNaming as environmentNamingType
} from '../../modules/naming/naming.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@description('The portal host environment\'s naming input (ADR-0084): its convention, role and token, as `platform pipeline instance-env` gives them (azureNames).')
param environmentNaming environmentNamingType

// The vault of the instance's two GitHub App keys, in the host's identities group (ADR-0081 section 6). Its URI is
// https://<name>.vault.azure.net/, the only form `platform github` takes (--vault-uri).
output githubAppKeysVault string = nameEnvironmentGithubAppKeysVault(prefix, environmentNaming, subscription().subscriptionId)
