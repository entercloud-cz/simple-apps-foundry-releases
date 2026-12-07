// Naming test matrix (ADR-0020, ADR-0084). Compiles every exported naming function for each input case
// into outputs. infra/tests/check-naming.py evaluates this template locally with
// `bicep snapshot` (no Azure access) and asserts exact names, hash shapes and length limits.
// Not deployed anywhere.
//
// A case is one environment: its logical name `env` (shared scopes), its kind, and its naming input `azureNames`
// (convention, role, token; ADR-0084), which a legacy environment leaves out: then the convention is legacy, the role
// apps, and the token the environment's name. The names follow the value ADR-0084 section 5 gives them: the naming
// input (environment* functions), the token (R3, R4 names), the logical name (names in a shared scope). Which names a
// case has depends on its environment: every environment has the first group, and one that hosts apps (role `apps`) the
// network modes, the demo and the apps. The platform environment (role `platform`) hosts no app.

targetScope = 'subscription'

import * as naming from '../modules/naming/naming.bicep'

type environmentCase = {
  prefix: string
  env: string
  envKind: string // prod or nonprod; anything else fails in naming.bicep's kind() (a negative case)
  slug: string
  jobKey: string
  subscriptionId: string
  generation: int
  vaultGeneration: int
  host: string
  azureNames: naming.environmentNaming?
  scPurpose: string?
  customRole: string?
  networkMode: string?
  caeMode: string?
  dnsZone: string?
  cell: string?
  incarnation: int?
  role: string?
  githubSlug: string?
  githubAppRole: string?
  githubOrganization: string?
}

@description('Input cases: prefix, env (the logical name), envKind, slug, jobKey, subscriptionId, generation, vaultGeneration, host; azureNames (optional, default legacy with the env as its token) the environment\'s naming input, convention, role and token (ADR-0084); scPurpose (optional, default ado) feeds instanceServiceConnection, customRole (optional, default entra-deployment-operator) customRoleDefinitionGuid, networkMode (optional, default portal) the portal network names, caeMode (optional, default externalOnly) caeByMode, dnsZone (optional, default contoso.com) the record names of host in its DNS zone, cell (optional, default 02) the names of a later capacity cell (ADR-0053), incarnation (optional, default 0) the Entra registration\'s and the app groups\' uniqueName (ADR-0061), role (optional, default Reader) the app group\'s (ADR-0077), githubSlug (optional, default slug) the GitHub repository\'s and team\'s, githubAppRole (optional, default automation and portal) the GitHub App\'s and its key\'s, githubOrganization (optional, default contoso-it) the GitHub App\'s (ADR-0081).')
param cases environmentCase[]

// Placeholder tenant ID seeding the custom role definition GUIDs.
var tenantId = '00000000-0000-0000-0000-000000000001'

// The case's naming input, and its effective token (what replaces {env} in a name that keeps its form with the token).
func nv(c environmentCase) naming.environmentNaming => c.?azureNames ?? { convention: 'legacy', role: 'apps', token: c.env }

func tok(c environmentCase) string => nv(c).token

func hostsApps(c environmentCase) bool => nv(c).role == 'apps'

output names object[] = map(cases, c => {
  input: c
  platform: union({
    caePortal: naming.portalManagedEnvironment(c.prefix, tok(c))
    portalResourceGroup: naming.portalResourceGroup(c.prefix, tok(c))
    portalContainerApp: naming.portalContainerApp(c.prefix)
    portalPostgresServer: naming.portalPostgresServer(c.prefix, tok(c), c.subscriptionId)
    portalPostgresDatabase: naming.portalPostgresDatabase()
    pepPortalPostgres: naming.privateEndpoint(naming.portalPostgresServer(c.prefix, tok(c), c.subscriptionId), '')
    portalSqlServer: naming.portalSqlServer(c.prefix, tok(c), c.subscriptionId)
    portalSqlDatabase: naming.portalSqlDatabase()
    pepPortalSql: naming.privateEndpoint(naming.portalSqlServer(c.prefix, tok(c), c.subscriptionId), '')
    vnetPortal: naming.virtualNetwork(c.prefix, c.?networkMode ?? 'portal', tok(c))
    snetCaePortal: naming.subnet(c.prefix, 'cae', c.?networkMode ?? 'portal', tok(c))
    snetPepPortal: naming.subnet(c.prefix, 'pep', c.?networkMode ?? 'portal', tok(c))
    nsgCaePortal: naming.networkSecurityGroup(c.prefix, 'cae', c.?networkMode ?? 'portal', tok(c))
    nsgPepPortal: naming.networkSecurityGroup(c.prefix, 'pep', c.?networkMode ?? 'portal', tok(c))
    natGatewayPortal: naming.natGateway(c.prefix, c.?networkMode ?? 'portal', tok(c))
    natPublicIpPortal01: naming.natGatewayPublicIp(c.prefix, c.?networkMode ?? 'portal', tok(c), 1)
    dnsZoneLinkPortal: naming.privateDnsZoneLink(naming.virtualNetwork(c.prefix, c.?networkMode ?? 'portal', tok(c)))
    envVaultPublic: naming.environmentKeyVault(
      c.prefix,
      tok(c),
      'public',
      c.subscriptionId,
      '/subscriptions/${c.subscriptionId}/resourceGroups/${naming.environmentResourceGroup(c.prefix, nv(c))}',
      c.vaultGeneration
    )
    envVaultPrivate: naming.environmentKeyVault(
      c.prefix,
      tok(c),
      'private',
      c.subscriptionId,
      '/subscriptions/${c.subscriptionId}/resourceGroups/${naming.environmentResourceGroup(c.prefix, nv(c))}',
      c.vaultGeneration
    )
    envVaultPrivateNextGeneration: naming.environmentKeyVault(
      c.prefix,
      tok(c),
      'private',
      c.subscriptionId,
      '/subscriptions/${c.subscriptionId}/resourceGroups/${naming.environmentResourceGroup(c.prefix, nv(c))}',
      c.vaultGeneration + 1
    )
    envVaultPrivatePepHyb: naming.spokePrivateEndpoint(
      naming.environmentKeyVault(
        c.prefix,
        tok(c),
        'private',
        c.subscriptionId,
        '/subscriptions/${c.subscriptionId}/resourceGroups/${naming.environmentResourceGroup(c.prefix, nv(c))}',
        c.vaultGeneration
      ),
      'externalHybrid'
    )
    platformJobDbinitExt: naming.platformJob(c.prefix, 'dbinit', 'externalOnly')
    platformJobKvsetExt: naming.platformJob(c.prefix, 'kvset', 'externalOnly')
    platformJobKvsetHyb: naming.platformJob(c.prefix, 'kvset', 'externalHybrid')
    platformJobKvsetExtCell01: naming.cellPlatformJob(c.prefix, 'kvset', 'externalOnly', '01')
    platformJobKvsetExtCell: naming.cellPlatformJob(c.prefix, 'kvset', 'externalOnly', c.?cell ?? '02')
    platformJobDbinitHybCell: naming.cellPlatformJob(c.prefix, 'dbinit', 'externalHybrid', c.?cell ?? '02')
    entraProvisioningIdentity: naming.instanceIdentity(c.prefix, 'entra-provisioning')
    adoAutomationIdentity: naming.instanceIdentity(c.prefix, 'ado-automation')
    githubAutomationIdentity: naming.githubAutomationIdentity(c.prefix)
    githubAppKeySignerRoleName: naming.githubAppKeySignerRoleName(c.prefix)
    platformDeploymentOperatorRoleName: naming.platformDeploymentOperatorRoleName(c.prefix)
    githubPlatformConfigRepository: naming.githubPlatformConfigRepository(c.prefix)
    githubCoreRepository: naming.githubCoreRepository(c.prefix)
    githubPlatformTeam: naming.githubPlatformTeam(c.prefix)
    githubPlatformEnvironment: naming.githubPlatformEnvironment(c.env)
    githubWorkflowsRuleset: naming.githubWorkflowsRuleset(c.prefix)
    githubPlatformConfigRuleset: naming.githubPlatformConfigRuleset(c.prefix)
    githubPlatformConfigReviewRuleset: naming.githubPlatformConfigReviewRuleset(c.prefix)
    githubCoreTagsRuleset: naming.githubCoreTagsRuleset(c.prefix)
    githubCoreTagCreationRuleset: naming.githubCoreTagCreationRuleset(c.prefix)
    githubCallerFile: naming.githubCallerFile()
    githubInstanceProperty: naming.githubInstanceProperty()
    githubAppAutomation: naming.githubApp(c.?githubOrganization ?? 'contoso-it', c.prefix, c.?githubAppRole ?? 'automation')
    githubAppPortal: naming.githubApp(c.?githubOrganization ?? 'contoso-it', c.prefix, 'portal')
    githubAppAutomationLongOrganization: naming.githubApp('Contoso-EU-Holding-West', c.prefix, 'automation')
    githubAppPortalLongOrganization: naming.githubApp('Contoso-EU-Holding-West', c.prefix, 'portal')
    githubAppKeyAutomation: naming.githubAppKey(c.?githubAppRole ?? 'automation')
    githubAppKeyPortal: naming.githubAppKey('portal')
    githubPlatformPlanEnvironment: naming.githubPlatformPlanEnvironment(c.env)
    githubPlatformCredential: naming.githubPlatformCredential(c.env)
    githubPlatformPlanCredential: naming.githubPlatformPlanCredential(c.env)
    githubPlatformWorkflow: naming.githubPlatformWorkflow('contoso-it', c.prefix)
    portalIdentity: naming.instanceIdentity(c.prefix, 'portal')
    identitiesLock: naming.identitiesLock(c.prefix)
    entraResourceGroup: naming.entraResourceGroup(c.prefix)
    entraAuditAlertTier0: naming.entraAuditAlert(c.prefix, 'tier0')
    entraAuditAlertConsent: naming.entraAuditAlert(c.prefix, 'consent')
    provisioningServiceConnection: naming.provisioningServiceConnection(c.env)
    instanceServiceConnection: naming.instanceServiceConnection(c.?scPurpose ?? 'ado')
    entraServiceConnection: naming.instanceServiceConnection('entra')
    frontDoorPortalOriginGroup: naming.frontDoorPortalOriginGroup(tok(c))
    frontDoorPortalOrigin: naming.frontDoorPortalOrigin(tok(c))
    frontDoorPortalRoute: naming.frontDoorPortalRoute(tok(c))
    portalDeployment: naming.portalDeployment(c.prefix, tok(c))
    demoEasyAuthSecret: naming.demoEasyAuthSecret()
    demoDnsOwner: naming.demoDnsOwner()
    appDeployerRoleName: naming.appDeployerRoleName(c.prefix)
    appEnvironmentJoinerRoleName: naming.appEnvironmentJoinerRoleName(c.prefix)
    entraDeploymentOperatorRoleName: naming.entraDeploymentOperatorRoleName(c.prefix)
    platformJobSecretWriterRoleName: naming.platformJobSecretWriterRoleName(c.prefix)
    customRoleAppDeployer: naming.customRoleDefinitionGuid(tenantId, c.prefix, 'app-deployer')
    customRoleAppEnvironmentJoiner: naming.customRoleDefinitionGuid(tenantId, c.prefix, 'app-environment-joiner')
    customRoleEntraDeploymentOperator: naming.customRoleDefinitionGuid(tenantId, c.prefix, c.?customRole ?? 'entra-deployment-operator')
    customRolePlatformJobSecretWriter: naming.customRoleDefinitionGuid(tenantId, c.prefix, 'platform-job-secret-writer')
    customRoleGithubAppKeySigner: naming.githubAppKeySignerRoleGuid(tenantId, c.prefix)
    customRolePlatformDeploymentOperator: naming.platformDeploymentOperatorRoleGuid(tenantId, c.prefix)
    adoPlatformPipeline: naming.adoPlatformPipeline(c.env)
    adoPlatformEnvironment: naming.adoPlatformEnvironment(c.env)
    environmentResourceGroup: naming.environmentResourceGroup(c.prefix, nv(c))
    environmentIdentitiesResourceGroup: naming.environmentIdentitiesResourceGroup(c.prefix, nv(c))
    environmentProvisioningIdentity: naming.environmentProvisioningIdentity(c.prefix, nv(c))
    environmentJobIdentityRecov: naming.environmentJobIdentity(c.prefix, 'recov', nv(c))
    environmentJobIdentityDbinit: naming.environmentJobIdentity(c.prefix, 'dbinit', nv(c))
    environmentJobIdentityKvset: naming.environmentJobIdentity(c.prefix, 'kvset', nv(c))
    environmentLogAnalyticsWorkspace: naming.environmentLogAnalyticsWorkspace(c.prefix, nv(c))
    environmentDiagnosticSetting: naming.environmentDiagnosticSetting(c.prefix, nv(c))
    environmentActionGroup: naming.environmentActionGroup(c.prefix, nv(c))
    environmentActionGroupShortName: naming.environmentActionGroupShortName(c.prefix, nv(c))
    environmentContainerRegistry: naming.environmentContainerRegistry(c.prefix, nv(c), c.subscriptionId)
    environmentBackupVault: naming.environmentBackupVault(c.prefix, nv(c))
    environmentFrontDoorProfile: naming.environmentFrontDoorProfile(c.prefix, nv(c))
    environmentFrontDoorEndpoint: naming.environmentFrontDoorEndpoint(c.prefix, nv(c))
    environmentFrontDoorWafPolicy: naming.environmentFrontDoorWafPolicy(c.prefix, nv(c))
    environmentFrontDoorSecurityPolicy: naming.environmentFrontDoorSecurityPolicy(c.prefix, nv(c))
    environmentDeployment: naming.environmentDeployment(c.prefix, nv(c))
    bootstrapDeployment: naming.bootstrapDeployment(c.prefix, nv(c))
    environmentGithubAppKeysVault: naming.environmentGithubAppKeysVault(c.prefix, nv(c), c.subscriptionId)
    entraAuditDeployment: naming.entraAuditDeployment(c.prefix)
    dnsZoneResourceGroup: naming.dnsZoneResourceGroup(c.prefix)
    hostPortalEntraApplicationUniqueName: naming.hostPortalEntraApplicationUniqueName(c.prefix, nv(c))
    hostPortalCliEntraApplicationUniqueName: naming.hostPortalCliEntraApplicationUniqueName(c.prefix, nv(c))
    hostDemoEntraApplicationUniqueName: naming.hostDemoEntraApplicationUniqueName(c.prefix, nv(c), c.env)
    hostPortalEntraDeployment: naming.hostPortalEntraDeployment(nv(c))
    hostDemoEntraDeployment: naming.hostDemoEntraDeployment(nv(c), c.env)
  }, hostsApps(c) ? {
    privateDnsResourceGroupExt: naming.privateDnsResourceGroup(c.prefix, 'externalOnly', tok(c))
    privateDnsResourceGroupHyb: naming.privateDnsResourceGroup(c.prefix, 'externalHybrid', tok(c))
    caeExt: naming.managedEnvironment(c.prefix, 'externalOnly', tok(c))
    caeHyb: naming.managedEnvironment(c.prefix, 'externalHybrid', tok(c))
    caeInt: naming.managedEnvironment(c.prefix, 'internalOnly', tok(c))
    caeByMode: naming.managedEnvironment(c.prefix, c.?caeMode ?? 'externalOnly', tok(c))
    vnetExt: naming.virtualNetwork(c.prefix, 'externalOnly', tok(c))
    vnetHyb: naming.virtualNetwork(c.prefix, 'externalHybrid', tok(c))
    snetCaeExt: naming.subnet(c.prefix, 'cae', 'externalOnly', tok(c))
    snetPepHyb: naming.subnet(c.prefix, 'pep', 'externalHybrid', tok(c))
    nsgCaeHyb: naming.networkSecurityGroup(c.prefix, 'cae', 'externalHybrid', tok(c))
    nsgPepExt: naming.networkSecurityGroup(c.prefix, 'pep', 'externalOnly', tok(c))
    natGatewayExt: naming.natGateway(c.prefix, 'externalOnly', tok(c))
    natPublicIp01: naming.natGatewayPublicIp(c.prefix, 'externalOnly', tok(c), 1)
    natPublicIp16: naming.natGatewayPublicIp(c.prefix, 'externalOnly', tok(c), 16)
    hubPeeringHyb: naming.hubPeering(c.prefix, 'externalHybrid', tok(c))
    dnsZoneLinkHyb: naming.privateDnsZoneLink(naming.virtualNetwork(c.prefix, 'externalHybrid', tok(c)))
    caeExtCell01: naming.cellManagedEnvironment(c.prefix, 'externalOnly', tok(c), '01')
    caeExtCell: naming.cellManagedEnvironment(c.prefix, 'externalOnly', tok(c), c.?cell ?? '02')
    caeHybCell: naming.cellManagedEnvironment(c.prefix, 'externalHybrid', tok(c), c.?cell ?? '02')
    snetCaeExtCell01: naming.cellCaeSubnet(c.prefix, 'externalOnly', tok(c), '01')
    snetCaeHybCell: naming.cellCaeSubnet(c.prefix, 'externalHybrid', tok(c), c.?cell ?? '02')
    nsgCaeHybCell01: naming.cellCaeNetworkSecurityGroup(c.prefix, 'externalHybrid', tok(c), '01')
    nsgCaeHybCell: naming.cellCaeNetworkSecurityGroup(c.prefix, 'externalHybrid', tok(c), c.?cell ?? '02')
    githubAppEnvironment: naming.githubAppEnvironment(c.env)
    githubEntraEnvironment: naming.githubEntraEnvironment(c.env)
    entraEnvironmentResourceGroup: naming.entraEnvironmentResourceGroup(c.prefix, c.env)
    demoResourceGroup: naming.demoResourceGroup(c.prefix, tok(c))
    caeDemo: naming.demoManagedEnvironment(c.prefix, tok(c))
    demoContainerApp: naming.demoContainerApp(c.prefix, tok(c))
    demoIdentity: naming.demoIdentity(c.prefix, tok(c))
    demoDeployment: naming.demoDeployment(c.prefix, tok(c))
    frontDoorDemoOriginGroup: naming.frontDoorDemoOriginGroup(tok(c))
    frontDoorDemoOrigin: naming.frontDoorDemoOrigin(tok(c))
    frontDoorDemoRoute: naming.frontDoorDemoRoute(tok(c))
  } : {})
  app: hostsApps(c) ? {
    appResourceGroup: naming.appResourceGroup(c.prefix, c.slug, tok(c))
    slugCompact: naming.slugCompact(c.slug)
    hash6: naming.hash6(c.subscriptionId, naming.appResourceGroup(c.prefix, c.slug, tok(c)), c.generation)
    containerApp: naming.containerApp(c.slug)
    containerAppJob: naming.containerAppJob(c.slug, c.jobKey)
    runtimeIdentity: naming.runtimeIdentity(c.prefix, c.slug, tok(c))
    deliveryIdentity: naming.deliveryIdentity(c.prefix, c.slug, tok(c))
    easyAuthIdentity: naming.easyAuthIdentity(c.prefix, c.slug, tok(c))
    deliveryFederatedCredential: naming.deliveryFederatedCredential(c.slug, c.env)
    containerRegistry: naming.containerRegistry(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    appKeyVault: naming.appKeyVault(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    appKeyVaultNextGeneration: naming.appKeyVault(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation + 1)
    storageAccount: naming.storageAccount(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    websiteStorageAccount: naming.websiteStorageAccount(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    websiteDraftStorageAccount: naming.websiteDraftStorageAccount(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    websiteReleaseContainer: naming.websiteReleaseContainer()
    postgresServer: naming.postgresServer(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    postgresDatabase: naming.postgresDatabase(c.slug)
    sqlServer: naming.sqlServer(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation)
    sqlDatabase: naming.sqlDatabase(c.slug)
    pepPostgres: naming.privateEndpoint(naming.postgresServer(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation), '')
    pepVault: naming.privateEndpoint(naming.appKeyVault(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation), '')
    pepSql: naming.privateEndpoint(naming.sqlServer(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation), '')
    pepVaultPortal: naming.portalPrivateEndpoint(naming.appKeyVault(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation))
    pepStorageBlob: naming.privateEndpoint(naming.storageAccount(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation), 'blob')
    pepStorageBlobNic: naming.privateEndpointNic(naming.privateEndpoint(naming.storageAccount(c.prefix, c.slug, tok(c), c.subscriptionId, c.generation), 'blob'))
    applicationInsights: naming.applicationInsights(c.slug, tok(c))
    actionGroup: naming.actionGroup(c.slug, tok(c))
    actionGroupShortName: naming.actionGroupShortName(c.slug, tok(c))
    metricAlertRestarts: naming.metricAlert(c.slug, 'restarts', tok(c))
    metricAlertPgCredits: naming.metricAlert(c.slug, 'pgcredits', tok(c))
    budget: naming.budget(c.slug, tok(c))
    registryRepository: naming.registryRepository(c.slug)
    easyAuthSecret: naming.easyAuthSecret(c.slug)
    frontDoorOriginGroup: naming.frontDoorOriginGroup(c.slug, tok(c))
    frontDoorOrigin: naming.frontDoorOrigin(c.slug, tok(c))
    frontDoorRoute: naming.frontDoorRoute(c.slug, tok(c))
    frontDoorCustomDomain: naming.frontDoorCustomDomain(c.host)
    frontDoorValidationRecord: naming.frontDoorValidationRecord(c.host)
    dnsHostRecord: naming.dnsRelativeRecordName(c.host, c.?dnsZone ?? 'contoso.com')
    dnsValidationRecord: naming.dnsRelativeRecordName(naming.frontDoorValidationRecord(c.host), c.?dnsZone ?? 'contoso.com')
    provisioningDeployment: naming.provisioningDeployment(c.slug, tok(c))
    releaseDeployment: naming.releaseDeployment(c.slug)
    frontDoorDeployment: naming.frontDoorDeployment(c.slug, tok(c))
    entraDeployment: naming.entraDeployment(c.slug, c.env)
    entraApplicationUniqueName: naming.entraApplicationUniqueName(c.prefix, c.slug, c.env, c.?incarnation ?? 0)
    portalEndpointDeployment: naming.portalEndpointDeployment(c.slug, c.env)
    entraApplicationDisplayName: naming.entraApplicationDisplayName('Hotel Inventory', c.env, c.envKind)
    appGroupUniqueName: naming.appGroupUniqueName(c.prefix, c.slug, c.envKind, c.?role ?? 'Reader', c.?incarnation ?? 0)
    appGroupDisplayName: naming.appGroupDisplayName('SAF - App', 'Hotel Inventory', c.envKind, 'Reader')
    adoServiceConnection: naming.adoServiceConnection(c.slug, c.env)
    adoEnvironment: naming.adoEnvironment(c.slug, c.env)
    adoDeliveryPipeline: naming.adoDeliveryPipeline(c.slug)
    githubRepository: naming.githubRepository(c.prefix, c.?githubSlug ?? c.slug)
    githubAppTeam: naming.githubAppTeam(c.prefix, c.?githubSlug ?? c.slug)
  } : {}
})
