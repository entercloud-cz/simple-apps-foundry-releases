// Names the app delivery pipeline needs (pipelines/shared/scripts/release-lib.sh saf_names, for deploy.sh, preview.sh and
// website-deploy.sh). Not deployed: the jobs evaluate it offline with
//   bicep snapshot delivery-names.bicepparam --subscription-id <environment subscription> --location <region>
// and read `outputs`, so delivery takes every name from naming.bicep too (ADR-0020, AGENTS.md rule 6). Called twice:
// without generation (resource group and release record), then with the generation from the release record
// (registry); a website's delivery passes app.yaml's generation (websiteStorageAccount and websiteDraftStorageAccount,
// ADR-0080). The provisioning pipeline evaluates names.bicep in this folder: one template for both pipelines came within
// two of ARM's 64 functions (US17.31), so each holds only the names its pipeline reads, and a name both read is in both.
//
// Which value each name takes (ADR-0084 section 5, as landing-zone.bicep and release.bicep name them): an app's names take
// the token of the environment's naming input (environmentNaming; the environment's name when legacy); the names in a
// scope the environments share (Azure DevOps) take the logical name environmentName. The naming input comes from
// instance.yaml through `platform pipeline instance-env` (a platform-owned source, hard rule 3), never from the app's
// repository.

targetScope = 'subscription'

import {
  adoEnvironment as nameAdoEnvironment
  adoServiceConnection as nameAdoServiceConnection
  appResourceGroup as nameAppResourceGroup
  containerApp as nameContainerApp
  containerRegistry as nameContainerRegistry
  environmentNaming as environmentNamingType
  environmentToken as nameEnvironmentToken
  githubAppDraftEnvironment as nameGithubAppDraftEnvironment
  githubAppEnvironment as nameGithubAppEnvironment
  githubAppPreviewEnvironment as nameGithubAppPreviewEnvironment
  registryReleaseRepository as nameRegistryReleaseRepository
  registryRepository as nameRegistryRepository
  releaseDeployment as nameReleaseDeployment
  websiteDraftStorageAccount as nameWebsiteDraftStorageAccount
  websiteReleaseContainer as nameWebsiteReleaseContainer
  websiteStorageAccount as nameWebsiteStorageAccount
} from '../../modules/naming/naming.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@minLength(3)
@maxLength(20)
param slug string

@description('environments[].name: the environment\'s logical name, for the names in a scope the environments share (ADR-0084 section 5).')
@minLength(2)
@maxLength(8)
param environmentName string

@description('The environment\'s naming input (ADR-0084 sections 2 and 3: convention, role, token), `platform pipeline instance-env` azureNames from instance.yaml. Its token takes the place of the name in an app\'s names; in the legacy convention it must be the environment\'s name.')
param environmentNaming environmentNamingType

@description('App generation from the release record (a website: app.yaml\'s); null when only the resource group is needed.')
@minValue(0)
param generation int?

// ADR-0084 section 8: the platform environment hosts no app, so no app is delivered there. The pipeline stops before
// (release-lib.sh on hostsApps, validate-run); the template refuses it on its own too.
var appEnvironmentName = environmentName == 'platform'
  ? fail('delivery-names.bicep: the platform environment hosts no app, so no app is delivered there (ADR-0084 section 8).')
  : environmentName

// ADR-0084 section 5: the token of the environment's naming input, through naming.bicep's guards of that input (a known
// convention and role, the platform environment never legacy, a valid token), as the environment's own names apply them. In
// the legacy convention it is the environment's name, so a naming input that says otherwise names another environment's
// resources and stops here.
var token = environmentNaming.convention == 'legacy' && environmentNaming.token != appEnvironmentName
  ? fail('delivery-names.bicep: environmentNaming.token must be the environment\'s name in the legacy convention (ADR-0084 section 2).')
  : nameEnvironmentToken(environmentNaming)

output appResourceGroup string = nameAppResourceGroup(prefix, slug, token)
output releaseDeployment string = nameReleaseDeployment(slug)
output containerApp string = nameContainerApp(slug)
output registryRepository string = nameRegistryRepository(slug)
@description('The repository of the app\'s release records in the same registry (ADR-0081 section 4): release-record.sh pushes, imports and reads them there.')
output registryReleaseRepository string = nameRegistryReleaseRepository(slug)
output adoEnvironment string = nameAdoEnvironment(slug, appEnvironmentName)
output adoServiceConnection string = nameAdoServiceConnection(slug, appEnvironmentName)
@description('On a GitHub instance, the GitHub environment of the app\'s or website\'s repository its delivery job runs in (ADR-0090 section 5): {env}. The logical name, as the Azure DevOps names: the repository is the app\'s own.')
output githubEnvironment string = nameGithubAppEnvironment(appEnvironmentName)
@description('A website\'s draft on a GitHub instance (ADR-0090 section 9): the GitHub environment {env}-draft its publish of the branch draft runs in.')
output githubDraftEnvironment string = nameGithubAppDraftEnvironment(appEnvironmentName)
@description('An app\'s what-if before a reviewed promotion on a GitHub instance (ADR-0090 section 11): the GitHub environment {env}-preview its preview job runs in.')
output githubPreviewEnvironment string = nameGithubAppPreviewEnvironment(appEnvironmentName)
output containerRegistry string? = generation == null
  ? null
  : nameContainerRegistry(prefix, slug, token, subscription().subscriptionId, generation ?? 0)
@description('A public website\'s storage account (ADR-0080), as website.bicep names it; null without generation: the website\'s delivery uploads to its $web container.')
output websiteStorageAccount string? = generation == null
  ? null
  : nameWebsiteStorageAccount(prefix, slug, token, subscription().subscriptionId, generation ?? 0)
@description('A public website\'s draft storage account (ADR-0080 amended 2026-11-29), as website.bicep names it; null without generation: a push to the branch draft uploads to its $web.')
output websiteDraftStorageAccount string? = generation == null
  ? null
  : nameWebsiteDraftStorageAccount(prefix, slug, token, subscription().subscriptionId, generation ?? 0)
@description('The private container of a website\'s storage accounts (live and draft) that holds the delivery\'s release marker (ADR-0080).')
output websiteReleaseContainer string = nameWebsiteReleaseContainer()
