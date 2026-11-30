#!/usr/bin/env bash
# website-publish.sh validate|content|scan|release|gate — the trusted publish job `release` of a public
# website (templates/stages/website-stage.yml; ADR-0080, amended 2026-11-29). Nothing of the website runs
# here: its checkout (build none) and the build job's site.tar (build npm) are data.
#
#   validate  `platform pipeline validate-run` (SAF_PARAMS_JSON: the five parameters against instance.yaml,
#             app.yaml's kind and build, the core release tag), then the branch: the target (SAF_TARGET
#             live or draft, which the template chose at compile time from Build.SourceBranch) must be
#             the branch that triggered the run (BUILD_SOURCEBRANCH) AND the app ref this job checked out
#             (RESOURCES_REPOSITORIES_APP_REF): the default branch for live, refs/heads/draft for draft.
#             Anything else fails before any Azure call.
#   content   `platform pipeline website-inputs` (authoritative: platform.yaml + app.yaml; platform.yaml's
#             website.build must be the run's, SAF_BUILD). build none: the output folder of the checkout,
#             packed as saf-out/site/site.tar (saf_pack_site, artifact `site`); build npm: the build job's
#             site.tar (downloaded to $(Pipeline.Workspace)/site). Then extracted with saf_extract_site and
#             `platform pipeline website-manifest`: site-files.json (every file's SHA-256, size,
#             Content-Type and Cache-Control) with the content hash, in saf-out/release-manifest.
#   scan      The pinned Trivy, offline, from a clean working directory with a scrubbed environment, the
#             platform-owned --config and --ignorefile and every update and lookup off (as scan.sh for
#             images):
#               - `--scanners secret` over the content: any finding stops the publish (the content is
#                 public; `platform pipeline website-secrets`). The secret scanner needs no database;
#               - build npm only: `--scanners vuln` over a copy of the repository's lockfiles with their
#                 package.json (the DB fetched by digest: trivy-db.sh fetch), and the instance's scan gate
#                 (`platform pipeline scan-gate`), enforced for an environment of kind prod. A plain folder
#                 (build none) publishes no library from a lockfile, so there is nothing to look up.
#             Results in saf-out/release-manifest/scan/ (the artifact release-manifest).
#   release   `platform pipeline website-release-manifest` -> release-manifest.json (kind website, target
#             live or draft, contentHash also as digest; run, commit, app ref, build, verdict, core/CLI
#             versions).
#   gate      (redeploy) the scan gate of the earlier run's results against TODAY's instance.yaml, for an
#             environment of kind prod: exit 1 when a blocking finding remains. A website built without npm
#             has no library scan, so nothing to gate.
#
# Env: SAF_PARAMS_JSON, SAF_SLUG, SAF_DEFAULT_BRANCH, SAF_TARGET, BUILD_SOURCEBRANCH,
# RESOURCES_REPOSITORIES_APP_REF, RESOURCES_REPOSITORIES_CORE_REF (validate); SAF_SLUG, SAF_BUILD (content);
# SAF_BUILD, SAF_ENV_KIND (scan); SAF_SLUG, SAF_TARGET, RESOURCES_REPOSITORIES_APP_REF,
# RESOURCES_REPOSITORIES_APP_VERSION, RESOURCES_REPOSITORIES_CORE_REF, BUILD_BUILDID (release); SAF_ENV_KIND
# (gate). The template maps them with `env:`; none is a macro in script text. Steps run with
# `target.commands: restricted`; untrusted text is printed only neutralised.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

work="$SAF_WORK/website"
manifest_dir="$SAF_OUT/release-manifest"
mkdir -p "$work" "$manifest_dir"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

# The run's build: none (the default) or npm.
run_build() {
  case "${SAF_BUILD:-none}" in
    ""|none) echo none ;;
    npm) echo npm ;;
    *) saf_die "SAF_BUILD must be none or npm" ;;
  esac
}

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
    build="$(run_build)"
    [ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"
    saf_cli pipeline website-inputs \
      --manifest "$SAF_APP/platform.yaml" \
      --app-dir "$SAF_APP" \
      --app-yaml "$SAF_CONFIG/apps/$SAF_SLUG/app.yaml" \
      --slug "$SAF_SLUG" \
      --build "$build" \
      --output "$work/website-inputs.json"
    if [ "$build" = none ]; then
      saf_pack_site "$(jq -er '.output' "$work/website-inputs.json")" "$work/website-inputs.json" "$work/site-files-checkout.json"
    else
      [ -f "$SAF_WS/site/site.tar" ] || saf_die "artifact site of the build job is missing"
      mkdir -p "$SAF_OUT/site"
      cp "$SAF_WS/site/site.tar" "$SAF_OUT/site/site.tar"
    fi
    rm -rf "$work/content"
    saf_extract_site "$SAF_OUT/site/site.tar" "$work/content"
    saf_cli pipeline website-manifest --content "$work/content" --inputs "$work/website-inputs.json" --output "$manifest_dir/site-files.json"
    ;;
  scan)
    [ -d "$work/content" ] || saf_die "run 'website-publish.sh content' first"
    build="$(run_build)"
    case "${SAF_ENV_KIND:-}" in prod|nonprod) ;; *) saf_die "SAF_ENV_KIND must be prod or nonprod" ;; esac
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
    trivy_fs() { # trivy_fs <scanner> <target dir> <output>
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
          --scanners "$1" \
          --exit-code 0 \
          --timeout 10m \
          --format json \
          --output "$3" "$2" > "$log" 2>&1; then
        saf_neutralise < "$log" | tail -n 40
        saf_die "Trivy could not scan the website"
      fi
      saf_neutralise < "$log" | tail -n 20
    }
    saf_info "Scanning the website with $(run_trivy --version | head -n 1)"
    # TODO(verify) WEB-12: Trivy's secret scanner runs offline without a vulnerability DB in the cache.
    trivy_fs secret "$work/content" "$out/trivy-secrets.json"
    if [ "$build" = npm ]; then
      [ -f "$trivy_cache/db/trivy.db" ] || saf_die "the Trivy DB is not prepared (trivy-db.sh fetch)"
      # The lockfiles alone (never node_modules or .git, never a link): Trivy reads the libraries from them,
      # and nothing else of the repository reaches the vulnerability scan.
      locks="$work/lockfiles"
      rm -rf "$locks"
      mkdir -p "$locks"
      found=0
      while IFS= read -r -d '' file; do
        rel="${file#"$SAF_APP"/}"
        mkdir -p "$locks/$(dirname "$rel")"
        cp "$file" "$locks/$rel"
        sibling="$(dirname "$file")/package.json"
        if [ -f "$sibling" ] && [ ! -L "$sibling" ]; then cp "$sibling" "$locks/$(dirname "$rel")/package.json"; fi
        found=$((found + 1))
      done < <(find "$SAF_APP" \( -name node_modules -o -name .git \) -prune -o -type f \
        \( -name package-lock.json -o -name npm-shrinkwrap.json -o -name yarn.lock -o -name pnpm-lock.yaml \) -print0)
      saf_info "Lockfiles for the library scan: $found"
      trivy_fs vuln "$locks" "$out/trivy.json"
      run_trivy convert --format sarif --output "$out/trivy.sarif" "$out/trivy.json" > "$log" 2>&1 \
        || { saf_neutralise < "$log" | tail -n 20; saf_die "trivy convert to SARIF failed"; }
      run_trivy convert --format cyclonedx --output "$out/sbom.cdx.json" "$out/trivy.json" > "$log" 2>&1 \
        || { saf_neutralise < "$log" | tail -n 20; saf_die "trivy convert to CycloneDX failed"; }
    fi
    cd "$SAF_WS"
    rm -rf "$clean"

    saf_cli pipeline website-secrets --trivy "$out/trivy-secrets.json" --output "$out/secrets.json"
    if [ "$build" = npm ]; then
      if [ "$SAF_ENV_KIND" = prod ]; then
        saf_cli pipeline scan-gate --trivy "$out/trivy.json" --instance "$SAF_CONFIG/instance.yaml" --output "$out/verdict.json" --enforce
      else
        saf_cli pipeline scan-gate --trivy "$out/trivy.json" --instance "$SAF_CONFIG/instance.yaml" --output "$out/verdict.json"
      fi
    fi
    ;;
  release)
    saf_require_env SAF_SLUG SAF_TARGET RESOURCES_REPOSITORIES_APP_REF RESOURCES_REPOSITORIES_APP_VERSION RESOURCES_REPOSITORIES_CORE_REF BUILD_BUILDID
    saf_check_names
    case "$SAF_TARGET" in live|draft) ;; *) saf_die "SAF_TARGET must be live or draft" ;; esac
    [[ "$RESOURCES_REPOSITORIES_CORE_REF" == refs/tags/* ]] || saf_die "the core repository must be pinned to a release tag"
    verdict=()
    if [ -f "$manifest_dir/scan/verdict.json" ]; then verdict=(--verdict "$manifest_dir/scan/verdict.json" --trivy-db-metadata "$SAF_WORK/trivy-db/metadata.json"); fi
    saf_cli pipeline website-release-manifest \
      --site-files "$manifest_dir/site-files.json" \
      --inputs "$work/website-inputs.json" \
      --secrets "$manifest_dir/scan/secrets.json" \
      "${verdict[@]}" \
      --target "$SAF_TARGET" \
      --core-version "${RESOURCES_REPOSITORIES_CORE_REF#refs/tags/}" \
      --output "$manifest_dir/release-manifest.json"
    jq -r '"Release manifest: website \(.slug) \(.target) \(.contentHash) (\(.files) files, run \(.runId))"' "$manifest_dir/release-manifest.json"
    ;;
  gate)
    case "${SAF_ENV_KIND:-}" in prod|nonprod) ;; *) saf_die "SAF_ENV_KIND must be prod or nonprod" ;; esac
    trivy_json="$manifest_dir/scan/trivy.json"
    if [ "$SAF_ENV_KIND" != prod ] || [ ! -f "$trivy_json" ]; then
      saf_info "No scan gate to apply (an environment of kind $SAF_ENV_KIND, or a website without a library scan)."
      exit 0
    fi
    mkdir -p "$SAF_OUT/release-result"
    saf_cli pipeline scan-gate --trivy "$trivy_json" --instance "$SAF_CONFIG/instance.yaml" \
      --output "$SAF_OUT/release-result/gate-verdict.json" --enforce
    ;;
  *)
    echo "usage: website-publish.sh validate|content|scan|release|gate" >&2
    exit 2
    ;;
esac
