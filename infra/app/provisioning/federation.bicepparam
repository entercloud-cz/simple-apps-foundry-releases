// The only parameter file the provisioning pipeline deploys github-federation.bicep with: the delivery identity's
// GitHub credentials of one app or website in one environment of a GitHub instance (the unit federation, deployment
// fed-{slug}-{env} in the app's resource group, ADR-0090 section 11).
//
// Input: SAF_FEDERATION_JSON, written by `platform provisioning inputs --step federation` from instance.yaml and
// apps/{slug}/app.yaml (the GitHub environments of the app's repository whose jobs sign in as the identity, and each
// one's claimsMatchingExpression) with the repository's IDs from the unit github's phase repository in the same run,
// never from a record. An app's JSON has website null; a public website's (ADR-0080) has website ({generation}).

using '../github-federation.bicep'

var federation = json(readEnvironmentVariable('SAF_FEDERATION_JSON'))

param prefix = federation.prefix
param environmentName = federation.environmentName
param environmentNaming = federation.environmentNaming
param slug = federation.slug
param issuer = federation.issuer
param organization = federation.organization
param repositoryId = federation.repositoryId
param ownerId = federation.ownerId
param credentials = federation.credentials
param website = federation.website
