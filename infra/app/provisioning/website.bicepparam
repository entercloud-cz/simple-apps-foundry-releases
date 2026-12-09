// The only parameter file the provisioning pipeline deploys website.bicep with: the landing zone of a
// public website (kind: website in app.yaml, ADR-0080; deployment lz-{slug}-{env}, Azure provisioning
// identity). The unit is the same `lz` as an app's.
//
// Input: SAF_LZ_JSON, written by `platform provisioning inputs --step lz` for a website from
// instance.yaml, apps/{slug}/app.yaml and the run's state (ADO federation issuer/subject, the budget
// start date). Every value comes from that JSON: the CLI resolves defaults and fails on missing runtime
// values, and Bicep type-checks the JSON when this file is compiled (keys it doesn't use are ignored).
// No other --parameters.

using '../website.bicep'

var lz = json(readEnvironmentVariable('SAF_LZ_JSON'))

param prefix = lz.prefix
param environmentName = lz.environmentName
param environmentNaming = lz.environmentNaming
param environmentKind = lz.environmentKind
param location = lz.location
param slug = lz.slug
param generation = lz.generation
param owner = lz.owner
param deputy = lz.deputy
param developers = lz.developers
param alertEmails = lz.alertEmails
param budget = lz.budget
param deliveryFederation = lz.deliveryFederation
param website = lz.website
param managedBy = lz.managedBy
param costCenter = lz.costCenter
param portalIdentityPrincipalId = lz.portalIdentityPrincipalId
