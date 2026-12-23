#!/usr/bin/env bash
# website-publish.sh validate|content|scan|release — the trusted publish job `release` of a public
# website (templates/stages/website-stage.yml; ADR-0080, amended 2026-11-29 and 2026-11-30). Nothing of the
# website runs here: its checkout is data, and the platform publishes the plain files of public/ as they are.
#
#   validate  `platform pipeline validate-run` (SAF_PARAMS_JSON: the five parameters against instance.yaml,
#             app.yaml's kind, the core release tag; a delivery.yml that still names a build is refused here,
#             at run time), then the branch: the target (SAF_TARGET live or draft, which the template chose at
#             compile time from Build.SourceBranch) must be the branch that triggered the run
#             (BUILD_SOURCEBRANCH) AND the app ref this job checked out (RESOURCES_REPOSITORIES_APP_REF): the
#             default branch for live, refs/heads/draft for draft. Anything else fails before any Azure call.
#   content   `platform pipeline website-inputs` (authoritative: platform.yaml + app.yaml; an npm build or another
#             folder in platform.yaml stops it), then public/ of the checkout packed as saf-out/site/site.tar
#             (saf_pack_site, artifact `site`), extracted with saf_extract_site and checked by
#             `platform pipeline website-manifest`: site-files.json (every file's SHA-256, size, Content-Type and
#             Cache-Control) with the content hash, in saf-out/release-manifest. A refusal of the files is the
#             failure `content` (saf_website_failure).
#   scan      The pinned Trivy, offline, from a clean working directory with a scrubbed environment, the
#             platform-owned --config and --ignorefile and every update and lookup off (as scan.sh for images):
#             `--scanners secret` over the content; any finding stops the publish (the content is public;
#             `platform pipeline website-secrets`), the failure `secret`. The secret scanner needs no database.
#             Results in saf-out/release-manifest/scan/ (the artifact release-manifest).
#   release   `platform pipeline website-release-manifest` -> release-manifest.json (kind website, target
#             live or draft, contentHash also as digest; run, commit, app ref, core/CLI versions).
#   stage     GitHub only, the publish job of saf-website.yml before it signs in (ADR-0090 section 8, US16.13 criterion
#             6): `platform pipeline website-run` decides the run again, and its target, action, GitHub environment
#             and source run must be those the job check gave this job; then the content the job check kept (the
#             artifacts site and release-manifest, downloaded into in/) must have the SHA-256 check gave
#             (SAF_SITE_SHA256 of site.tar, SAF_MANIFEST_SHA256 of release-manifest.json), and is staged where
#             website-deploy.sh reads it. Going back stages nothing here (website-record.sh read does, after the
#             sign-in): no content of check may be there, and no hash given.
#
# Env: SAF_PARAMS_JSON, SAF_SLUG, SAF_DEFAULT_BRANCH, SAF_TARGET, BUILD_SOURCEBRANCH,
# RESOURCES_REPOSITORIES_APP_REF, RESOURCES_REPOSITORIES_CORE_REF (validate); SAF_SLUG (content); SAF_SLUG,
# SAF_TARGET, the run ID (SAF_RUN_ID, ci.sh), on Azure DevOps RESOURCES_REPOSITORIES_APP_REF,
# RESOURCES_REPOSITORIES_APP_VERSION and RESOURCES_REPOSITORIES_CORE_REF, on GitHub SAF_CORE_REF (core's release tag
# from the job core; the commit and ref are the runner's GITHUB_SHA and GITHUB_REF, read by the CLI) (release);
# SAF_TARGET, SAF_ACTION, SAF_GITHUB_ENVIRONMENT, SAF_SOURCE_RUN_ID, SAF_SITE_SHA256, SAF_MANIFEST_SHA256 and the
# dispatch's SAF_INPUT_ACTION, SAF_INPUT_TARGET_ENVIRONMENT, SAF_INPUT_SOURCE_RUN_ID (stage). The template or workflow
# maps them with `env:`; none is a macro or an expression in script text. Azure DevOps steps run with
# `target.commands: restricted`; untrusted text is printed only neutralised.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

work="$SAF_WORK/website"
manifest_dir="$SAF_OUT/release-manifest"
mkdir -p "$work" "$manifest_dir"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

case "${1:-}" in
  validate)
    saf_require_env SAF_PARAMS_JSON SAF_SLUG SAF_DEFAULT_BRANCH SAF_TARGET BUILD_SOURCEBRANCH RESOURCES_REPOSITORIES_APP_REF RESOURCES_REPOSITORIES_CORE_REF
    saf_check_names
    saf_cli pipeline validate-run --instance "$SAF_CONFIG/instance.yaml"
    [[ "$SAF_DEFAULT_BRANCH" == refs/heads/* ]] || saf_die "SAF_DEFAULT_BRANCH must start with refs/heads/"
    case "$SAF_TARGET" in
      live) want="$SAF_DEFAULT_BRANCH" ;;
      draft) want="refs/heads/draft" ;;
      *) saf_die "SAF_TARGET must be live or draft" ;;
    esac
    [ "$SAF_DEFAULT_BRANCH" != refs/heads/draft ] || saf_die "a website's default branch can't be draft (check website-draft-branch)"
    if [ "$BUILD_SOURCEBRANCH" != "$want" ]; then
      saf_die "this run was not started by its $SAF_TARGET branch: a website publishes only its default branch (live) and the branch draft (its draft)"
    fi
    if [ "$RESOURCES_REPOSITORIES_APP_REF" != "$want" ]; then
      saf_die "the website's checkout is not its $SAF_TARGET branch: a run started by hand must take the same branch for the website's repository"
    fi
    saf_info "Publishing the website's $SAF_TARGET branch."
    ;;
  content)
    saf_require_env SAF_SLUG
    saf_check_names
    [ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"
    saf_cli pipeline website-inputs \
      --manifest "$SAF_APP/platform.yaml" \
      --app-dir "$SAF_APP" \
      --app-yaml "$SAF_CONFIG/apps/$SAF_SLUG/app.yaml" \
      --slug "$SAF_SLUG" \
      --output "$work/website-inputs.json"
    saf_pack_site "$(jq -er '.output' "$work/website-inputs.json")" "$work/website-inputs.json" "$work/site-files-checkout.json"
    rm -rf "$work/content"
    saf_extract_site "$SAF_OUT/site/site.tar" "$work/content"
    if ! saf_cli pipeline website-manifest --content "$work/content" --inputs "$work/website-inputs.json" --output "$manifest_dir/site-files.json"; then
      saf_website_failure content
      saf_die "the website's files can't be published as they are (see above)"
    fi
    ;;
  scan)
    [ -d "$work/content" ] || saf_die "run 'website-publish.sh content' first"
    trivy_bin="$(command -v trivy)" || saf_die "trivy is not installed (install-tool.sh trivy)"
    trivy_cache="$SAF_WORK/trivy-cache"
    config="$SAF_DELIVERY/tools/trivy.yaml"
    ignorefile="$SAF_DELIVERY/tools/trivyignore.yaml"
    out="$manifest_dir/scan"
    mkdir -p "$out" "$trivy_cache"

    clean="$(mktemp -d)"
    mkdir -p "$clean/home" "$clean/tmp"
    cd "$clean"
    run_trivy() {
      env -i \
        HOME="$clean/home" \
        TMPDIR="$clean/tmp" \
        PATH="/usr/bin:/bin" \
        LANG=C.UTF-8 \
        "$trivy_bin" "$@"
    }
    log="$SAF_WORK/trivy.log"
    saf_info "Scanning the website with $(run_trivy --version | head -n 1)"
    # TODO(verify) WEB-12: Trivy's secret scanner runs offline without a vulnerability DB in the cache.
    if ! run_trivy fs \
        --cache-dir "$trivy_cache" \
        --config "$config" \
        --ignorefile "$ignorefile" \
        --skip-db-update \
        --skip-java-db-update \
        --skip-version-check \
        --disable-telemetry \
        --offline-scan \
        --no-progress \
        --scanners secret \
        --exit-code 0 \
        --timeout 10m \
        --format json \
        --output "$out/trivy-secrets.json" "$work/content" > "$log" 2>&1; then
      saf_neutralise < "$log" | tail -n 40
      saf_die "Trivy could not scan the website"
    fi
    saf_neutralise < "$log" | tail -n 20
    cd "$SAF_WS"
    rm -rf "$clean"

    if ! saf_cli pipeline website-secrets --trivy "$out/trivy-secrets.json" --output "$out/secrets.json"; then
      saf_website_failure secret
      saf_die "a password, key or token is in the website's files: nothing is published (the website keeps the version from before)"
    fi
    ;;
  release)
    saf_require_env SAF_SLUG SAF_TARGET SAF_RUN_ID
    saf_check_names
    case "$SAF_TARGET" in live|draft) ;; *) saf_die "SAF_TARGET must be live or draft" ;; esac
    # Core's release: Azure DevOps' repository resource core, or on GitHub the tag the job core fetched (the app's commit
    # and ref are the runner's own there, which the CLI reads).
    if [ "$SAF_CI_PROVIDER" = github ]; then
      saf_require_env SAF_CORE_REF
      core_ref="$SAF_CORE_REF"
    else
      saf_require_env RESOURCES_REPOSITORIES_APP_REF RESOURCES_REPOSITORIES_APP_VERSION RESOURCES_REPOSITORIES_CORE_REF
      core_ref="$RESOURCES_REPOSITORIES_CORE_REF"
    fi
    [[ "$core_ref" == refs/tags/* ]] || saf_die "the core repository must be pinned to a release tag"
    saf_cli pipeline website-release-manifest \
      --site-files "$manifest_dir/site-files.json" \
      --inputs "$work/website-inputs.json" \
      --secrets "$manifest_dir/scan/secrets.json" \
      --target "$SAF_TARGET" \
      --core-version "${core_ref#refs/tags/}" \
      --output "$manifest_dir/release-manifest.json"
    jq -r '"Release manifest: website \(.slug) \(.target) \(.contentHash) (\(.files) files, run \(.runId))"' "$manifest_dir/release-manifest.json"
    ;;
  stage)
    [ "$SAF_CI_PROVIDER" = github ] || saf_die "stage is the publish job's of GitHub's website workflow"
    saf_require_env SAF_TARGET SAF_ACTION SAF_GITHUB_ENVIRONMENT
    saf_cli pipeline website-run --config-dir "$SAF_CONFIG" --output "$work/run.json"
    for key in target action githubEnvironment; do
      case "$key" in
        target) given="$SAF_TARGET" ;;
        action) given="$SAF_ACTION" ;;
        *) given="$SAF_GITHUB_ENVIRONMENT" ;;
      esac
      [ "$(jq -er ".$key" "$work/run.json")" = "$given" ] || saf_die "the job check gave this job another $key than this run's: nothing is published"
    done
    [ "$(jq -r '.sourceRunId' "$work/run.json")" = "${SAF_SOURCE_RUN_ID:-}" ] || saf_die "the job check gave this job another source run than this run's: nothing is published"
    in_site="$SAF_WS/in/site/site.tar"
    in_manifest="$SAF_WS/in/release-manifest"
    if [ "$SAF_ACTION" = redeploy ]; then
      # Going back publishes run N's record, which website-record.sh reads after the sign-in: nothing of check here.
      if [ -n "${SAF_SITE_SHA256:-}" ] || [ -n "${SAF_MANIFEST_SHA256:-}" ] || [ -e "$SAF_WS/in/site" ] || [ -e "$in_manifest" ]; then
        saf_die "going back publishes only the earlier run's release record, never content of this run"
      fi
      saf_info "Going back to run $SAF_SOURCE_RUN_ID: its release record is read after the sign-in."
      exit 0
    fi
    [[ "${SAF_SITE_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || saf_die "the job check gave no SHA-256 of the site.tar it kept"
    [[ "${SAF_MANIFEST_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || saf_die "the job check gave no SHA-256 of the release manifest it kept"
    for f in "$in_site" "$in_manifest/release-manifest.json" "$in_manifest/site-files.json"; do
      if [ ! -f "$f" ] || [ -L "$f" ]; then saf_die "the content the job check kept is incomplete (site.tar, release-manifest.json, site-files.json)"; fi
    done
    [ "$(sha256sum "$in_site" | cut -d' ' -f1)" = "$SAF_SITE_SHA256" ] \
      || saf_die "site.tar is not the content the job check checked (its SHA-256 differs): nothing is published"
    [ "$(sha256sum "$in_manifest/release-manifest.json" | cut -d' ' -f1)" = "$SAF_MANIFEST_SHA256" ] \
      || saf_die "release-manifest.json is not the one the job check wrote (its SHA-256 differs): nothing is published"
    rm -rf "$SAF_OUT/site" "$manifest_dir"
    mkdir -p "$SAF_OUT/site" "$manifest_dir"
    cp "$in_site" "$SAF_OUT/site/site.tar"
    cp "$in_manifest/release-manifest.json" "$in_manifest/site-files.json" "$manifest_dir/"
    saf_info "The content the job check kept, as it checked it: $(jq -r '.contentHash' "$manifest_dir/release-manifest.json")"
    ;;
  *)
    echo "usage: website-publish.sh validate|content|scan|release|stage" >&2
    exit 2
    ;;
esac
