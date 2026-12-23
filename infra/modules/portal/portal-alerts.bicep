// The platform team's alerts on the portal itself (US17.16, docs/runbooks/operate-instance.md), in the portal
// resource group, deployed by portal.bicep in pass 2 (with the Container App). Two log search alerts on the host
// environment's workspace, both on the line every portal replica logs once a minute (portal/api/src/background/jobs.ts
// PortalHeartbeat): msg "portal state" with ready (what /readyz answers), database (it answered within ten seconds),
// overdue (the background jobs that haven't run for twice their interval and at least fifteen minutes more) and core.
// The line reaches ContainerAppConsoleLogs through the portal CAE's diagnostic setting; its _ResourceId is the managed
// environment (LOG-2), so the rows are those of the portal's Container App and container in that environment.
//
//   alert-{prefix}-portal-notready  severity 1: no replica logged ready in the ten minutes that ended five minutes ago
//                                   (the five minutes leave room for the ingestion delay, LOG-5: p90 about four minutes).
//                                   A portal that is down, crash-looping, stuck before its configuration or migrations,
//                                   or stopped logs no such line. Evaluated every five minutes: it fires 10 to 20
//                                   minutes after the portal stopped being ready, and resolves by itself.
//   alert-{prefix}-portal-jobs      severity 2: more than two lines of a ready replica in fifteen minutes name an overdue
//                                   job or say the database didn't answer (background work stopped). Resolves by itself.
//
// Receivers: the host environment's action group ag-{prefix}-{role}-{token} (environment.bicep, existing): the
// addresses of notifications.email.platformTeamAddress (set with or without the portal's email, US17.37), or none
// while instance.yaml has no address. The rules run without an identity of their own, as entra-audit-alert.bicep's.
// Verify in sandbox: OPER-2 (the line in the table, the not-ready rule fires and resolves; the action group in another
// resource group), OPER-3 (the jobs rule).

@description('The instance prefix (naming).')
param prefix string

@description('Region of the portal (portal.bicep location): the rules\' region.')
param location string

@description('Resource ID of the host environment\'s Log Analytics workspace (the rules\' scope).')
param workspaceId string

@description('Resource ID of the portal\'s managed environment (the _ResourceId of its console log rows).')
param managedEnvironmentId string

@description('The portal\'s Container App name (naming portalContainerApp).')
param containerAppName string

@description('The portal\'s container name in the Container App (modules/portal/portal-app.bicep).')
param containerName string

@description('Resource ID of the action group that receives the alerts.')
param actionGroupId string

param tags object

import { portalAlert as namePortalAlert } from '../naming/naming.bicep'

// One string per query, the names replaced in (they come from naming.bicep and ARM, never from a person).
var lines = replace(
  replace(
    replace(
      '''ContainerAppConsoleLogs
| where _ResourceId =~ "__ENVIRONMENT__" and ContainerAppName == "__APP__" and ContainerName == "__CONTAINER__"
| where Log contains '"msg":"portal state"'
| extend line = parse_json(Log)
| where tostring(line.msg) == "portal state"''',
      '__ENVIRONMENT__',
      toLower(managedEnvironmentId)
    ),
    '__APP__',
    containerAppName
  ),
  '__CONTAINER__',
  containerName
)

var notReadyQuery = '${lines}\n| where TimeGenerated between (ago(15m) .. ago(5m))\n| where tobool(line.ready)\n'
var jobsQuery = '${lines}\n| where tobool(line.ready) and (array_length(line.overdue) > 0 or not(tobool(line.database)))\n'

var rules = [
  {
    check: 'notready'
    severity: 1
    description: 'The portal has not been ready for at least ten minutes: no replica logged the line "portal state" with ready true. Check its revisions and logs (docs/runbooks/operate-instance.md, The portal is not ready).'
    query: notReadyQuery
    operator: 'LessThan'
    threshold: 1
  }
  {
    check: 'jobs'
    severity: 2
    description: 'Background work of the portal stopped: a job is overdue, or the portal\'s database does not answer. See Settings > Portal status and docs/runbooks/operate-instance.md (Background work stopped).'
    query: jobsQuery
    operator: 'GreaterThan'
    threshold: 2
  }
]

resource alerts 'Microsoft.Insights/scheduledQueryRules@2026-03-01' = [
  for r in rules: {
    name: namePortalAlert(prefix, r.check)
    location: location
    tags: tags
    kind: 'LogAlert'
    properties: {
      displayName: namePortalAlert(prefix, r.check)
      description: r.description
      severity: r.severity
      enabled: true
      scopes: [
        workspaceId
      ]
      evaluationFrequency: 'PT5M'
      windowSize: 'PT15M'
      autoMitigate: true
      criteria: {
        allOf: [
          {
            query: r.query
            timeAggregation: 'Count'
            operator: r.operator
            threshold: r.threshold
            failingPeriods: {
              numberOfEvaluationPeriods: 1
              minFailingPeriodsToAlert: 1
            }
          }
        ]
      }
      actions: {
        actionGroups: [
          actionGroupId
        ]
      }
    }
  }
]

output alertRuleIds string[] = [for (r, i) in rules: alerts[i].id]
