// Entra app registration of the hosted portal demo (ADR-0079): ONE registration for Easy Auth on the demo's
// Container App, once per instance, for the demo's environment (demo.environment, else portal.hostEnvironment), only when
// instance.yaml demo.enabled is true. Microsoft Graph Bicep v1.0 (GA).
//
// Who and when: a HUMAN with Cloud Application Administrator or Application Administrator in the tenant
// (creates the registration and its service principal, assigns the access group, grants tenant-wide consent
// for the sign-in scopes) who may also create deployments in rg-{prefix}-entra, through
// `infra/platform/instance/instance.sh demo-registration` (validate by default: Graph has no what-if). Then
// `instance.sh demo-secret --apply` writes its Easy Auth client secret (Graph Bicep can't create passwords)
// and `instance.sh sync --apply` puts the client ID into instance.yaml demo.clientId. Deployment
// hostDemoEntraDeployment (entra-portal--demo in the role convention, entra-portal-{env}--demo for a legacy host), into
// rg-{prefix}-entra. Re-run it when demo.hostName or the access group changes.
//
// - application: uniqueName {prefix}-portal--demo ({prefix}-portal-{env}--demo of a legacy host, ADR-0084 section 9; an
//   immutable idempotency key; never an app's or the
//   portal's: a slug never contains --), single tenant (AzureADMyOrg: guests of other tenants are refused by
//   the issuer, members by the assignment below).
//   - Web platform only, the one redirect URI https://{demoHostName}/.auth/login/aad/callback (Easy Auth's
//     callback behind Front Door, ADR-0009), and ID tokens (Easy Auth needs them). No SPA, no public client,
//     no identifier URI, no API scope, no app role, no groups claim.
//   - Delegated Microsoft Graph permissions, nothing else: openid, profile and email (what Easy Auth asks for
//     at sign-in, as every app registration, ADR-0023 amendment) and User.Read (the signed-in profile). The
//     demo calls no API: Easy Auth keeps no token store, so no access token is ever kept.
//   - No password and no key credential here: the Easy Auth client secret is added by instance.sh
//     demo-secret through the kvset job (ADR-0035), as for apps.
// - service principal with appRoleAssignmentRequired TRUE: only the assigned group signs in.
// - appRoleAssignedTo: the access group (demo.accessGroup, else authentication.allEmployeesGroup) on the
//   default role 00000000-0000-0000-0000-000000000000, always on THIS service principal.
// - oauth2PermissionGrant (AllPrincipals) for exactly those four scopes on Microsoft Graph, so no one sees a
//   consent prompt. Nothing else is ever granted here.
//
// Not declarative: removing the group assignment when the access group changes (delete the old one by hand),
// deleting the registration when the demo is turned off (by hand, ADR-0079). Graph resources have no
// what-if: `validate` and the reviewed parameter file are the preview. Verify in sandbox: DEMO-1.

extension microsoftGraphV1

import {
  entraApplicationDisplayName as nameEntraApplicationDisplayName
  environmentNaming as environmentNamingType
  hostDemoEntraApplicationUniqueName as nameHostDemoEntraApplicationUniqueName
} from '../modules/naming/naming.bicep'
import {
  environmentKind as environmentKindType
} from '../modules/types.bicep'

@minLength(2)
@maxLength(8)
param prefix string

@description('The demo\'s environment (instance.yaml demo.environment, else portal.hostEnvironment), where it runs, by its logical name: a legacy host\'s uniqueName and display name name it.')
@minLength(2)
@maxLength(8)
param environmentName string

@description('Kind of the demo\'s environment (a legacy host\'s display name gets " ({env})" outside prod).')
param environmentKind environmentKindType

@description('The portal host environment\'s naming input (ADR-0084 section 9), not the demo environment\'s: the instance\'s own registrations follow the host\'s convention. Role convention: {prefix}-portal--demo and the display name without " ({env})"; a legacy host keeps {prefix}-portal-{demoEnv}--demo and its display name.')
param hostNaming environmentNamingType

@description('instance.yaml productName: the display name is "{productName} portal demo".')
@minLength(1)
param productName string

@description('The demo\'s public host name (instance.yaml demo.hostName, else demo.{the default DNS zone that allows the demo\'s environment}). Host name only, lowercase, no scheme, port or path.')
@minLength(1)
param demoHostName string

@description('Object ID of the Entra group whose members may sign in: instance.yaml demo.accessGroup, else authentication.allEmployeesGroup.')
param accessGroupId string

@description('Entra tenant ID (instance.yaml tenantId). Must be the tenant of this deployment.')
param tenantId string

// Microsoft Graph and the delegated scopes of the demo's sign-in (Graph permissions reference,
// https://learn.microsoft.com/en-us/graph/permissions-reference).
var graphAppId = '00000003-0000-0000-c000-000000000000'
var signInScopes = [
  {
    value: 'openid'
    id: '37f7f235-527c-4136-accd-4a02d197296e'
  }
  {
    value: 'profile'
    id: '14dad69e-099b-42c9-810b-d002981feec1'
  }
  {
    value: 'email'
    id: '64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0'
  }
  {
    value: 'User.Read'
    id: 'e1fe6dd8-ba31-4d61-89e7-88639da4683d'
  }
]

// The default app role: assignment without an app role (the application defines none).
var defaultAppRoleId = '00000000-0000-0000-0000-000000000000'

func isGuid(value string) bool =>
  length(value) == 36 && empty(filter(
    range(0, min(length(value), 36)),
    i => contains([8, 13, 18, 23], i) ? substring(toLower(value), i, 1) != '-' : !contains('0123456789abcdef', substring(toLower(value), i, 1))
  ))

var inputErrors = filter(
  [
    contains(demoHostName, '*') || contains(demoHostName, '/') || contains(demoHostName, ':') || demoHostName != toLower(demoHostName) || length(split(demoHostName, '.')) < 3
      ? 'demoHostName must be a plain lowercase host name with at least three labels: no wildcard, scheme, port or path.'
      : ''
    !isGuid(accessGroupId)
      ? 'accessGroupId must be a GUID: the object ID of the Entra group that may sign in (demo.accessGroup or authentication.allEmployeesGroup).'
      : ''
    !isGuid(tenantId) || toLower(tenantId) != toLower(tenant().tenantId)
      ? 'tenantId "${tenantId}" is not the tenant of this deployment (${tenant().tenantId}).'
      : ''
  ],
  message => !empty(message)
)
var uniqueName = empty(inputErrors)
  ? nameHostDemoEntraApplicationUniqueName(prefix, hostNaming, environmentName)
  : fail('demo-registration.bicep: ${join(inputErrors, ' ')}')

// The role convention drops " ({env})" from the display name (ADR-0084 section 9): the title alone, which the display name
// function gives for the kind prod. A legacy host keeps its display name.
var displayKind = hostNaming.convention == 'role' ? 'prod' : environmentKind

resource application 'Microsoft.Graph/applications@v1.0' = {
  uniqueName: uniqueName
  displayName: nameEntraApplicationDisplayName('${productName} portal demo', environmentName, displayKind)
  notes: 'Hosted portal demo of the ${productName} instance ${prefix}: sign-in only, fictional data (ADR-0079). Managed by infra/entra/demo-registration.bicep; change it there.'
  signInAudience: 'AzureADMyOrg'
  web: {
    redirectUris: [
      'https://${demoHostName}/.auth/login/aad/callback'
    ]
    implicitGrantSettings: {
      enableIdTokenIssuance: true
    }
  }
  requiredResourceAccess: [
    {
      resourceAppId: graphAppId
      resourceAccess: map(signInScopes, s => {
        id: s.id
        type: 'Scope'
      })
    }
  ]
}

resource servicePrincipal 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: application.appId
  appRoleAssignmentRequired: true
}

resource graphServicePrincipal 'Microsoft.Graph/servicePrincipals@v1.0' existing = {
  appId: graphAppId
}

// Consent for the sign-in scopes, granted once for all users (no consent prompt). Nothing else.
resource signInConsent 'Microsoft.Graph/oauth2PermissionGrants@v1.0' = {
  clientId: servicePrincipal.id
  consentType: 'AllPrincipals'
  resourceId: graphServicePrincipal.id
  scope: join(map(signInScopes, s => s.value), ' ')
}

// Only the members of this group sign in (appRoleAssignmentRequired).
resource accessGroupAssignment 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: defaultAppRoleId
  principalId: toLower(accessGroupId)
  resourceId: servicePrincipal.id
}

@description('Client ID of the registration: instance.yaml demo.clientId (platform instance sync), demo.bicep parameter demoClientId.')
output clientId string = application.appId
output applicationObjectId string = application.id
output servicePrincipalId string = servicePrincipal.id
@description('The one redirect URI (Easy Auth\'s callback on the demo\'s host name).')
output redirectUri string = 'https://${demoHostName}/.auth/login/aad/callback'
