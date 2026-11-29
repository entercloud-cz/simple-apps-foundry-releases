#!/usr/bin/env bash
# website-scan.sh manifest|scan|release — website verify stage, job `scan` (trusted; never runs
# website code: the checkout and the content are data). ADR-0080 sections 8 and 10.
#
#   manifest  `platform pipeline website-inputs` (authoritative: platform.yaml + app.yaml), extracts
#             the build job's site.tar with saf_extract_site (plain files and folders, plain URL
#             paths only) and `platform pipeline website-manifest`: the content rules, the index and
#             404 documents, the limits, and site-files.json (every file's SHA-256, size,
#             Content-Type and Cache-Control) with the content hash -> artifact release-manifest.
#   scan      The pinned Trivy, once per scanner, from a clean working directory with a scrubbed
#             environment, the platform-owned --config and --ignorefile and every update and lookup
#             off (as scan.sh for images):
#               - `--scanners vuln` over a copy of the repository's lockfiles (package-lock.json,
#                 npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml, each with its package.json):
#                 trivy.json, trivy.sarif, sbom.cdx.json, and the instance's scan gate
#                 (`platform pipeline scan-gate`, verdict.json), enforced for production by gate.sh;
#               - `--scanners secret` over the content: trivy-secrets.json, and
#                 `platform pipeline website-secrets` fails on any finding (the content is public).
#             The repository itself is secret-scanned by `platform check --strict` in the build job,
#             with the platform's allowlist. A library copied into the content by hand has no lockfile
#             and isn't found (TODO(verify) WEB-7).
#   release   `platform pipeline website-release-manifest` -> release-manifest.json (kind website,
#             contentHash, also as digest; run, commit, app ref, verdict, DB age, core/CLI versions).
#
# Env: SAF_SLUG (manifest, release); RESOURCES_REPOSITORIES_APP_REF, RESOURCES_REPOSITORIES_APP_VERSION,
# RESOURCES_REPOSITORIES_CORE_REF, BUILD_BUILDID (release). The template maps them with `env:`.

set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

work="$SAF_WORK/website"
mkdir -p "$work"
[ -f "$SAF_CONFIG/instance.yaml" ] || saf_die "platform-config has no instance.yaml at its root"

case "${1:-}" in
  manifest)
    saf_require_env SAF_SLUG
    saf_check_names
    [ -f "$SAF_APP/platform.yaml" ] || saf_die "the website repo has no platform.yaml at its root"
    saf_cli pipeline website-inputs \
      --manifest "$SAF_APP/platform.yaml" \
      --app-dir "$SAF_APP" \
      --app-yaml "$SAF_CONFIG/apps/$SAF_SLUG/app.yaml" \
      --slug "$SAF_SLUG" \
      --output "$work/website-inputs.json"
    rm -rf "$work/content"
    saf_extract_site "$SAF_WS/site/site.tar" "$work/content"
    out="$SAF_OUT/release-manifest"
    mkdir -p "$out"
    saf_cli pipeline website-manifest --content "$work/content" --inputs "$work/website-inputs.json" --output "$out/site-files.json"
    ;;
  scan)
    [ -d "$work/content" ] || saf_die "run 'website-scan.sh manifest' first"
    trivy_bin="$(command -v trivy)" || saf_die "trivy is not installed (install-tool.sh trivy)"
    trivy_cache="$SAF_WORK/trivy-cache"
    [ -f "$trivy_cache/db/trivy.db" ] || saf_die "the Trivy DB is not prepared (trivy-db.sh install)"
    config="$SAF_DELIVERY/tools/trivy.yaml"
    ignorefile="$SAF_DELIVERY/tools/trivyignore.yaml"
    out="$SAF_OUT/scan"
    mkdir -p "$out"

    # The lockfiles alone (never node_modules or .git, never a link): Trivy reads the libraries from
    # them, and nothing else of the repository reaches the vulnerability scan.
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
    trivy_fs vuln "$locks" "$out/trivy.json"
    trivy_fs secret "$work/content" "$out/trivy-secrets.json"
    run_trivy convert --format sarif --output "$out/trivy.sarif" "$out/trivy.json" > "$log" 2>&1 \
      || { saf_neutralise < "$log" | tail -n 20; saf_die "trivy convert to SARIF failed"; }
    run_trivy convert --format cyclonedx --output "$out/sbom.cdx.json" "$out/trivy.json" > "$log" 2>&1 \
      || { saf_neutralise < "$log" | tail -n 20; saf_die "trivy convert to CycloneDX failed"; }
    cd "$SAF_WS"
    rm -rf "$clean"

    saf_cli pipeline scan-gate --trivy "$out/trivy.json" --instance "$SAF_CONFIG/instance.yaml" --output "$out/verdict.json"
    saf_cli pipeline website-secrets --trivy "$out/trivy-secrets.json" --output "$out/secrets.json"
    ;;
  release)
    saf_require_env SAF_SLUG RESOURCES_REPOSITORIES_APP_REF RESOURCES_REPOSITORIES_APP_VERSION RESOURCES_REPOSITORIES_CORE_REF BUILD_BUILDID
    saf_check_names
    [[ "$RESOURCES_REPOSITORIES_CORE_REF" == refs/tags/* ]] || saf_die "the core repository must be pinned to a release tag"
    out="$SAF_OUT/release-manifest"
    saf_cli pipeline website-release-manifest \
      --site-files "$out/site-files.json" \
      --inputs "$work/website-inputs.json" \
      --verdict "$SAF_OUT/scan/verdict.json" \
      --trivy-db-metadata "$SAF_WORK/trivy-db/metadata.json" \
      --core-version "${RESOURCES_REPOSITORIES_CORE_REF#refs/tags/}" \
      --output "$out/release-manifest.json"
    jq -r '"Release manifest: website \(.slug) \(.contentHash) (\(.files) files, run \(.runId))"' "$out/release-manifest.json"
    ;;
  *)
    echo "usage: website-scan.sh manifest|scan|release" >&2
    exit 2
    ;;
esac
