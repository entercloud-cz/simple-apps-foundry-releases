// Naming module (ADR-0020, docs/architecture/overview.md#naming).
//
// Every Azure, Entra and Azure DevOps name the platform creates is computed here, and nowhere
// else (lessons-from-v1: "Names are computed in exactly one place"). Templates import the
// functions they need:
//
//   import { appResourceGroup, containerApp } from '../modules/naming/naming.bicep'
//
// Inputs (all immutable once used):
//   prefix  instance prefix, 2-8, ^[a-z][a-z0-9]{1,7}$
//   env     environment name, 2-8, ^[a-z][a-z0-9]{1,7}$
//   slug    app slug, 3-20, ^[a-z](-?[a-z0-9])+$, not platform/portal, never containing
//           microsoft or windows
//   jobKey  2-6, ^[a-z][a-z0-9]{1,5}$
//   incarnation  app.yaml incarnation, integer >= 0 (ADR-0061): only the Entra registration's uniqueName
//   naming  an environment's naming input (ADR-0084), `environmentNaming`: convention (legacy | role), role
//           (platform | apps) and the effective token. The environment's own names (its group, workspace, registry,
//           Front Door, records) take it, see "An environment's naming input" below; every other function takes the
//           token (as `env`) or, in a scope the environments share, the logical name.
//   mode    network mode id: externalOnly | externalHybrid | internalOnly. The network-name
//           functions (virtualNetwork, subnet, networkSecurityGroup, natGateway,
//           natGatewayPublicIp) also take the token `portal` for the portal VNet of the portal
//           host environment (portal.bicep, ADR-0025); every other function rejects it.
//
// Guards: every input is validated and every name is length-checked. A violation calls
// fail(), which the deployment engine evaluates during template validation, so a bad input
// stops the deployment before anything is created (also shown by `bicep snapshot`, see
// infra/tests/check-naming.py). Bicep has no regex; the checks are written with lambdas.
//
// Hashes:
//   h6 = take(uniqueString(subscriptionId, rgName, string(generation)), 6)   app resources
//   h5 = take(uniqueString(subscriptionId, platformRgId, 'envvault', v, string(vaultGeneration)), 5)
//        environment Key Vaults, v = p (public) | n (private)
//   h6 = take(uniqueString(subscriptionId, platformRgName, 'platformregistry'), 6)   platform registry
//   h6 = take(uniqueString(subscriptionId, portalRgName, 'portaldb'), 6)              portal PostgreSQL server
// Hash values are never typed by hand; consumers read names from this module or from
// recorded deployment outputs.

// ------------------------------------------------------------------------------------------
// Character sets and guards (not exported)
// ------------------------------------------------------------------------------------------

func lowerLetters() string => 'abcdefghijklmnopqrstuvwxyz'

func lowerAlnum() string => '${lowerLetters()}0123456789'

func charsOf(value string) string[] => map(range(0, length(value)), i => substring(value, i, 1))

func onlyChars(value string, allowed string) bool => empty(filter(charsOf(value), c => !contains(allowed, c)))

func startsWithLetter(value string) bool => !empty(value) && contains(lowerLetters(), first(value))

func isShortToken(value string, minLength int, maxLength int) bool => length(value) >= minLength && length(value) <= maxLength && startsWithLetter(value) && onlyChars(value, lowerAlnum())

func hasSlugShape(value string) bool => length(value) >= 3 && length(value) <= 20 && startsWithLetter(value) && onlyChars(value, '${lowerAlnum()}-')

func hasSlugHyphens(value string) bool => !endsWith(value, '-') && !contains(value, '--')

func isReservedSlug(value string) bool => contains(['platform', 'portal'], value) || contains(value, 'microsoft') || contains(value, 'windows')

func isSlug(value string) bool => hasSlugShape(value) && hasSlugHyphens(value) && !isReservedSlug(value)

func p(prefix string) string =>
  isShortToken(prefix, 2, 8) ? prefix : fail('naming: invalid instance prefix "${prefix}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).')

func e(env string) string =>
  isShortToken(env, 2, 8) ? env : fail('naming: invalid environment name "${env}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0020).')

func s(slug string) string =>
  isSlug(slug)
    ? slug
    : fail('naming: invalid app slug "${slug}" (3-20 characters, ^[a-z](-?[a-z0-9])+$, not platform/portal, no microsoft/windows, ADR-0020).')

func j(jobKey string) string =>
  isShortToken(jobKey, 2, 6) ? jobKey : fail('naming: invalid job key "${jobKey}" (2-6 characters, ^[a-z][a-z0-9]{1,5}$, ADR-0020).')

func gen(generation int) string =>
  generation >= 0 ? string(generation) : fail('naming: generation must be >= 0, got ${generation}.')

func inc(incarnation int) int =>
  incarnation >= 0 ? incarnation : fail('naming: incarnation must be >= 0, got ${incarnation}.')

func kind(environmentKind string) string =>
  contains(['prod', 'nonprod'], environmentKind) ? environmentKind : fail('naming: environment kind must be prod or nonprod, got "${environmentKind}".')

// An app role value (app.schema.json appRole.value, ^[A-Za-z][A-Za-z0-9.]{0,19}$) as a name part: lower case, dots as
// underscores (a mail nickname may not end with a dot); injective, since a role value has no underscore.
func roleToken(role string) string =>
  length(role) >= 1 && length(role) <= 20 && startsWithLetter(toLower(role)) && onlyChars(toLower(role), '${lowerAlnum()}.')
    ? replace(toLower(role), '.', '_')
    : fail('naming: invalid app role value "${role}" (1-20 characters, ^[A-Za-z][A-Za-z0-9.]{0,19}$).')

// Length guards, one per limit. The deployment engine's recursion guard rejects a function
// whose arguments (evaluated lazily) call the same function again, even without a real cycle
// (e.g. fit... appResourceGroup(...) ...(... appResourceGroup(...) ..) when appResourceGroup also used fit). So each limit
// has its own guard, and a name built from another name never uses the same guard as that name.

func fit12(name string) string => length(name) <= 12 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 12.')

func fit24(name string) string => length(name) <= 24 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 24.')

func fit31(name string) string => length(name) <= 31 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 31.')

func fit32(name string) string => length(name) <= 32 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 32.')

func fit46(name string) string => length(name) <= 46 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 46.')

func fit50(name string) string => length(name) <= 50 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 50.')

func fit63(name string) string => length(name) <= 63 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 63.')

func fit64(name string) string => length(name) <= 64 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 64.')

func fit80(name string) string => length(name) <= 80 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 80.')

func fit90(name string) string => length(name) <= 90 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 90.')

func fit100(name string) string => length(name) <= 100 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 100.')

func fit120(name string) string => length(name) <= 120 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 120.')

func fit127(name string) string => length(name) <= 127 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 127.')

func fit128(name string) string => length(name) <= 128 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 128.')

func fit253(name string) string => length(name) <= 253 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 253.')

func fit256(name string) string => length(name) <= 256 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 256.')

func fit260(name string) string => length(name) <= 260 ? name : fail('naming: "${name}" is ${length(name)} characters, limit 260.')

// ------------------------------------------------------------------------------------------
// Shared building blocks
// ------------------------------------------------------------------------------------------

@export()
@description('Network mode id to its name segment: externalOnly -> ext, externalHybrid -> hyb, internalOnly -> int.')
func modeAbbreviation(mode string) string =>
  mode == 'externalOnly'
    ? 'ext'
    : mode == 'externalHybrid'
        ? 'hyb'
        : mode == 'internalOnly' ? 'int' : fail('naming: unknown network mode "${mode}".')

// Name segment of a platform-created network resource: a network mode's abbreviation, or
// `portal` for the portal VNet (portal.bicep). Not exported: only the network-name functions
// below accept the portal token; CAEs, jobs, peerings and DNS resource groups don't.
func networkSegment(mode string) string => mode == 'portal' ? 'portal' : modeAbbreviation(mode)

@export()
@description('Slug without hyphens (used in names that allow alphanumerics only).')
func slugCompact(slug string) string => replace(s(slug), '-', '')

@export()
@description('h6 hash of globally unique app resource names: take(uniqueString(subscriptionId, rgName, string(generation)), 6).')
func hash6(subscriptionId string, resourceGroupName string, generation int) string =>
  take(uniqueString(subscriptionId, resourceGroupName, gen(generation)), 6)

@export()
@description('Environment vault variant letter: public -> p, private -> n (network-isolated).')
func vaultVariantLetter(variant string) string =>
  variant == 'public' ? 'p' : variant == 'private' ? 'n' : fail('naming: unknown environment vault variant "${variant}".')

@export()
@description('h5 hash of an environment Key Vault: take(uniqueString(subscriptionId, platformRgId, \'envvault\', v, string(vaultGeneration)), 5).')
func hash5EnvironmentVault(subscriptionId string, platformResourceGroupId string, variant string, vaultGeneration int) string =>
  take(uniqueString(subscriptionId, platformResourceGroupId, 'envvault', vaultVariantLetter(variant), gen(vaultGeneration)), 5)

// ------------------------------------------------------------------------------------------
// An environment's naming input (ADR-0084)
// ------------------------------------------------------------------------------------------
//
// The environment's own names take its naming input instead of a bare `env`: in the role convention the role word
// (`platform` for the platform environment, `apps` for one that hosts apps) and the token replace {env} (R1), a few
// names drop the doubled word `platform` (R2); in the legacy convention, which every environment had before ADR-0084
// (a missing `azureNames` in instance.yaml), every function returns exactly the name of its older twin further down,
// with the environment's name as its token. The vectors hold both, and check-naming.py compares them.
//
// The older twins are gone (ADR-0084 W3 and W5: every template, the delivery pipeline's names template included, takes the
// naming input). A provisioning unit's fingerprint (ADR-0048) is the hash of its compiled template, which holds every function it imports, so a
// change to one of them changes the unit and, for the Entra unit, waits for an approval. Nothing in this section
// touches a function that infra/entra/app-registration.bicep compiles.
//
// Which value a name follows (ADR-0084 section 5):
//   naming input  the environment's own names (the functions below) and the registrations of the portal's host;
//   token         the names that keep their form with the token (R3: the portal's, the demo's, the network modes'
//                 and an app's names; R4: the vaults), passed as `env`, so a function taking `env` is unchanged;
//   logical name  names in a scope the environments share (GitHub, Azure DevOps, federated credentials, Entra
//                 records and registrations of apps), passed as `env`: the platform environment's are in section 7.
// check-naming.py classifies every function that takes an environment and fails on one it doesn't list.

@export()
@description('An environment\'s naming input (ADR-0084 sections 2 and 3). The environment\'s own names take it. A function never reads the environment\'s name: its token is what replaces {env}.')
type environmentNaming = {
  @description('legacy: every name as before ADR-0084, the environment\'s name is its token. role: the role word and the token replace {env} (R1).')
  convention: string

  @description('platform for the platform environment (no network modes), apps for an environment that hosts apps. The legacy convention does not use it, and the platform environment is never legacy.')
  role: string

  @description('The effective token: the role convention\'s token (^[a-z][a-z0-9]{1,7}$, instance.yaml azureNames.token), a legacy environment\'s name.')
  token: string
}

func envConvention(naming environmentNaming) string =>
  contains(['legacy', 'role'], naming.convention)
    ? naming.convention
    : fail('naming: unknown naming convention "${naming.convention}" (legacy or role, ADR-0084 section 2).')

func envRole(naming environmentNaming) string =>
  contains(['platform', 'apps'], naming.role)
    ? naming.role
    : fail('naming: unknown environment role "${naming.role}" (platform or apps, ADR-0084 section 3).')

// The effective token. A legacy environment's is its name (the checked environment name); the platform environment has
// no legacy convention (ADR-0084 section 2).
func envToken(naming environmentNaming) string =>
  envConvention(naming) == 'role'
    ? (isShortToken(naming.token, 2, 8)
        ? naming.token
        : fail('naming: invalid environment token "${naming.token}" (2-8 characters, ^[a-z][a-z0-9]{1,7}$, ADR-0084 section 2).'))
    : envRole(naming) == 'platform'
        ? fail('naming: the platform environment is never in the legacy convention (ADR-0084 section 2).')
        : naming.token == 'platform'
            ? fail('naming: a legacy environment can never be called platform: that name is the platform environment\'s, which is always in the role convention (ADR-0084 section 2).')
            : e(naming.token)

// What takes the place of {env} in a hyphenated name (R1): {role}-{token}, or the legacy environment's name; and in a
// name that joins its parts without a separator: {role}{token}.
func envSegment(naming environmentNaming) string =>
  envConvention(naming) == 'role' ? '${envRole(naming)}-${envToken(naming)}' : envToken(naming)

func envJoined(naming environmentNaming) string =>
  envConvention(naming) == 'role' ? '${envRole(naming)}${envToken(naming)}' : envToken(naming)

@export()
@description('The effective token of an environment\'s naming input (ADR-0084 section 2): the role convention\'s token, a legacy environment\'s name. It is the last part of envSegment, so every guard an environment\'s own name applies runs (a known convention and role, the platform environment never legacy, a valid token, which has no hyphen). An app\'s names take it as `env` (section 5). In a template that names nothing of the environment itself, such as infra/app/delivery/delivery-names.bicep, it is where the naming input\'s guards run.')
func environmentToken(naming environmentNaming) string => last(split(envSegment(naming), '-'))

@export()
@description('Resource group of an environment (ADR-0084 R2): rg-{prefix}-{role}-{token}; legacy: rg-{prefix}-platform-{env} (platformResourceGroup). Holds the environment vaults, workspace, registry, Front Door and CAEs. The role convention drops the doubled word platform.')
func environmentResourceGroup(prefix string, naming environmentNaming) string =>
  fit90(envConvention(naming) == 'role' ? 'rg-${p(prefix)}-${envSegment(naming)}' : 'rg-${p(prefix)}-platform-${envSegment(naming)}')

@export()
@description('Resource group of the platform identities of an environment (bootstrap.bicep, ADR-0031): rg-{prefix}-identities-{role}-{token}; legacy: rg-{prefix}-identities-{env} (identitiesResourceGroup).')
func environmentIdentitiesResourceGroup(prefix string, naming environmentNaming) string =>
  fit90('rg-${p(prefix)}-identities-${envSegment(naming)}')

@export()
@description('Azure provisioning identity of an environment: id-{prefix}-provisioning-{role}-{token}; legacy: id-{prefix}-provisioning-{env} (provisioningIdentity).')
func environmentProvisioningIdentity(prefix string, naming environmentNaming) string =>
  fit128('id-${p(prefix)}-provisioning-${envSegment(naming)}')

@export()
@description('Identity of a platform job step in an environment: id-{prefix}-{step}-{role}-{token}; legacy: id-{prefix}-{step}-{env} (platformJobIdentity).')
func environmentJobIdentity(prefix string, step string, naming environmentNaming) string =>
  fit128('id-${p(prefix)}-${j(step)}-${envSegment(naming)}')

@export()
@description('Log Analytics workspace of an environment: log-{prefix}-{role}-{token}; legacy: log-{prefix}-{env} (logAnalyticsWorkspace).')
func environmentLogAnalyticsWorkspace(prefix string, naming environmentNaming) string =>
  fit63('log-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Diagnostic setting name of an environment\'s resources: diag-{prefix}-{role}-{token}; legacy: diag-{prefix}-{env} (diagnosticSetting).')
func environmentDiagnosticSetting(prefix string, naming environmentNaming) string =>
  fit260('diag-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Action group of an environment (ADR-0084 R2): ag-{prefix}-{role}-{token}; legacy: ag-{prefix}-platform-{env} (platformActionGroup).')
func environmentActionGroup(prefix string, naming environmentNaming) string =>
  fit260(envConvention(naming) == 'role' ? 'ag-${p(prefix)}-${envSegment(naming)}' : 'ag-${p(prefix)}-platform-${envSegment(naming)}')

@export()
@description('Short name (max 12) of an environment\'s action group (ADR-0084 R2): {p or a}-{prefix<=5}-{token<=4}, the role\'s first letter; legacy: p-{prefix<=5}-{env<=4} (platformActionGroupShortName). A display name in alert mails, not a key.')
func environmentActionGroupShortName(prefix string, naming environmentNaming) string =>
  fit12('${envConvention(naming) == 'role' ? take(envRole(naming), 1) : 'p'}-${take(p(prefix), 5)}-${take(envToken(naming), 4)}')

@export()
@description('Platform container registry of an environment (ADR-0035), in its group: cr{prefix}{role}{token}{h6}; legacy: cr{prefix}{env}{h6} (platformContainerRegistry). h6 = take(uniqueString(subscriptionId, environmentGroupName, \'platformregistry\'), 6). Never build the login server from it; read properties.loginServer.')
func environmentContainerRegistry(prefix string, naming environmentNaming, subscriptionId string) string =>
  fit50('cr${p(prefix)}${envJoined(naming)}${take(uniqueString(subscriptionId, environmentResourceGroup(prefix, naming), 'platformregistry'), 6)}')

@export()
@description('Backup vault of an environment (opt-in vaulted blob backup): bvault-{prefix}-{role}-{token}; legacy: bvault-{prefix}-{env} (backupVault).')
func environmentBackupVault(prefix string, naming environmentNaming) string => fit50('bvault-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Front Door profile of an environment: afd-{prefix}-{role}-{token}; legacy: afd-{prefix}-{env} (frontDoorProfile).')
func environmentFrontDoorProfile(prefix string, naming environmentNaming) string => fit260('afd-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Front Door endpoint of an environment: fde-{prefix}-{role}-{token}; legacy: fde-{prefix}-{env} (frontDoorEndpoint). The host name Azure generates is read from the resource. Its label is shared tenant-wide, which the role keeps apart between the platform environment and an app environment (ADR-0084 section 6).')
func environmentFrontDoorEndpoint(prefix string, naming environmentNaming) string => fit46('fde-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Front Door WAF policy of an environment (alphanumeric only): waf{prefix}{role}{token}; legacy: waf{prefix}{env} (frontDoorWafPolicy).')
func environmentFrontDoorWafPolicy(prefix string, naming environmentNaming) string => fit128('waf${p(prefix)}${envJoined(naming)}')

@export()
@description('Front Door security policy of an environment: secp-{prefix}-{role}-{token}; legacy: secp-{prefix}-{env} (frontDoorSecurityPolicy).')
func environmentFrontDoorSecurityPolicy(prefix string, naming environmentNaming) string => fit260('secp-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Platform environment deployment record (subscription scope), ADR-0084 R2: environment-{prefix}-{role}-{token}, named after its template; legacy: platform-{prefix}-{env} (platformDeployment).')
func environmentDeployment(prefix string, naming environmentNaming) string =>
  fit64(envConvention(naming) == 'role' ? 'environment-${p(prefix)}-${envSegment(naming)}' : 'platform-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Bootstrap deployment record of an environment (bootstrap.bicep, subscription scope): bootstrap-{prefix}-{role}-{token}; legacy: bootstrap-{prefix}-{env}. instance.sh bootstrap names it, and refuses a role-convention environment whose legacy record exists (ADR-0084 section 2).')
func bootstrapDeployment(prefix string, naming environmentNaming) string => fit64('bootstrap-${p(prefix)}-${envSegment(naming)}')

@export()
@description('Key Vault of a GitHub instance\'s two App keys (ADR-0081 section 6), in the portal host\'s identities resource group, R4: kv{prefix}gha{h6}, h6 = take(uniqueString(subscriptionId, identitiesRgName, \'githubappkeys\'), 6). The identities group\'s name carries the role, so the role convention\'s hash differs from the legacy one (githubAppKeysVault).')
func environmentGithubAppKeysVault(prefix string, naming environmentNaming, subscriptionId string) string =>
  fit24('kv${p(prefix)}gha${take(uniqueString(subscriptionId, environmentIdentitiesResourceGroup(prefix, naming), 'githubappkeys'), 6)}')

@export()
@description('Deployment record of the Entra audit alerts (entra-audit-alert.bicep, ADR-0084 section 14, Q7): entra-audit-{prefix}, in the instance\'s name instead of the unprefixed entra-audit-alert in a group that others may share.')
func entraAuditDeployment(prefix string) string => fit64('entra-audit-${p(prefix)}')

@export()
@description('Resource group of the instance\'s DNS zone when instance.sh creates it (ADR-0084 section 14, Q9): rg-{prefix}-dns. Never a network mode\'s rg-{prefix}-dns-{mode}-{env}.')
func dnsZoneResourceGroup(prefix string) string => fit90('rg-${p(prefix)}-dns')

// Registrations and records of the instance's own, by the portal host's convention (ADR-0084 section 9). There is one
// portal per instance, so a role-convention host adds no environment to them; a legacy host (a host with apps from
// before ADR-0084) keeps {prefix}-portal-{env}. The demo's registration follows the host's convention too; in a legacy
// host it is named after demo.environment (the logical name `demoEnv`, a shared name).

@export()
@description('Entra app registration uniqueName of the portal (portal-registration.bicep, ADR-0036, ADR-0084 section 9): {prefix}-portal for a role-convention host; a legacy host keeps {prefix}-portal-{env} (portalEntraApplicationUniqueName). Never equal to an app\'s {prefix}-{slug}-{env}: the slug `portal` is reserved and an app\'s name has three segments.')
func hostPortalEntraApplicationUniqueName(prefix string, host environmentNaming) string =>
  envConvention(host) == 'role' ? '${p(prefix)}-portal' : '${p(prefix)}-portal-${envToken(host)}'

@export()
@description('Entra app registration uniqueName of the platform CLI (ADR-0075), a public client deployed with the portal registration: {prefix}-portal--cli; a legacy host keeps {prefix}-portal-{env}--cli (portalCliEntraApplicationUniqueName).')
func hostPortalCliEntraApplicationUniqueName(prefix string, host environmentNaming) string =>
  envConvention(host) == 'role' ? '${p(prefix)}-portal--cli' : '${p(prefix)}-portal-${envToken(host)}--cli'

@export()
@description('Entra app registration uniqueName of the hosted portal demo (demo-registration.bicep, ADR-0079): {prefix}-portal--demo for a role-convention host; a legacy host keeps {prefix}-portal-{demoEnv}--demo, demoEnv = demo.environment\'s logical name (demoEntraApplicationUniqueName).')
func hostDemoEntraApplicationUniqueName(prefix string, host environmentNaming, demoEnv string) string =>
  envConvention(host) == 'role' ? '${p(prefix)}-portal--demo' : '${p(prefix)}-portal-${e(demoEnv)}--demo'

@export()
@description('Deployment of the portal registration (portal-registration.bicep) in rg-{prefix}-entra: entra-portal for a role-convention host; a legacy host keeps entra-portal-{env} (portalEntraDeployment).')
func hostPortalEntraDeployment(host environmentNaming) string =>
  fit64(envConvention(host) == 'role' ? 'entra-portal' : 'entra-portal-${envToken(host)}')

@export()
@description('Deployment of the hosted portal demo\'s registration (demo-registration.bicep, ADR-0079) in rg-{prefix}-entra: entra-portal--demo for a role-convention host; a legacy host keeps entra-portal-{demoEnv}--demo (demoEntraDeployment).')
func hostDemoEntraDeployment(host environmentNaming, demoEnv string) string =>
  fit64(envConvention(host) == 'role' ? 'entra-portal--demo' : 'entra-portal-${e(demoEnv)}--demo')

// ------------------------------------------------------------------------------------------
// Platform environment (per environment, per network mode)
// ------------------------------------------------------------------------------------------

@export()
@description('Resource group holding the private DNS zones of one VNet-based mode: rg-{prefix}-dns-{mode}-{env}. Zones are kept per VNet and same-named zones must live in different resource groups (network-modes.md). Not in ADR-0020 yet.')
func privateDnsResourceGroup(prefix string, mode string, env string) string =>
  fit90('rg-${p(prefix)}-dns-${modeAbbreviation(mode)}-${e(env)}')

@export()
@description('Container Apps environment of a network mode: cae-{prefix}-{mode}-{env}.')
func managedEnvironment(prefix string, mode string, env string) string =>
  fit32('cae-${p(prefix)}-${modeAbbreviation(mode)}-${e(env)}')

// Capacity cells (ADR-0053): a cell is one CAE of a network mode with its platform jobs and, in a
// VNet-based mode, its CAE subnet. Cell 01 keeps the names above, so no existing resource moves; a
// later cell gets the suffix -c{cell}. Not exported: the cell functions below are.
func cellId(cell string) string =>
  length(cell) == 2 && onlyChars(cell, '0123456789') && cell != '00'
    ? cell
    : fail('naming: invalid cell id "${cell}" (two digits, 01 to 99, ADR-0053).')

func cellSuffix(cell string) string => cellId(cell) == '01' ? '' : '-c${cell}'

@export()
@description('Container Apps environment of a capacity cell (ADR-0053): cell 01 = cae-{prefix}-{mode}-{env} (managedEnvironment), a later cell cae-{prefix}-{mode}-{env}-c{cell}.')
func cellManagedEnvironment(prefix string, mode string, env string, cell string) string =>
  fit32('cae-${p(prefix)}-${modeAbbreviation(mode)}-${e(env)}${cellSuffix(cell)}')

@export()
@description('CAE subnet of a capacity cell in a VNet-based mode (ADR-0053): cell 01 = snet-{prefix}-cae-{mode}-{env} (subnet), a later cell snet-{prefix}-cae-{mode}-{env}-c{cell}. Network modes only, not the portal.')
func cellCaeSubnet(prefix string, mode string, env string, cell string) string =>
  fit80('snet-${p(prefix)}-cae-${modeAbbreviation(mode)}-${e(env)}${cellSuffix(cell)}')

@export()
@description('NSG of a capacity cell\'s CAE subnet (ADR-0053): cell 01 = nsg-{prefix}-cae-{mode}-{env} (networkSecurityGroup), a later cell nsg-{prefix}-cae-{mode}-{env}-c{cell}.')
func cellCaeNetworkSecurityGroup(prefix string, mode string, env string, cell string) string =>
  fit80('nsg-${p(prefix)}-cae-${modeAbbreviation(mode)}-${e(env)}${cellSuffix(cell)}')

@export()
@description('Platform job of a capacity cell (ADR-0053): cell 01 = caj-{prefix}-{step}-{mode} (platformJob), a later cell caj-{prefix}-{step}-{mode}-c{cell}.')
func cellPlatformJob(prefix string, step string, mode string, cell string) string =>
  fit31('caj-${p(prefix)}-${j(step)}-${modeAbbreviation(mode)}${cellSuffix(cell)}')

@export()
@description('Portal Container Apps environment: cae-{prefix}-portal-{env}.')
func portalManagedEnvironment(prefix string, env string) string => fit32('cae-${p(prefix)}-portal-${e(env)}')

@export()
@description('Portal resource group in the portal host environment (portal.bicep, ADR-0036): rg-{prefix}-portal-{env}. Holds the portal VNet, NAT Gateway, its own privatelink.vaultcore.azure.net zone, the portal CAE and Container App, and later the portal-side private endpoints (ADR-0025).')
func portalResourceGroup(prefix string, env string) string => fit90('rg-${p(prefix)}-portal-${e(env)}')

@export()
@description('The portal\'s former PostgreSQL Flexible Server (ADR-0038, replaced by Azure SQL in ADR-0070), in the portal RG: pgsql-{prefix}-portal-{env}-{h6}, h6 = take(uniqueString(subscriptionId, portalRgName, \'portaldb\'), 6). portal.bicep no longer creates it; the name only finds a server that an earlier core version created, so the platform pipeline can remove it.')
func portalPostgresServer(prefix string, env string, subscriptionId string) string =>
  fit63('pgsql-${p(prefix)}-portal-${e(env)}-${take(uniqueString(subscriptionId, portalResourceGroup(prefix, env), 'portaldb'), 6)}')

@export()
@description('Database of the portal inside its former PostgreSQL server (ADR-0038): portal.')
func portalPostgresDatabase() string => 'portal'

@export()
@description('Portal Azure SQL logical server (portal.bicep, ADR-0070), in the portal RG: sql-{prefix}-portal-{env}-{h6}, h6 = take(uniqueString(subscriptionId, portalRgName, \'portaldb\'), 6), the hash of the former PostgreSQL server. Same pattern as the app servers sql-{prefix}-{slug}-{env}-{h6}, never equal to one (the slug `portal` is reserved). Its private endpoint is pep-{serverName} (privateEndpoint), as for app servers: it is the server\'s own endpoint, not a second, portal-side one (pep-{targetName}-portal, ADR-0025).')
func portalSqlServer(prefix string, env string, subscriptionId string) string =>
  fit63('sql-${p(prefix)}-portal-${e(env)}-${take(uniqueString(subscriptionId, portalResourceGroup(prefix, env), 'portaldb'), 6)}')

@export()
@description('Database of the portal on its Azure SQL server (ADR-0070): portal.')
func portalSqlDatabase() string => 'portal'

@export()
@description('Portal Container App (ADR-0036): ca-{prefix}-portal, no environment (like ca-{slug}). Never equal to an app\'s ca-{slug} in the same CAE: apps never run in the portal CAE, and the slug `portal` is reserved.')
func portalContainerApp(prefix string) string => fit31('ca-${p(prefix)}-portal')

// The hosted portal demo (ADR-0079): optional, in demo.environment's subscription (default: the portal host's), apart
// from the portal (its own resource group and Container Apps environment on the Azure-managed network).

@export()
@description('Resource group of the hosted portal demo (demo.bicep, ADR-0079) in its environment: rg-{prefix}-demo-{env}. Holds its CAE, Container App and identity; the environment\'s platform pipeline deletes it when instance.yaml turns the demo off or moves it.')
func demoResourceGroup(prefix string, env string) string => fit90('rg-${p(prefix)}-demo-${e(env)}')

@export()
@description('Container Apps environment of the hosted portal demo (ADR-0079): cae-{prefix}-demo-{env}, on the Azure-managed network. Never a network mode\'s cae-{prefix}-{ext|hyb|int}-{env} or the portal\'s.')
func demoManagedEnvironment(prefix string, env string) string => fit32('cae-${p(prefix)}-demo-${e(env)}')

@export()
@description('Container App of the hosted portal demo (ADR-0079): ca-{prefix}-demo-{env}, in rg-{prefix}-demo-{env}. With the environment, as the demo can run in any one (demo.environment).')
func demoContainerApp(prefix string, env string) string => fit31('ca-${p(prefix)}-demo-${e(env)}')

@export()
@description('The hosted portal demo\'s only identity (ADR-0079), in its resource group: id-{prefix}-demo-{env}. It pulls the saf-demo image and reads the demo\'s Easy Auth secret; the container can\'t use it (lifecycle None).')
func demoIdentity(prefix string, env string) string => fit128('id-${p(prefix)}-demo-${e(env)}')

@export()
@description('Deployment of the hosted portal demo (demo.bicep, subscription scope of its environment, ADR-0079): demo-{prefix}-{env}.')
func demoDeployment(prefix string, env string) string => fit64('demo-${p(prefix)}-${e(env)}')

@export()
@description('The hosted portal demo\'s Easy Auth client secret in its environment\'s public environment vault (ADR-0079): easyauth-portal, the slot of the reserved slug portal. The portal itself has no Easy Auth (MSAL), and no app can be named portal, so no app\'s easyauth-{slug} is the same.')
func demoEasyAuthSecret() string => 'easyauth-portal'

@export()
@description('Owner mark (DNS record set metadata saf-app) of the hosted portal demo\'s CNAME and _dnsauth TXT (ADR-0079, ADR-0052): portal--demo. A slug never contains --, so no app\'s mark is the same.')
func demoDnsOwner() string => 'portal--demo'

@export()
@description('Spoke VNet of a VNet-based mode (platform-created): vnet-{prefix}-{mode}-{env}; mode `portal` = the portal VNet vnet-{prefix}-portal-{env} (portal.bicep).')
func virtualNetwork(prefix string, mode string, env string) string =>
  fit64('vnet-${p(prefix)}-${networkSegment(mode)}-${e(env)}')

@export()
@description('Subnet: snet-{prefix}-{purpose}-{mode}-{env}, purpose = cae | pep; mode `portal` for the portal VNet.')
func subnet(prefix string, purpose string, mode string, env string) string =>
  contains(['cae', 'pep'], purpose)
    ? fit80('snet-${p(prefix)}-${purpose}-${networkSegment(mode)}-${e(env)}')
    : fail('naming: subnet purpose must be cae or pep, got "${purpose}".')

@export()
@description('NSG of a subnet: nsg-{prefix}-{purpose}-{mode}-{env}, purpose = cae | pep; mode `portal` for the portal VNet.')
func networkSecurityGroup(prefix string, purpose string, mode string, env string) string =>
  contains(['cae', 'pep'], purpose)
    ? fit80('nsg-${p(prefix)}-${purpose}-${networkSegment(mode)}-${e(env)}')
    : fail('naming: NSG purpose must be cae or pep, got "${purpose}".')

@export()
@description('NAT Gateway (External only, network vnet; the portal VNet with mode `portal`): ng-{prefix}-{mode}-{env}.')
func natGateway(prefix string, mode string, env string) string => fit80('ng-${p(prefix)}-${networkSegment(mode)}-${e(env)}')

@export()
@description('Public IP of a NAT Gateway: pip-{prefix}-ng-{mode}-{env}-{nn}, nn = 01..16; mode `portal` for the portal NAT Gateway.')
func natGatewayPublicIp(prefix string, mode string, env string, ordinal int) string =>
  ordinal >= 1 && ordinal <= 16
    ? fit80('pip-${p(prefix)}-ng-${networkSegment(mode)}-${e(env)}-${padLeft(string(ordinal), 2, '0')}')
    : fail('naming: NAT public IP ordinal must be 1-16, got ${ordinal}.')

@export()
@description('Spoke-to-hub peering (externalHybrid with vnet.create): peer-{prefix}-{mode}-{env}-to-hub.')
func hubPeering(prefix string, mode string, env string) string =>
  fit80('peer-${p(prefix)}-${modeAbbreviation(mode)}-${e(env)}-to-hub')

@export()
@description('Private DNS zone link of a spoke VNet: link-{vnetName}.')
func privateDnsZoneLink(vnetName string) string => fit80('link-${vnetName}')

@export()
@description('Private DNS zone of a private-endpoint service: vault | postgres | sql | blob (Azure-dictated names, public cloud; suffixes from environment() where it has them).')
func privateDnsZone(service string) string =>
  service == 'vault'
    ? 'privatelink.vaultcore.azure.net'
    : service == 'postgres'
        ? 'privatelink.postgres.database.azure.com'
        : service == 'sql'
            ? 'privatelink${environment().suffixes.sqlServerHostname}'
            : service == 'blob' ? 'privatelink.blob.${environment().suffixes.storage}' : fail('naming: unknown private DNS zone service "${service}".')

@export()
@description('Environment Key Vault: kv{prefix}{env}{v}{h5}, v = p (public, managed network) | n (private, VNet-based). Pass the platform RG resource ID (/subscriptions/{sub}/resourceGroups/{rg}).')
func environmentKeyVault(prefix string, env string, variant string, subscriptionId string, platformResourceGroupId string, vaultGeneration int) string =>
  fit24(
    'kv${p(prefix)}${e(env)}${vaultVariantLetter(variant)}${hash5EnvironmentVault(subscriptionId, platformResourceGroupId, variant, vaultGeneration)}'
  )

@export()
@description('Platform job: caj-{prefix}-{step}-{mode}, step = dbinit | kvset | recov (job-key rule).')
func platformJob(prefix string, step string, mode string) string => fit31('caj-${p(prefix)}-${j(step)}-${modeAbbreviation(mode)}')

@export()
@description('Instance-wide platform identities: purpose = entra-provisioning | ado-automation | portal.')
func instanceIdentity(prefix string, purpose string) string =>
  contains(['entra-provisioning', 'ado-automation', 'portal'], purpose)
    ? fit128('id-${p(prefix)}-${purpose}')
    : fail('naming: unknown instance identity purpose "${purpose}".')

@export()
@description('The ReadOnly lock a bootstrap before ADR-0089 put on the identities resource group: lock-{prefix}-identities-readonly. Nothing creates it any more; instance.sh bootstrap removes it.')
func identitiesLock(prefix string) string => fit90('lock-${p(prefix)}-identities-readonly')

@export()
@description('The instance\'s resource group of Entra deployments in the portal host environment\'s subscription (bootstrap.bicep): rg-{prefix}-entra. Holds no resources, only deployment records: entra-permissions, entra-portal-{env} and the app records entra-{slug}-{env} deployed before ADR-0063 (read until each moves to its environment\'s group, entraEnvironmentResourceGroup). Not in ADR-0020 yet.')
func entraResourceGroup(prefix string) string => fit90('rg-${p(prefix)}-entra')

@export()
@description('Resource group of one environment\'s Entra deployment records in the portal host environment\'s subscription (bootstrap.bicep, ADR-0063): rg-{prefix}-entra-{env}. Holds no resources, only the records entra-{slug}-{env} of that environment\'s app registrations. Never equal to rg-{prefix}-entra (one segment more) or to an app or platform resource group (their second segment is app, platform, portal, identities or dns). The platform environment has none (ADR-0084 section 8).')
func entraEnvironmentResourceGroup(prefix string, env string) string =>
  env == 'platform'
    ? fail('naming: the platform environment hosts no app, so it has no Entra records group (ADR-0084 section 8).')
    : fit90('rg-${p(prefix)}-entra-${e(env)}')

@export()
@description('Log search alert on the Entra audit log for the Entra provisioning identity (entra-audit-alert.bicep, ADR-0023): alert-{prefix}-entra-{check}, check = tier0 | consent. Not in ADR-0020 yet.')
func entraAuditAlert(prefix string, check string) string =>
  contains(['tier0', 'consent'], check)
    ? fit260('alert-${p(prefix)}-entra-${check}')
    : fail('naming: unknown Entra audit check "${check}".')

@export()
@description('Log search alert on the portal\'s own state line (portal.bicep, US17.16), in the portal resource group: alert-{prefix}-portal-{check}, check = notready | jobs. One portal per instance, so no environment in the name. Not in ADR-0020 yet.')
func portalAlert(prefix string, check string) string =>
  contains(['notready', 'jobs'], check)
    ? fit260('alert-${p(prefix)}-portal-${check}')
    : fail('naming: unknown portal alert "${check}".')

// ------------------------------------------------------------------------------------------
// Front Door (managed mode, one profile per environment)
// ------------------------------------------------------------------------------------------

@export()
@description('Front Door origin group of an app: og-{slug}-{env}.')
func frontDoorOriginGroup(slug string, env string) string => fit90('og-${s(slug)}-${e(env)}')

@export()
@description('Front Door origin of an app: orig-{slug}-{env}.')
func frontDoorOrigin(slug string, env string) string => fit90('orig-${s(slug)}-${e(env)}')

@export()
@description('Front Door route of an app: route-{slug}-{env}.')
func frontDoorRoute(slug string, env string) string => fit90('route-${s(slug)}-${e(env)}')

@export()
@description('Front Door origin group of the portal (ADR-0071): og-portal-{env}. portal is a reserved slug, so no app\'s og-{slug}-{env} is the same.')
func frontDoorPortalOriginGroup(env string) string => fit90('og-portal-${e(env)}')

@export()
@description('Front Door origin of the portal (ADR-0071): orig-portal-{env}.')
func frontDoorPortalOrigin(env string) string => fit90('orig-portal-${e(env)}')

@export()
@description('Front Door route of the portal (ADR-0071): route-portal-{env}.')
func frontDoorPortalRoute(env string) string => fit90('route-portal-${e(env)}')

@export()
@description('Front Door origin group of the hosted portal demo (ADR-0079): og-portal-{env}--demo. No app\'s og-{slug}-{env}: a slug and an environment name never contain --.')
func frontDoorDemoOriginGroup(env string) string => fit90('og-portal-${e(env)}--demo')

@export()
@description('Front Door origin of the hosted portal demo (ADR-0079): orig-portal-{env}--demo.')
func frontDoorDemoOrigin(env string) string => fit90('orig-portal-${e(env)}--demo')

@export()
@description('Front Door route of the hosted portal demo (ADR-0079): route-portal-{env}--demo.')
func frontDoorDemoRoute(env string) string => fit90('route-portal-${e(env)}--demo')

@export()
@description('Front Door custom domain: cd-{host with dots replaced by hyphens}.')
func frontDoorCustomDomain(hostName string) string => fit260('cd-${replace(toLower(hostName), '.', '-')}')

@export()
@description('Front Door domain validation TXT record of a custom domain (name dictated by Front Door): _dnsauth.{host}.')
func frontDoorValidationRecord(hostName string) string => fit253('_dnsauth.${toLower(hostName)}')

@export()
@description('Record set name relative to its public DNS zone: the FQDN without .{zone}. Fails when the FQDN is not below the zone; the zone apex is not supported (a CNAME can\'t sit there).')
func dnsRelativeRecordName(fqdn string, zoneName string) string =>
  endsWith(toLower(fqdn), '.${toLower(zoneName)}') && length(fqdn) > length(zoneName) + 1
    ? substring(toLower(fqdn), 0, length(fqdn) - length(zoneName) - 1)
    : fail('naming: "${fqdn}" is not below the DNS zone "${zoneName}" (records at the zone apex are not supported).')

// ------------------------------------------------------------------------------------------
// App landing zone (per app x environment)
// ------------------------------------------------------------------------------------------

@export()
@description('App resource group: rg-{prefix}-app-{slug}-{env}.')
func appResourceGroup(prefix string, slug string, env string) string => fit90('rg-${p(prefix)}-app-${s(slug)}-${e(env)}')

@export()
@description('Container App: ca-{slug} (no environment, ADR-0020).')
func containerApp(slug string) string => fit31('ca-${s(slug)}')

@export()
@description('Container Apps Job of an app: caj-{slug}-{jobKey}.')
func containerAppJob(slug string, jobKey string) string => fit31('caj-${s(slug)}-${j(jobKey)}')

@export()
@description('Runtime identity: id-{prefix}-{slug}-run-{env}.')
func runtimeIdentity(prefix string, slug string, env string) string => fit128('id-${p(prefix)}-${s(slug)}-run-${e(env)}')

@export()
@description('Delivery identity: id-{prefix}-{slug}-deploy-{env}.')
func deliveryIdentity(prefix string, slug string, env string) string => fit128('id-${p(prefix)}-${s(slug)}-deploy-${e(env)}')

@export()
@description('Easy Auth identity: id-{prefix}-{slug}-auth-{env}.')
func easyAuthIdentity(prefix string, slug string, env string) string => fit128('id-${p(prefix)}-${s(slug)}-auth-${e(env)}')

@export()
@description('Federated credential of the delivery identity (ADO service connection): fic-ado-{slug}-{env}.')
func deliveryFederatedCredential(slug string, env string) string => fit120('fic-ado-${s(slug)}-${e(env)}')

@export()
@description('App container registry: cr{prefix}{slugCompact}{env}{h6}. Never build the login server from it; read properties.loginServer.')
func containerRegistry(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit50(
    'cr${p(prefix)}${slugCompact(slug)}${e(env)}${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}'
  )

@export()
@description('App Key Vault: kv{take(slugCompact,16)}{h6}.')
func appKeyVault(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit24('kv${take(slugCompact(slug), 16)}${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}')

@export()
@description('App storage account: st{take(slugCompact,16)}{h6}.')
func storageAccount(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit24('st${take(slugCompact(slug), 16)}${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}')

@export()
@description('Storage account of a public website (ADR-0080; its static website content in $web): web{take(slugCompact,15)}{h6}, 24 characters at most. Never equal to an app\'s storage account (st...) or vault (kv...).')
func websiteStorageAccount(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit24('web${take(slugCompact(slug), 15)}${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}')

@export()
@description('Draft storage account of a public website (ADR-0080 amended 2026-11-29; a push to the branch draft publishes to its $web, served only on its own static website endpoint): draft{take(slugCompact,13)}{h6}, 24 characters at most. Never equal to the website\'s live account (web...), an app\'s storage account (st...) or vault (kv...).')
func websiteDraftStorageAccount(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit24('draft${take(slugCompact(slug), 13)}${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}')

@export()
@description('Private container of a public website\'s storage account (ADR-0080) that holds the delivery\'s release marker (never served: only $web is): saf-release.')
func websiteReleaseContainer() string => 'saf-release'

@export()
@description('PostgreSQL Flexible Server: pgsql-{prefix}-{slug}-{env}-{h6}.')
func postgresServer(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit63(
    'pgsql-${p(prefix)}-${s(slug)}-${e(env)}-${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}'
  )

@export()
@description('Database name inside the app PostgreSQL server: the slug with hyphens replaced by underscores (not in ADR-0020 yet).')
func postgresDatabase(slug string) string => fit63(replace(s(slug), '-', '_'))

@export()
@description('Azure SQL logical server: sql-{prefix}-{slug}-{env}-{h6}.')
func sqlServer(prefix string, slug string, env string, subscriptionId string, generation int) string =>
  fit63(
    'sql-${p(prefix)}-${s(slug)}-${e(env)}-${hash6(subscriptionId, appResourceGroup(prefix, slug, env), generation)}'
  )

@export()
@description('Azure SQL database: sqldb-{slug}.')
func sqlDatabase(slug string) string => fit128('sqldb-${s(slug)}')

@export()
@description('Private endpoint: pep-{targetName}[-{groupId}]. Pass groupId only for targets with several sub-resources (storage: blob); Key Vault, PostgreSQL and SQL endpoints use pep-{targetName}, because pep-{pgsqlName}-postgresqlServer would exceed 64 characters.')
func privateEndpoint(targetName string, groupId string) string =>
  fit64(empty(groupId) ? 'pep-${targetName}' : 'pep-${targetName}-${groupId}')

@export()
@description('Private endpoint of a shared environment resource in one VNet-based spoke: pep-{targetName}-{mode}. The private environment vault has one endpoint per spoke in the same RG. Not in ADR-0020 yet.')
func spokePrivateEndpoint(targetName string, mode string) string => fit64('pep-${targetName}-${modeAbbreviation(mode)}')

@export()
@description('Portal-side private endpoint of an app vault (ADR-0025): pep-{targetName}-portal.')
func portalPrivateEndpoint(targetName string) string => fit64('pep-${targetName}-portal')

@export()
@description('Network interface of a private endpoint: nic-{privateEndpointName}.')
func privateEndpointNic(privateEndpointName string) string => fit80('nic-${privateEndpointName}')

@export()
@description('Application Insights: appi-{slug}-{env}.')
func applicationInsights(slug string, env string) string => fit260('appi-${s(slug)}-${e(env)}')

@export()
@description('App action group: ag-{slug}-{env}.')
func actionGroup(slug string, env string) string => fit260('ag-${s(slug)}-${e(env)}')

@export()
@description('Short name (max 12) of the app action group: {take(slugCompact,7)}-{take(env,4)}.')
func actionGroupShortName(slug string, env string) string => fit12('${take(slugCompact(slug), 7)}-${take(e(env), 4)}')

@export()
@description('Metric alert of an app: alert-{slug}-{alertKey}-{env}, alertKey = restarts | http5xx | latency | replicas | pgcredits. Not in ADR-0020 yet.')
func metricAlert(slug string, alertKey string, env string) string =>
  contains(['restarts', 'http5xx', 'latency', 'replicas', 'pgcredits'], alertKey)
    ? fit260('alert-${s(slug)}-${alertKey}-${e(env)}')
    : fail('naming: unknown alert key "${alertKey}".')

@export()
@description('App budget (RG scope): budget-{slug}-{env}.')
func budget(slug string, env string) string => fit63('budget-${s(slug)}-${e(env)}')

@export()
@description('ACR repository of an app: the slug.')
func registryRepository(slug string) string => s(slug)

@export()
@description('ACR repository of an app\'s release records (ADR-0081 section 4), next to its image repository in the same registry: saf-release/{slug}. A slug has no slash, so no image repository can take the name.')
func registryReleaseRepository(slug string) string => 'saf-release/${s(slug)}'

@export()
@description('Name of the Easy Auth client secret in the environment Key Vault: easyauth-{slug}.')
func easyAuthSecret(slug string) string => fit127('easyauth-${s(slug)}')

// ------------------------------------------------------------------------------------------
// Deployments, Entra, Azure DevOps
// ------------------------------------------------------------------------------------------

@export()
@description('Subscription-scope provisioning deployment of a landing zone: lz-{slug}-{env}.')
func provisioningDeployment(slug string, env string) string => fit64('lz-${s(slug)}-${e(env)}')

@export()
@description('Release deployment at the app RG (fixed name): release-{slug}.')
func releaseDeployment(slug string) string => fit64('release-${s(slug)}')

@export()
@description('Front Door deployment of one app (infra/app/frontdoor.bicep, ADR-0010 amended 2026-11-01), in the environment\'s platform RG: fd-{slug}-{env}.')
func frontDoorDeployment(slug string, env string) string => fit64('fd-${s(slug)}-${e(env)}')

@export()
@description('Deployment of a GitHub app\'s or website\'s delivery credentials (infra/app/github-federation.bicep, the unit federation, ADR-0090 section 11), in the app resource group: fed-{slug}-{env}.')
func federationDeployment(slug string, env string) string => fit64('fed-${s(slug)}-${e(env)}')

@export()
@description('Entra app registration deployment (Graph Bicep, entra stage): entra-{slug}-{env}. Not in ADR-0020 yet.')
func entraDeployment(slug string, env string) string => fit64('entra-${s(slug)}-${e(env)}')

@export()
@description('Portal deployment (portal.bicep, subscription scope of the portal host environment): portal-{prefix}-{env}.')
func portalDeployment(prefix string, env string) string => fit64('portal-${p(prefix)}-${e(env)}')

@export()
@description('Deployment of the portal-side private endpoint of one app vault (infra/app/portal-vault-endpoint.bicep, ADR-0025), in the portal resource group of the portal host environment: pep-portal-{slug}-{env}, env = the vault\'s environment. Never equal to portal-{prefix}-{env} (portalDeployment) or another app\'s (slugs and environment names are checked tokens).')
func portalEndpointDeployment(slug string, env string) string => fit64('pep-portal-${s(slug)}-${e(env)}')

@export()
@description('Entra app registration uniqueName (immutable in Entra, and kept by a deleted application for 30 days): {prefix}-{slug}-{env} for incarnation 0 (app.yaml incarnation, ADR-0061), {prefix}-{slug}-{env}--i{incarnation} above it, so a new app with a deleted app\'s slug gets its own registration. Injective: prefix and env have no hyphen and a slug never contains --.')
func entraApplicationUniqueName(prefix string, slug string, env string, incarnation int) string =>
  inc(incarnation) == 0 ? '${p(prefix)}-${s(slug)}-${e(env)}' : '${p(prefix)}-${s(slug)}-${e(env)}--i${inc(incarnation)}'

@export()
@description('App group uniqueName and mailNickname (ADR-0077; uniqueName is immutable in Entra, a mail nickname at most 64 characters): {prefix}-{slug}-{kind}-{role} with the role value in lower case and dots as underscores, plus --i{incarnation} above 0 (ADR-0061). Injective: prefix, kind and role have no hyphen and a slug never contains --.')
func appGroupUniqueName(prefix string, slug string, environmentKind string, role string, incarnation int) string =>
  fit64(inc(incarnation) == 0
    ? '${p(prefix)}-${s(slug)}-${kind(environmentKind)}-${roleToken(role)}'
    : '${p(prefix)}-${s(slug)}-${kind(environmentKind)}-${roleToken(role)}--i${inc(incarnation)}')

@export()
@description('App group display name (ADR-0077): {authentication.groupNamePrefix} - {app title} - Prod|Non-prod - {role display name}.')
func appGroupDisplayName(namePrefix string, appTitle string, environmentKind string, roleDisplayName string) string =>
  fit256('${namePrefix} - ${appTitle} - ${kind(environmentKind) == 'prod' ? 'Prod' : 'Non-prod'} - ${roleDisplayName}')

@export()
@description('Entra app registration display name: app title, plus " ({env})" on non-prod-kind environments.')
func entraApplicationDisplayName(appTitle string, env string, environmentKind string) string =>
  fit256(environmentKind == 'prod' ? appTitle : '${appTitle} (${e(env)})')

@export()
@description('Azure DevOps service connection of an app environment: sc-{slug}-{env}.')
func adoServiceConnection(slug string, env string) string => 'sc-${s(slug)}-${e(env)}'

@export()
@description('Platform service connection of an environment\'s provisioning identity: sc-platform-provisioning-{env}, with the logical name; the platform environment\'s is sc-platform-provisioning (ADR-0084 section 7). Also the name of that identity\'s federated credential.')
func provisioningServiceConnection(env string) string => env == 'platform' ? 'sc-platform-provisioning' : fit120('sc-platform-provisioning-${e(env)}')

@export()
@description('Platform service connection of an instance identity: purpose = ado | entra -> sc-platform-ado | sc-platform-entra. Also the name of that identity\'s federated credential.')
func instanceServiceConnection(purpose string) string =>
  contains(['ado', 'entra'], purpose)
    ? 'sc-platform-${purpose}'
    : fail('naming: unknown instance service connection purpose "${purpose}".')

@export()
@description('Azure DevOps environment of an app: {slug}-{env}.')
func adoEnvironment(slug string, env string) string => '${s(slug)}-${e(env)}'

@export()
@description('Azure DevOps delivery pipeline (folder \\apps): delivery-{slug}.')
func adoDeliveryPipeline(slug string) string => 'delivery-${s(slug)}'

@export()
@description('Azure DevOps platform pipeline of an environment (folder \\platform, ADR-0043): platform-{env}; the platform environment\'s is environment, because \\platform\\platform would repeat its folder\'s word (ADR-0084 section 7).')
func adoPlatformPipeline(env string) string => env == 'platform' ? 'environment' : 'platform-${e(env)}'

@export()
@description('Azure DevOps environment carrying the Approval of an environment\'s platform pipeline (ADR-0043): platform-{env}; the platform environment\'s is platform (ADR-0084 section 7). Never equal to an app\'s {slug}-{env}: the slug `platform` is reserved and environment names have no hyphen.')
func adoPlatformEnvironment(env string) string => env == 'platform' ? 'platform' : 'platform-${e(env)}'

// ------------------------------------------------------------------------------------------
// GitHub (ADR-0081 section 3, US16.06). An organisation can hold other work, so every name of the
// organisation (repositories, teams, rulesets, the GitHub Apps) starts with the instance prefix; the
// names inside one of the instance's own repositories (its environments, the caller file) don't need
// it. No Bicep deploys them: the CLI's and the portal's ports compute them, held equal by the vectors.
// ------------------------------------------------------------------------------------------

// An app slug as a GitHub name part: `core` and `platform-config` would give an app the name of a
// platform repository ({prefix}-core, {prefix}-platform-config), so GitHub refuses them; `platform`
// and `portal` are reserved everywhere.
func gs(slug string) string =>
  contains(['core', 'platform-config'], s(slug))
    ? fail('naming: the app slug "${slug}" is reserved on GitHub (core, platform-config: the platform repositories, ADR-0081).')
    : slug

func githubAppRole(role string) string =>
  contains(['automation', 'portal'], role) ? role : fail('naming: unknown GitHub App role "${role}" (automation or portal).')

@export()
@description('GitHub repository of an app or website (ADR-0081 section 3): {prefix}-{slug}.')
func githubRepository(prefix string, slug string) string => fit100('${p(prefix)}-${gs(slug)}')

@export()
@description('GitHub repository of the instance\'s platform-config: {prefix}-platform-config.')
func githubPlatformConfigRepository(prefix string) string => '${p(prefix)}-platform-config'

@export()
@description('GitHub repository holding the instance\'s copy of core (ADR-0067 on GitHub): {prefix}-core.')
func githubCoreRepository(prefix string) string => '${p(prefix)}-core'

@export()
@description('GitHub team of the platform team (the approvers, CODEOWNERS of platform-config): {prefix}-platform. Never an app team: the slug platform is reserved.')
func githubPlatformTeam(prefix string) string => '${p(prefix)}-platform'

@export()
@description('GitHub team of an app, with write access to its repository (ADR-0081 section 7): {prefix}-{slug}.')
func githubAppTeam(prefix string, slug string) string => '${p(prefix)}-${gs(slug)}'

@export()
@description('GitHub environment of an app or website environment, in its own repository: {env}.')
func githubAppEnvironment(env string) string => e(env)

@export()
@description('GitHub environment of a website\'s draft, in its own repository (ADR-0090 section 9): {env}-draft, deployments from the branch draft only. An environment\'s name has no hyphen, so it never meets another environment\'s names.')
func githubAppDraftEnvironment(env string) string => '${e(env)}-draft'

@export()
@description('GitHub environment of an app\'s preview before a reviewed promotion, in its own repository (ADR-0090 section 11): {env}-preview, without reviewers, so the what-if never waits for the review it informs.')
func githubAppPreviewEnvironment(env string) string => '${e(env)}-preview'

@export()
@description('Federated credential of an app\'s or website\'s delivery identity for core\'s delivery workflow in one environment of its repository (ADR-0090 section 11), by role: live github-{env} (the environment {env}), draft github-{env}-draft (a website\'s draft) or preview github-{env}-preview (an app\'s what-if before a reviewed promotion). An environment\'s name has no hyphen, so they never collide, and never equal fic-ado-{slug}-{env} (deliveryFederatedCredential).')
func githubDeliveryCredential(env string, role string) string =>
  role == 'live'
    ? 'github-${e(env)}'
    : role == 'draft'
        ? 'github-${e(env)}-draft'
        : role == 'preview' ? 'github-${e(env)}-preview' : fail('naming: unknown delivery credential role "${role}" (live, draft or preview).')

@export()
@description('GitHub environment carrying the review of an environment\'s platform workflow, in platform-config (ADR-0043 on GitHub): platform-{env}, with the logical name; the platform environment\'s is platform (ADR-0084 section 7).')
func githubPlatformEnvironment(env string) string => env == 'platform' ? 'platform' : 'platform-${e(env)}'

@export()
@description('GitHub environment of an environment\'s platform plan, in platform-config (no reviewers, the default branch only): platform-{env}-plan; the platform environment\'s is platform-plan (ADR-0084 section 7). Its own name, so the plan\'s federated credential names its environment as the deploy\'s does (ADR-0081 section 6). Never an Entra environment of an app environment: plan is a refused environment name.')
func githubPlatformPlanEnvironment(env string) string => env == 'platform' ? 'platform-plan' : 'platform-${e(env)}-plan'

@export()
@description('Federated credential of an environment\'s provisioning identity for core\'s platform workflow on GitHub, job deploy in platform-{env}: github-platform-{env} (ADR-0081 section 6); the platform environment\'s is github-platform (ADR-0084 section 7).')
func githubPlatformCredential(env string) string => env == 'platform' ? 'github-platform' : 'github-platform-${e(env)}'

@export()
@description('Federated credential of an environment\'s provisioning identity for core\'s platform workflow on GitHub, job plan in platform-{env}-plan: github-platform-{env}-plan; the platform environment\'s is github-platform-plan (ADR-0084 section 7).')
func githubPlatformPlanCredential(env string) string => env == 'platform' ? 'github-platform-plan' : 'github-platform-${e(env)}-plan'

@export()
@description('Core\'s reusable platform workflow, as a job\'s job_workflow_ref names it before its @ref (ADR-0081 sections 4 and 6): {org}/{prefix}-core/.github/workflows/saf-platform.yml.')
func githubPlatformWorkflow(org string, prefix string) string => '${org}/${p(prefix)}-core/.github/workflows/saf-platform.yml'

@export()
@description('GitHub environment of an environment\'s provisioning jobs, in platform-config (ADR-0090 section 4): provisioning-{env}, with the logical name. No reviewers, the default branch only; the jobs sign in there as that environment\'s provisioning identity.')
func githubProvisioningEnvironment(env string) string => 'provisioning-${e(env)}'

@export()
@description('GitHub environment of the provisioning jobs that sign in as id-{prefix}-github-automation, the automation App\'s signer, in platform-config (ADR-0090 section 4): github. No reviewers, the default branch only.')
func githubAutomationEnvironment() string => 'github'

@export()
@description('Federated credential of an environment\'s provisioning identity for core\'s provisioning workflow on GitHub, in provisioning-{env} (ADR-0090 section 4): github-provisioning-{env}.')
func githubProvisioningCredential(env string) string => 'github-provisioning-${e(env)}'

@export()
@description('Federated credential of id-{prefix}-github-automation for core\'s provisioning workflow on GitHub, in the environment github (ADR-0090 section 4): github-automation.')
func githubAutomationCredential() string => 'github-automation'

@export()
@description('Core\'s reusable provisioning workflow, as a job\'s job_workflow_ref names it before its @ref (ADR-0090 section 1): {org}/{prefix}-core/.github/workflows/saf-provisioning.yml.')
func githubProvisioningWorkflow(org string, prefix string) string => '${org}/${p(prefix)}-core/.github/workflows/saf-provisioning.yml'

@export()
@description('GitHub environment of the Entra job of an environment that hosts apps, in platform-config (ADR-0090 section 4): platform-entra-{env}. It always exists, since the Entra provisioning identity\'s credential names it; the platform team reviews there with approvals.entraChanges separate (ADR-0051 on GitHub). The platform environment hosts no app, so it has none (ADR-0084 section 7).')
func githubEntraEnvironment(env string) string =>
  env == 'platform'
    ? fail('naming: the platform environment hosts no app, so it has no Entra environment (ADR-0084 section 7).')
    : 'platform-entra-${e(env)}'

@export()
@description('Federated credential of id-{prefix}-entra-provisioning for core\'s provisioning workflow on GitHub, in platform-entra-{env} (ADR-0090 section 4): github-entra-{env}, one for each environment that hosts apps. The platform environment hosts no app, so it has none (ADR-0084 section 7).')
func githubEntraCredential(env string) string =>
  env == 'platform'
    ? fail('naming: the platform environment hosts no app, so the Entra provisioning identity has no credential for it (ADR-0084 section 7).')
    : 'github-entra-${e(env)}'

@export()
@description('Organisation ruleset on .github/workflows/** of the app and website repositories (by saf-delivery, ADR-0090 section 5; the automation App is its only bypass actor): {prefix}-workflows.')
func githubWorkflowsRuleset(prefix string) string => '${p(prefix)}-workflows'

@export()
@description('Organisation ruleset on the default branch of the app and website repositories (by saf-delivery, ADR-0090 section 5) that requires core\'s check workflow saf-checks.yml before a pull request merges (ADR-0083 section 4; the automation App is its only bypass actor): {prefix}-checks.')
func githubChecksRuleset(prefix string) string => '${p(prefix)}-checks'

@export()
@description('Ruleset of platform-config\'s default branch (a pull request, the check validation, no deletion or force push; no bypass): {prefix}-platform-config.')
func githubPlatformConfigRuleset(prefix string) string => '${p(prefix)}-platform-config'

@export()
@description('Second ruleset of platform-config\'s default branch, the review of the platform team (code owners, nobody approves their own last push); with approvals.allowSelfApproval the platform team may bypass it for pull requests, and only it: {prefix}-platform-config-review.')
func githubPlatformConfigReviewRuleset(prefix string) string => '${p(prefix)}-platform-config-review'

@export()
@description('Ruleset protecting the release tags of the instance\'s core repository (never updated or deleted): {prefix}-core-tags.')
func githubCoreTagsRuleset(prefix string) string => '${p(prefix)}-core-tags'

@export()
@description('Second ruleset of the instance\'s core repository: only organisation owners create a tag, any tag (the creation rule, bypass for organisation admins); {prefix}-core-tags stays without any bypass: {prefix}-core-tag-creation.')
func githubCoreTagCreationRuleset(prefix string) string => '${p(prefix)}-core-tag-creation'

@export()
@description('The platform-owned caller file in each app and website repository (ADR-0081 section 5).')
func githubCallerFile() string => '.github/workflows/saf-delivery.yml'

@export()
@description('The organisation\'s custom repository property marking the instance\'s repositories; its value is the prefix (ADR-0081 section 3).')
func githubInstanceProperty() string => 'saf-instance'

@export()
@description('The organisation\'s custom repository property marking the app and website repositories, which the organisation rulesets target, so platform-config and core stay outside them; its value is the prefix (ADR-0090 section 5).')
func githubDeliveryProperty() string => 'saf-delivery'

@export()
@description('The organisation\'s custom repository property marking the website repositories, which the organisation ruleset {prefix}-checks excludes, so a website\'s live publish stays a push; its value is the prefix (ADR-0091 section 4).')
func githubWebsiteProperty() string => 'saf-website'

@export()
@description('The organisation\'s custom repository property holding the SHA-256 of an app or website repository\'s platform data, the view in its repository variable SAF_PLATFORM: delivery refuses a view whose hash differs (ADR-0090 section 8).')
func githubPlatformViewProperty() string => 'saf-platform-view'

@export()
@description('GitHub App of the instance (ADR-0081 section 6), role automation or portal: {prefix}-{org}-{role}, the organisation\'s login in lower case, shortened to fit 34 characters. GitHub App names are unique across GitHub: a login is too, a prefix only within its organisation.')
func githubApp(org string, prefix string, role string) string =>
  githubAppName('${p(prefix)}-', githubLogin(org), '-${githubAppRole(role)}')

// A GitHub organisation's login in lower case (the schema's pattern: 1-39 letters, digits and hyphens, none at
// either end).
func githubLogin(org string) string =>
  length(org) >= 1 && length(org) <= 39 && onlyChars(toLower(org), '${lowerAlnum()}-') && !startsWith(org, '-') && !endsWith(org, '-')
    ? toLower(org)
    : fail('naming: invalid GitHub organisation "${org}" (1-39 letters, digits and hyphens, no hyphen at either end).')

// {head}{login}{suffix} in at most 34 characters, GitHub's limit for an App name: a long login loses its end, and a
// hyphen left at its new end.
func githubAppName(head string, login string, suffix string) string =>
  '${head}${githubAppHead(take(login, 34 - length(head) - length(suffix)))}${suffix}'

func githubAppHead(head string) string => endsWith(head, '-') ? take(head, length(head) - 1) : head

@export()
@description('Key Vault key holding a GitHub App\'s private key (non-exportable, sign only): github-app-{role}.')
func githubAppKey(role string) string => 'github-app-${githubAppRole(role)}'

// Functions of their own, not new values of instanceIdentity and customRoleDefinitionGuid: those are imported by
// change-detected templates (landing zone, environment, portal), whose compiled text, and so their units and
// hashes, would change for every instance.
@export()
@description('The signer of a GitHub instance\'s automation App key (ADR-0081 section 6), portal host only: id-{prefix}-github-automation.')
func githubAutomationIdentity(prefix string) string => fit128('id-${p(prefix)}-github-automation')

@export()
@description('Deterministic GUID (role definition name) of the GitHub App Key Signer custom role, seeded as customRoleDefinitionGuid seeds the others.')
func githubAppKeySignerRoleGuid(tenantId string, prefix string) string => guid(tenantId, p(prefix), 'saf-custom-role', 'github-app-key-signer')

@export()
@description('Role name of the GitHub App Key Signer custom role (bootstrap.bicep, ADR-0081 open question 9: read and sign one App key, nothing else): GitHub App Key Signer ({prefix}).')
func githubAppKeySignerRoleName(prefix string) string => 'GitHub App Key Signer (${p(prefix)})'

@export()
@description('Deterministic GUID (role definition name) of the Platform Deployment Operator custom role, seeded as customRoleDefinitionGuid seeds the others.')
func platformDeploymentOperatorRoleGuid(tenantId string, prefix string) string => guid(tenantId, p(prefix), 'saf-custom-role', 'platform-deployment-operator')

@export()
@description('Role name of the Platform Deployment Operator custom role (bootstrap.bicep, ADR-0082 section 2: subscription-scope deployments of a portal-only host, nothing else): Platform Deployment Operator ({prefix}).')
func platformDeploymentOperatorRoleName(prefix string) string => 'Platform Deployment Operator (${p(prefix)})'

// ------------------------------------------------------------------------------------------
// Custom role definitions (ADR-0021; Entra Deployment Operator: ADR-0033; Platform Job Secret
// Writer: ADR-0035), one definition per instance
// ------------------------------------------------------------------------------------------

@export()
@description('Role name of the App Deployer custom role: App Deployer ({prefix}).')
func appDeployerRoleName(prefix string) string => 'App Deployer (${p(prefix)})'

@export()
@description('Role name of the App Environment Joiner custom role: App Environment Joiner ({prefix}).')
func appEnvironmentJoinerRoleName(prefix string) string => 'App Environment Joiner (${p(prefix)})'

@export()
@description('Role name of the Entra Deployment Operator custom role (bootstrap.bicep, assignable only at rg-{prefix}-entra): Entra Deployment Operator ({prefix}).')
func entraDeploymentOperatorRoleName(prefix string) string => 'Entra Deployment Operator (${p(prefix)})'

@export()
@description('Role name of the Platform Job Secret Writer custom role (roles.bicep, assigned only to the Entra provisioning identity on each kvset job): Platform Job Secret Writer ({prefix}).')
func platformJobSecretWriterRoleName(prefix string) string => 'Platform Job Secret Writer (${p(prefix)})'

@export()
@description('Deterministic GUID (role definition name) of a custom role, seeded with tenant and prefix: role = app-deployer | app-environment-joiner | entra-deployment-operator | platform-job-secret-writer.')
func customRoleDefinitionGuid(tenantId string, prefix string, role string) string =>
  contains(['app-deployer', 'app-environment-joiner', 'entra-deployment-operator', 'platform-job-secret-writer'], role)
    ? guid(tenantId, p(prefix), 'saf-custom-role', role)
    : fail('naming: unknown custom role "${role}".')
