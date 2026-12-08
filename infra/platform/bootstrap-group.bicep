// A portal-only host's resource group content of bootstrap.bicep (ADR-0082 section 2, resource group scope):
// the provisioning identity's Contributor and conditioned RBAC Administrator on this group, rg-{prefix}-platform-{env}
// or rg-{prefix}-portal-{env}, instead of the subscription, so the host may share its subscription with services
// that aren't SAF's. The condition is the subscription-wide one of an environment with apps (ADR-0031, ADR-0043).

@description('Principal (object) ID of the provisioning identity.')
param principalId string

@description('Resource ID of the provisioning identity (seed of the assignment names, known before the identity exists).')
param principalResourceId string

@description('environments[].name of the portal-only host (descriptions).')
param environmentName string

@description('Resource IDs of the role definitions: Contributor and Role Based Access Control Administrator.')
param roleDefinitionIds {
  contributor: string
  rbacAdministrator: string
}

@description('The ABAC condition of the RBAC Administrator assignment (bootstrap.bicep rbacAdministratorCondition).')
param rbacAdministratorCondition string

resource contributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, principalResourceId, roleDefinitionIds.contributor)
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleDefinitionIds.contributor
    description: 'Azure provisioning identity of ${environmentName}, a portal-only host: the platform environment or the portal in this resource group only, no write right on the subscription (ADR-0082). Cannot delete locks.'
  }
}

resource rbacAdministrator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, principalResourceId, roleDefinitionIds.rbacAdministrator)
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleDefinitionIds.rbacAdministrator
    description: 'Azure provisioning identity of ${environmentName}, a portal-only host, in this resource group only: assign and remove the platform\'s own roles, the portal readers, Platform Job Secret Writer and the registry purge role for their one principal only (ABAC condition, ADR-0031, ADR-0043, ADR-0059, ADR-0082). Never Owner, User Access Administrator or RBAC Administrator.'
    condition: rbacAdministratorCondition
    conditionVersion: '2.0'
  }
}
