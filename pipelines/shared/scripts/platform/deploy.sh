#!/usr/bin/env bash
# deploy.sh — stage `deploy`, deployment job `deploy` on the environment platform-<env> (its
# Approval, ADR-0043) of the platform pipeline: AzureCLI@2 with sc-platform-provisioning-<env>.
#   1. The inputs again (pass 2); they must equal the approved plan's (artifact platform_plan).
# The environment, when the plan found it changed (plan.json environmentChanged):
#   2. A new environment (no record, or no platform registry yet): pass 1 (no digest, no job).
#   3. saf-jobs by the digest core's images.json pins, from coreImages.registry into the platform
#      registry (`az acr import --force`: a re-run finds the tag there).
#   4. Pass 2: environment.bicep with that digest (the kvset and dbinit jobs, Platform Job Secret
#      Writer for the Entra provisioning identity on each kvset job, the portal's readers).
#   5. Every job of an enabled mode runs that digest; otherwise the run fails.
# Then, in the portal host only, the portal when the plan found it changed (plan.json portal.changed;
# ADR-0043 decision 10, rule E16, deploy_portal):
#   6. The portal inputs again (`portal-inputs --pass auto`, with the SMTP password secret read again);
#      they must equal the approved plan's.
#   7. A new portal (no record): pass 1 (network, database, CAE, the registry role; no Container App).
#   8. With portal.clientId: saf-portal by the digest images.json pins into the platform registry
#      (`az acr import --force`), pass 2 (the Container App), which must then run that digest and get
#      a ready revision (/readyz) within 15 minutes.
#   9. Then, when the approved plan names the portal's former PostgreSQL server (ADR-0070 decision 6,
#      rule E18): its private endpoint, the server and the portal's postgres zone with its link are
#      deleted (plat_former_db_remove).
# Then, in every environment, the hosted demo when the plan found it changed (plan.json demo.changed; it runs in
# demo.environment, else the portal host, and is removed from any other; ADR-0079, rules E20, E21, deploy_demo):
#   10. The demo inputs again (`demo-inputs --pass auto`, the Easy Auth secret read again); they must equal the
#       approved plan's.
#   11. Off in instance.yaml, or in another environment: the removal list again (`demo-removal`), which must equal the approved one, then
#       plat_demo_remove: its two role assignments, Front Door objects, DNS records and resource group.
#   12. On: pass 1 (resource group, identity, CAE, roles, Front Door), then with demo.clientId and the secret
#       saf-demo by the digest images.json pins into the platform registry (`az acr import --force`) and pass 2
#       (the Container App with Easy Auth), which must then run that digest and get a ready revision.
# Artifact platform_deploy: result.json {deployment, passes, digest, jobs, portal: null | {deployment,
# passes, digest}, demo: null | {deployment, removed, passes, digest}}.
# Env: SAF_ENV_NAME, SAF_HOST_ENVIRONMENT, SAF_SERVICE_CONNECTION.

set -euo pipefail
# shellcheck source=plat-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/plat-lib.sh"

# deploy_portal: steps 6 to 9 (portal host only). Reads the globals of the steps above (names,
# registry, platform_rg); sets portal_names (its names, portal-names.bicep) and portal_result (JSON).
deploy_portal() {
  local approved_portal="$SAF_WS/in/platform_plan/portal-inputs.json" inputs_p deployment_p rg_p app_p target
  local source_registry portal_repo portal_digest state former_p last
  local -a passes_p=()
  [ -f "$approved_portal" ] || saf_die "artifact platform_plan has no portal-inputs.json"
  portal_names="$PLAT_DIR/portal-names.json"
  plat_names portal "$PLAT_DIR/inputs.json" "$portal_names"
  inputs_p="$PLAT_DIR/portal-inputs.json"
  # The ranges the approved plan resolved (ADR-0071), so the inputs equal the approved ones.
  portal_fd_ranges="$SAF_WS/in/platform_plan/fd-ranges.json"
  plat_portal_inputs auto "$inputs_p"
  jq -e --slurpfile a "$approved_portal" '. == $a[0]' "$inputs_p" > /dev/null \
    || saf_die "the portal inputs differ from the approved plan (instance.yaml or core changed since the plan stage): run the pipeline again"
  target="$(jq -r 'if .portalImageDigest == "" then 1 else 2 end' "$inputs_p")"
  deployment_p="$(plat_name "$portal_names" portalDeployment)"
  rg_p="$(plat_name "$portal_names" portalResourceGroup)"
  app_p="$(plat_name "$portal_names" portalContainerApp)"

  # The portal's DNS records in an Azure DNS zone are read again right before the deployments write them.
  plat_portal_dns_guard "$inputs_p"

  # 7. Pass 1 for a new portal, and the only pass while portal.clientId isn't set.
  plat_record "$deployment_p" "$PLAT_DIR/portal-record.json"
  if [ "$target" = 1 ]; then
    plat_arm create portal "$inputs_p" "$deployment_p" "$PLAT_DIR/portal-pass1.json"
    passes_p+=(1)
  elif [ ! -f "$PLAT_DIR/portal-record.json" ]; then
    plat_portal_inputs 1 "$PLAT_DIR/portal-inputs-pass1.json"
    plat_arm create portal "$PLAT_DIR/portal-inputs-pass1.json" "$deployment_p" "$PLAT_DIR/portal-pass1.json"
    passes_p+=(1)
  fi

  # 8. saf-portal into the platform registry, pass 2, the Container App on the pinned digest and ready.
  # TODO(verify): PLAT-7, the import by the provisioning identity from coreImages.registry (as PLAT-4).
  portal_digest=""
  if [ "$target" = 2 ]; then
    portal_digest="$(plat_portal_digest)"
    portal_repo="$(jq -er '.images["saf-portal"].repository' "$SAF_IMAGES_JSON")"
    [[ "$portal_repo" =~ ^[a-z0-9]([a-z0-9._/-]*[a-z0-9])?$ ]] || saf_die "images.json has no valid saf-portal repository"
    source_registry="$(plat_core_images_registry)"
    saf_info "Importing $source_registry/$portal_repo@$portal_digest into $registry"
    if ! az acr import --name "$registry" --resource-group "$platform_rg" --source "$source_registry/$portal_repo@$portal_digest" \
        --image "$portal_repo:sha256-${portal_digest#sha256:}" --force --only-show-errors > "$PLAT_DIR/portal-import.log" 2>&1; then
      saf_neutralise < "$PLAT_DIR/portal-import.log" | tail -n 20
      saf_die "the import of saf-portal into $registry failed"
    fi
    plat_arm create portal "$inputs_p" "$deployment_p" "$PLAT_DIR/portal-pass2.json"
    passes_p+=(2)
    state="$(plat_app_state "$rg_p" "$app_p" "$portal_repo" "$portal_digest")"
    [ "$state" = current ] || saf_die "the portal Container App $app_p does not run $portal_repo@$portal_digest after the deployment ($state)"
    saf_info "  $app_p runs $portal_repo@$portal_digest; waiting for a ready revision (/readyz)"
    plat_app_ready "$rg_p" "$app_p" 15 \
      || saf_die "the portal's latest revision is not ready after 15 minutes: /readyz needs the Azure DevOps grants of id-{prefix}-portal (the grants phase) and the portal database; the previous revision keeps serving"
    saf_info "  $app_p: the latest revision is ready"

    # 9. The portal's former PostgreSQL database (ADR-0070 decision 6, rule E18): only as the approved
    # plan names it, and only now that the portal's latest revision runs on Azure SQL and is ready.
    former_p="$(jq -r '.portal.formerDatabase // ""' "$plan")"
    if [ -n "$former_p" ]; then
      [ "$former_p" = "$(plat_name "$portal_names" portalFormerPostgresServer)" ] \
        || saf_die "the approved plan names $former_p as the portal's former PostgreSQL server, which is not the name naming.bicep gives it"
      saf_info "Removing the portal's former PostgreSQL database $former_p (ADR-0070): its private endpoint, the server and the postgres zone"
      plat_former_db_remove "$rg_p"
    fi
  fi
  # Records to create by hand for the portal's host name (a zone outside this subscription, ADR-0071).
  if [ -n "$(jq -r '.frontDoor.hostName' "$inputs_p")" ] && [ -z "$(jq -r '.frontDoor.dnsZoneId' "$inputs_p")" ]; then
    last="$PLAT_DIR/portal-pass${passes_p[-1]}.json"
    if [ -f "$last" ]; then
      saf_info "  Create these DNS records for $(jq -r '.frontDoor.hostName' "$inputs_p") by hand (the zone is not an Azure DNS zone in this subscription):"
      jq -r '.properties.outputs.frontDoor.value.dnsRecords // [] | .[] | "    \(.type) \(.name) -> \(.value)"' "$last" | saf_neutralise
    fi
  fi
  portal_result="$(jq -n --arg d "$deployment_p" --arg g "$portal_digest" --argjson p "$(printf '%s\n' "${passes_p[@]}" | jq -s .)" \
    '{deployment: $d, passes: $p, digest: $g}')"
  saf_info "Deployed $deployment_p (pass ${passes_p[*]})."
}

# deploy_demo: steps 10 to 12 (every environment). Reads the globals of the steps above (names, registry,
# platform_rg, subscription); sets demo_names (its names, demo-names.bicep) and demo_result (JSON).
deploy_demo() {
  local approved_demo="$SAF_WS/in/platform_plan/demo-inputs.json" inputs_d deployment_d rg_d app_d target
  local source_registry demo_repo demo_digest state removal approved_removal
  local -a passes_d=() record_args=()
  [ -f "$approved_demo" ] || saf_die "artifact platform_plan has no demo-inputs.json"
  demo_names="$PLAT_DIR/demo-names.json"
  plat_names demo "$PLAT_DIR/inputs.json" "$demo_names"
  inputs_d="$PLAT_DIR/demo-inputs.json"
  # The ranges the approved plan resolved, so the inputs equal the approved ones.
  portal_fd_ranges="$SAF_WS/in/platform_plan/fd-ranges.json"
  plat_demo_inputs auto "$inputs_d"
  jq -e --slurpfile a "$approved_demo" '. == $a[0]' "$inputs_d" > /dev/null \
    || saf_die "the hosted demo's inputs differ from the approved plan (instance.yaml, its Easy Auth secret or core changed since the plan stage): run the pipeline again"
  deployment_d="$(plat_name "$demo_names" demoDeployment)"
  rg_d="$(plat_name "$demo_names" demoResourceGroup)"
  app_d="$(plat_name "$demo_names" demoContainerApp)"

  # 11. Off, or in another environment: remove what the approved plan found here, named again from the same names
  # and record.
  if [ "$(jq -r '.enabled' "$inputs_d")" != true ]; then
    approved_removal="$SAF_WS/in/platform_plan/demo-removal.json"
    [ -f "$approved_removal" ] || saf_die "artifact platform_plan has no demo-removal.json"
    removal="$PLAT_DIR/demo-removal.json"
    plat_record "$deployment_d" "$PLAT_DIR/demo-record.json"
    if [ -f "$PLAT_DIR/demo-record.json" ]; then record_args=(--record "$PLAT_DIR/demo-record.json"); fi
    saf_cli environment demo-removal --names "$demo_names" --subscription "$subscription" "${record_args[@]}" --output "$removal" > /dev/null
    jq -e --slurpfile a "$approved_removal" '. == $a[0]' "$removal" > /dev/null \
      || saf_die "the hosted demo's removal list differs from the approved plan's: run the pipeline again"
    saf_info "Removing the hosted demo from $env_name (ADR-0079): it is off in instance.yaml, or demo.environment is another environment"
    plat_demo_remove "$removal"
    demo_result="$(jq -n --arg d "$deployment_d" '{deployment: $d, removed: true, passes: [], digest: ""}')"
    saf_info "Removed the hosted demo."
    return 0
  fi

  # 12. On: pass 1 every time (the identity's roles propagate while saf-demo is imported), then pass 2.
  target="$(jq -r 'if .demoImageDigest == "" then 1 else 2 end' "$inputs_d")"
  plat_demo_dns_guard "$inputs_d"
  plat_demo_inputs 1 "$PLAT_DIR/demo-inputs-pass1.json"
  plat_arm create demo "$PLAT_DIR/demo-inputs-pass1.json" "$deployment_d" "$PLAT_DIR/demo-pass1.json"
  passes_d+=(1)
  demo_digest=""
  if [ "$target" = 2 ]; then
    demo_digest="$(plat_demo_digest)"
    demo_repo="$(jq -er '.images["saf-demo"].repository' "$SAF_IMAGES_JSON")"
    [[ "$demo_repo" =~ ^[a-z0-9]([a-z0-9._/-]*[a-z0-9])?$ ]] || saf_die "images.json has no valid saf-demo repository"
    source_registry="$(plat_core_images_registry)"
    saf_info "Importing $source_registry/$demo_repo@$demo_digest into $registry"
    if ! az acr import --name "$registry" --resource-group "$platform_rg" --source "$source_registry/$demo_repo@$demo_digest" \
        --image "$demo_repo:sha256-${demo_digest#sha256:}" --force --only-show-errors > "$PLAT_DIR/demo-import.log" 2>&1; then
      saf_neutralise < "$PLAT_DIR/demo-import.log" | tail -n 20
      saf_die "the import of saf-demo into $registry failed"
    fi
    plat_arm create demo "$inputs_d" "$deployment_d" "$PLAT_DIR/demo-pass2.json"
    passes_d+=(2)
    state="$(plat_app_state "$rg_d" "$app_d" "$demo_repo" "$demo_digest")"
    [ "$state" = current ] || saf_die "the hosted demo's Container App $app_d does not run $demo_repo@$demo_digest after the deployment ($state)"
    saf_info "  $app_d runs $demo_repo@$demo_digest; waiting for a ready revision (/healthz)"
    # TODO(verify) DEMO-6: latestReadyRevisionName with minReplicas 0 (the new revision starts a replica once).
    plat_app_ready "$rg_d" "$app_d" 10 \
      || saf_die "the hosted demo's latest revision is not ready after 10 minutes: see its system log (the image pull with id-{prefix}-demo-{env}, the Easy Auth secret's Key Vault reference)"
    saf_info "  $app_d: the latest revision is ready"
  fi
  if [ -z "$(jq -r '.frontDoor.dnsZoneId' "$inputs_d")" ]; then
    saf_info "  Create these DNS records for $(jq -r '.frontDoor.hostName' "$inputs_d") by hand (the zone is not an Azure DNS zone in this subscription):"
    jq -r '.properties.outputs.frontDoor.value.dnsRecords // [] | .[] | "    \(.type) \(.name) -> \(.value)"' "$PLAT_DIR/demo-pass1.json" | saf_neutralise
  fi
  demo_result="$(jq -n --arg d "$deployment_d" --arg g "$demo_digest" --argjson p "$(printf '%s\n' "${passes_d[@]}" | jq -s .)" \
    '{deployment: $d, removed: false, passes: $p, digest: $g}')"
  saf_info "Deployed $deployment_d (pass ${passes_d[*]})."
}

saf_require_env SAF_ENV_NAME SAF_HOST_ENVIRONMENT SAF_SERVICE_CONNECTION
out="$SAF_OUT/platform_deploy"
rm -rf "$out"
mkdir -p "$out"
approved="$SAF_WS/in/platform_plan/inputs.json"
[ -f "$approved" ] || saf_die "artifact platform_plan has no inputs.json"
plan="$SAF_WS/in/platform_plan/plan.json"
[ -f "$plan" ] || saf_die "artifact platform_plan has no plan.json"
env_changed="$(jq -r '.environmentChanged' "$plan")"
portal_changed="$(jq -r '.portal.changed // false' "$plan")"
demo_changed="$(jq -r '.demo.changed // false' "$plan")"
[[ "$env_changed" =~ ^(true|false)$ && "$portal_changed" =~ ^(true|false)$ && "$demo_changed" =~ ^(true|false)$ ]] \
  || saf_die "plan.json has no valid environmentChanged, portal.changed and demo.changed"

plat_env_values
plat_login_check
saf_bicep_pin_check

# 1. What was approved is what is deployed.
plat_inputs 2 "$PLAT_DIR/inputs.json"
jq -e --slurpfile a "$approved" '. == $a[0]' "$PLAT_DIR/inputs.json" > /dev/null \
  || saf_die "the inputs differ from the approved plan (instance.yaml or core changed since the plan stage): run the pipeline again"
names="$PLAT_DIR/environment-names.json"
plat_names environment "$PLAT_DIR/inputs.json" "$names"
deployment="$(plat_name "$names" platformDeployment)"
platform_rg="$(plat_name "$names" platformResourceGroup)"
registry="$(plat_name "$names" platformRegistry)"
[[ "$registry" =~ ^[a-z0-9]{5,50}$ ]] || saf_die "platform-names.bicep returned no valid platform registry name"

passes=()
digest=""
jobs_json="$PLAT_DIR/jobs.json"
printf '[]\n' > "$jobs_json"
if [ "$env_changed" = true ]; then
  # 2. Pass 1 for a new environment.
  plat_record "$deployment" "$PLAT_DIR/record.json"
  if [ ! -f "$PLAT_DIR/record.json" ] || ! az resource show --resource-group "$platform_rg" --name "$registry" \
      --resource-type Microsoft.ContainerRegistry/registries --query id --output tsv --only-show-errors > /dev/null 2>&1; then
    plat_inputs 1 "$PLAT_DIR/inputs-pass1.json"
    plat_arm create environment "$PLAT_DIR/inputs-pass1.json" "$deployment" "$PLAT_DIR/pass1.json"
    passes+=(1)
  fi

  # 3. saf-jobs into the platform registry. TODO(verify): PLAT-4, the import by the provisioning
  # identity (Contributor) from coreImages.registry, as for saf-placeholder (azure-post.sh).
  digest="$(plat_jobs_digest)"
  repo="$(jq -er '.images["saf-jobs"].repository' "$SAF_IMAGES_JSON")"
  [[ "$repo" =~ ^[a-z0-9]([a-z0-9._/-]*[a-z0-9])?$ ]] || saf_die "images.json has no valid saf-jobs repository"
  source_registry="$(plat_core_images_registry)"
  saf_info "Importing $source_registry/$repo@$digest into $registry"
  if ! az acr import --name "$registry" --resource-group "$platform_rg" --source "$source_registry/$repo@$digest" \
      --image "$repo:sha256-${digest#sha256:}" --force --only-show-errors > "$PLAT_DIR/import.log" 2>&1; then
    saf_neutralise < "$PLAT_DIR/import.log" | tail -n 20
    saf_die "the import of saf-jobs into $registry failed"
  fi

  # 4. Pass 2.
  plat_arm create environment "$PLAT_DIR/inputs.json" "$deployment" "$PLAT_DIR/pass2.json"
  passes+=(2)

  # 5. The jobs run the pinned digest.
  while IFS=$'\t' read -r kvset dbinit; do
    for job in "$kvset" "$dbinit"; do
      state="$(plat_job_state "$platform_rg" "$job" "$repo" "$digest")"
      [ "$state" = current ] || saf_die "the job $job does not run $repo@$digest after the deployment ($state)"
      jq --arg j "$job" '. + [$j]' "$jobs_json" > "$jobs_json.tmp" && mv "$jobs_json.tmp" "$jobs_json"
      saf_info "  $job runs $repo@$digest"
    done
  done < <(jq -r '.outputs.jobs[] | [.kvset, .dbinit] | @tsv' "$names")
  saf_info "Deployed $deployment (pass ${passes[*]})."
else
  saf_info "Platform environment $deployment: up to date in the plan, not deployed."
fi

# 6-8. The portal (portal host only).
portal_result=null
if [ "$portal_changed" = true ]; then
  [ "$env_name" = "$SAF_HOST_ENVIRONMENT" ] || saf_die "the plan has a portal change, but $env_name is not the portal host (template bug)"
  deploy_portal
fi

# 10-12. The hosted demo (every environment: deployed in demo.environment, removed from any other; ADR-0079).
demo_result=null
if [ "$demo_changed" = true ]; then
  deploy_demo
fi

jq -n --arg d "$deployment" --arg g "$digest" --argjson p "$(printf '%s\n' "${passes[@]}" | jq -s .)" \
  --slurpfile j "$jobs_json" --argjson portal "$portal_result" --argjson demo "$demo_result" \
  '{deployment: $d, passes: $p, digest: $g, jobs: $j[0], portal: $portal, demo: $demo}' > "$out/result.json"
