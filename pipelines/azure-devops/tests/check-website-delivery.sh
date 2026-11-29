#!/usr/bin/env bash
# check-website-delivery.sh — offline tests of a public website's delivery scripts (ADR-0080 section 8):
# scripts/website-build.sh, website-scan.sh (manifest, release) and website-deploy.sh with the built
# platform CLI, a fake az (a folder per storage account and container, the calls logged) and a fake
# bicep (names.bicep's outputs for the website). No Azure, no Trivy (the scan's verdict and the DB
# metadata are written by hand):
#
#   1. build none: website-build.sh packs public/ as site.tar; website-scan.sh manifest extracts it and
#      writes site-files.json; release writes release-manifest.json (kind website, digest = content hash);
#   2. deliver to nonprod: every file uploaded to $web with its Content-Type and Cache-Control, HTML
#      last, the release marker written, release-result.json with the content hash as digest;
#   3. a new version: the file it no longer has is deleted from $web, a file with an odd name that the
#      delivery never wrote is left alone;
#   4. the newer-run guard: an older run changes nothing (skipped-newer-deployed);
#   5. tampered content (a file changed after the manifest): the deploy fails before any az call;
#   6. promotion to prod: skipped when nonprod didn't release this run, else the same content by hash;
#   7. redeploy of an earlier run: no newer-run guard, the marker names that run;
#   8. static website off ($web missing): the deploy fails with the fixed message;
#   9. an archive with a link or a path that isn't a plain URL path is refused (saf_extract_site).
#
# Needs: bash, jq, tar, node and the built CLI (tools/platform-cli: npm ci && npm run build).

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
scripts="$repo/pipelines/azure-devops/scripts"
[ -f "$repo/tools/platform-cli/dist/src/cli.js" ] || { echo "build the platform CLI first (tools/platform-cli: npm ci && npm run build)" >&2; exit 2; }

root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
fails=0
pass() { printf 'ok    %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; fails=$((fails + 1)); }
expect() { # expect <label> <command...>: the command must succeed
  local label="$1"; shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

pin="$(jq -r '.tools.bicep.version' "$repo/pipelines/azure-devops/tools/tools.json")"

# ---------------------------------------------------------------------------------------------
# A workspace: core (scripts and CLI of this checkout, names.bicepparam in a folder of its own),
# platform-config (the example instance and the hotel-news website), the website repo, fake tools.
# ---------------------------------------------------------------------------------------------
new_ws() { # new_ws <name>: sets ws, store and the environment of one simulated job
  ws="$root/$1"
  mkdir -p "$ws/s/core/infra/app/delivery" "$ws/s/config/apps/hotel-news" "$ws/s/app" "$ws/tools/saf/bin" "$ws/fake"
  ln -s "$repo/pipelines" "$ws/s/core/pipelines"
  ln -s "$repo/tools" "$ws/s/core/tools"
  cp "$repo/infra/app/delivery/names.bicepparam" "$ws/s/core/infra/app/delivery/"
  cp "$repo/config/examples/instance.example.yaml" "$ws/s/config/instance.yaml"
  cp "$repo/config/examples/apps/hotel-news/app.yaml" "$ws/s/config/apps/hotel-news/app.yaml"
  store="$root/store"
  mkdir -p "$store"
  write_fakes
  export PIPELINE_WORKSPACE="$ws" AGENT_TOOLSDIRECTORY="$ws/tools" FAKE_STORE="$store" FAKE_LOG="$ws/fake/az.log" FAKE_PIN="$pin"
  export PATH="$ws/tools/saf/bin:$PATH"
  : > "$ws/fake/az.log"
}

write_fakes() {
  # bicep: --version, and `snapshot` of names.bicepparam: the website's names from SAF_NAMES_JSON.
  cat > "$ws/tools/saf/bin/bicep" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = --version ]; then echo "Bicep CLI version $FAKE_PIN (fake)"; exit 0; fi
[ "${1:-}" = snapshot ] || { echo "fake bicep: $*" >&2; exit 2; }
param="$2"
slug="$(jq -r '.slug' <<<"$SAF_NAMES_JSON")"; env="$(jq -r '.environmentName' <<<"$SAF_NAMES_JSON")"
gen="$(jq -r '.generation' <<<"$SAF_NAMES_JSON")"
jq -n --arg s "$slug" --arg e "$env" --arg g "$gen" \
  '{outputs: {websiteStorageAccount: ("web" + ($s | gsub("-"; "")) + $e + $g), websiteReleaseContainer: "saf-release",
    adoServiceConnection: ("sc-" + $s + "-" + $e), adoEnvironment: ($s + "-" + $e), appResourceGroup: ("rg-contoso-app-" + $s + "-" + $e)}}' \
  > "${param%.bicepparam}.snapshot.json"
EOF
  # az: account show, config set, bicep version, and the storage data plane on folders of FAKE_STORE.
  cat > "$ws/tools/saf/bin/az" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_LOG"
arg() { # arg <option>: the value after it
  local want="$1"; shift; local prev=""
  for a in "${ARGS[@]}"; do if [ "$prev" = "$want" ]; then printf '%s' "$a"; return 0; fi; prev="$a"; done
  return 1
}
ARGS=("$@")
case "$1 $2" in
  "account show") echo "${FAKE_SUBSCRIPTION:?}"; exit 0 ;;
  "config set") exit 0 ;;
  "bicep version") echo "Bicep CLI version $FAKE_PIN (fake)"; exit 0 ;;
esac
[ "$1" = storage ] || { echo "fake az: unexpected $*" >&2; exit 2; }
case " $* " in *" --auth-mode login "*) ;; *) echo "fake az: storage call without --auth-mode login" >&2; exit 2 ;; esac
account="$(arg --account-name)"
case "$2 $3" in
  "container exists")
    if [ -d "$FAKE_STORE/$account/$(arg --name)" ]; then echo true; else echo false; fi ;;
  "blob list")
    dir="$FAKE_STORE/$account/$(arg --container-name)"
    (cd "$dir" && find . -type f ! -name '*.meta' | sed 's|^\./||' | sort) | jq -R . | jq -s . ;;
  "blob download")
    src="$FAKE_STORE/$account/$(arg --container-name)/$(arg --name)"
    [ -f "$src" ] || { echo "ErrorCode:BlobNotFound The specified blob does not exist." >&2; exit 3; }
    cp "$src" "$(arg --file)" ;;
  "blob upload")
    dir="$FAKE_STORE/$account/$(arg --container-name)"; mkdir -p "$dir"
    cp "$(arg --file)" "$dir/$(arg --name)"
    jq -n --arg t "$(arg --content-type)" '{type: $t, cache: null}' > "$dir/$(arg --name).meta" ;;
  "blob upload-batch")
    dir="$FAKE_STORE/$account/$(arg --destination)"; src="$(arg --source)"
    type="$(arg --content-type)"; cache="$(arg --content-cache-control)"
    printf 'batch %s\n' "$type" >> "$FAKE_STORE/batches.log"
    (cd "$src" && find . -type f | sed 's|^\./||') | while IFS= read -r f; do
      mkdir -p "$(dirname "$dir/$f")"; cp "$src/$f" "$dir/$f"
      jq -n --arg t "$type" --arg c "$cache" '{type: $t, cache: $c}' > "$dir/$f.meta"
    done ;;
  "blob delete")
    f="$FAKE_STORE/$account/$(arg --container-name)/$(arg --name)"
    [ -f "$f" ] || { echo "ErrorCode:BlobNotFound" >&2; exit 3; }
    rm -f "$f" "$f.meta" ;;
  "blob show")
    cat "$FAKE_STORE/$account/$(arg --container-name)/$(arg --name).meta" ;;
  *) echo "fake az: unexpected $*" >&2; exit 2 ;;
esac
EOF
  chmod +x "$ws/tools/saf/bin/bicep" "$ws/tools/saf/bin/az"
}

cli() { node "$repo/tools/platform-cli/dist/src/cli.js" "$@"; }

# The website repo (build none) and its first version.
website_v1() {
  cat > "$ws/s/app/platform.yaml" <<'EOF'
schemaVersion: "1.0-draft"
app: hotel-news
kind: website
EOF
  mkdir -p "$ws/s/app/public/css" "$ws/s/app/public/img" "$ws/s/app/public/.well-known"
  printf '<!doctype html><h1>Hotel News</h1>\n' > "$ws/s/app/public/index.html"
  printf '<!doctype html><h1>Not found</h1>\n' > "$ws/s/app/public/404.html"
  printf 'h1{color:teal}\n' > "$ws/s/app/public/css/site.css"
  printf 'PNG' > "$ws/s/app/public/img/logo.png"
  printf 'Contact: mailto:security@contoso.com\n' > "$ws/s/app/public/.well-known/security.txt"
}

# build + scan (manifest, release) of the website in ws as run <id>; leaves the artifacts where the
# deploy job downloads them ($ws/release-manifest, $ws/site).
build_and_scan() { # build_and_scan <run id>
  export SAF_SLUG=hotel-news BUILD_BUILDID="$1"
  rm -rf "$ws/saf-out" "$ws/saf-work" "$ws/site" "$ws/release-manifest"
  bash "$scripts/website-build.sh" > "$ws/fake/build.log" 2>&1 || { cat "$ws/fake/build.log"; return 1; }
  mkdir -p "$ws/site"; cp "$ws/saf-out/site/site.tar" "$ws/site/site.tar"
  bash "$scripts/website-scan.sh" manifest > "$ws/fake/scan.log" 2>&1 || { cat "$ws/fake/scan.log"; return 1; }
  mkdir -p "$ws/saf-out/scan" "$ws/saf-work/trivy-db"
  printf '{"provider":"trivy","gate":{"blockOn":"critical","onlyWithAvailableFix":true},"counts":{},"blocking":[],"pass":true}\n' > "$ws/saf-out/scan/verdict.json"
  printf '{"UpdatedAt":"2026-11-28T06:00:00Z"}\n' > "$ws/saf-work/trivy-db/metadata.json"
  RESOURCES_REPOSITORIES_APP_REF=refs/heads/main RESOURCES_REPOSITORIES_APP_VERSION=0123456789abcdef0123456789abcdef0123456"$(( $1 % 10 ))" \
    RESOURCES_REPOSITORIES_CORE_REF=refs/tags/v0.1.0 bash "$scripts/website-scan.sh" release >> "$ws/fake/scan.log" 2>&1 \
    || { cat "$ws/fake/scan.log"; return 1; }
  cp -R "$ws/saf-out/release-manifest" "$ws/release-manifest"
}

deploy() { # deploy <env> <run id> [promote from]: website-deploy.sh as run <id>; output in $ws/fake/deploy.log
  rm -rf "$ws/saf-out/release-result" "$ws/saf-work/website-deploy"
  : > "$FAKE_LOG"
  SAF_ENV_NAME="$1" BUILD_BUILDID="$2" SAF_PROMOTE_FROM="${3:-}" SAF_SERVICE_CONNECTION="sc-hotel-news-$1" \
    SAF_ADO_ENVIRONMENT="hotel-news-$1" SAF_ACTION="${SAF_ACTION:-deliver}" \
    bash "$scripts/website-deploy.sh" > "$ws/fake/deploy.log" 2>&1
}

result() { jq -r "$1" "$ws/saf-out/release-result/release-result.json"; }

# ---------------------------------------------------------------------------------------------
new_ws job
FAKE_SUBSCRIPTION="$(cli pipeline instance-env --instance "$ws/s/config/instance.yaml" --env nonprod --output "$ws/fake/env.json" > /dev/null && jq -r '.subscriptionId' "$ws/fake/env.json")"
export FAKE_SUBSCRIPTION
website_v1

# 1. build and scan
expect "1 build none packs public/ and the scan job writes site-files.json and the release manifest" build_and_scan 100
hash1="$(jq -r '.contentHash' "$ws/release-manifest/site-files.json")"
expect "1 the release manifest is a website's, its digest the content hash" \
  test "$(jq -r '[.kind, .digest, .files] | join(" ")' "$ws/release-manifest/release-manifest.json")" = "website $hash1 5"

# 2. deliver to nonprod (static website on: $web exists)
account=webhotelnewsnonprod0
mkdir -p "$store/$account/\$web"
: > "$store/batches.log"
if deploy nonprod 100; then pass "2 deliver to nonprod succeeds"; else fail "2 deliver to nonprod succeeds"; cat "$ws/fake/deploy.log"; fi
expect "2 every file is in \$web" test "$(cd "$store/$account/\$web" && find . -type f ! -name '*.meta' | wc -l)" = 5
expect "2 HTML has its type and the short cache" \
  test "$(jq -r '"\(.type)|\(.cache)"' "$store/$account/\$web/index.html.meta")" = "text/html; charset=utf-8|public, max-age=300"
expect "2 a PNG keeps image/png" test "$(jq -r '.type' "$store/$account/\$web/img/logo.png.meta")" = image/png
expect "2 the HTML batch is the last upload" test "$(tail -n 1 "$store/batches.log")" = "batch text/html; charset=utf-8"
expect "2 the release marker names run 100" test "$(jq -r '.runId' "$store/$account/saf-release/release.json")" = 100
expect "2 release-result: succeeded, digest = content hash, the account" \
  test "$(result '[.result, .kind, .digest, .storageAccount, .imageRunId] | join(" ")')" = "succeeded website $hash1 $account 100"
expect "2 every storage call used Entra ID" bash -c "! grep '^storage' \"\$FAKE_LOG\" | grep -v -- '--auth-mode login'"

# 3. a new version: img/logo.png removed, the CSS changed; a stray blob with an odd name stays
rm "$ws/s/app/public/img/logo.png"
printf 'h1{color:navy}\n' > "$ws/s/app/public/css/site.css"
printf 'x' > "$store/$account/\$web/odd name.txt"
expect "3 build of run 101" build_and_scan 101
expect "3 deliver run 101" deploy nonprod 101
expect "3 the file the new version no longer has is gone" test ! -e "$store/$account/\$web/img/logo.png"
expect "3 the changed CSS is uploaded" grep -q navy "$store/$account/\$web/css/site.css"
expect "3 a blob the delivery never writes is left alone, with a warning" \
  bash -c "test -e \"$store/$account/\\\$web/odd name.txt\" && grep -q 'left alone' \"$ws/fake/deploy.log\""
hash2="$(jq -r '.contentHash' "$ws/release-manifest/site-files.json")"

# 4. the newer-run guard: run 99 after 101 changes nothing
cp "$store/$account/\$web/css/site.css" "$root/site-before.css"
if deploy nonprod 99; then pass "4 an older run exits 0"; else fail "4 an older run exits 0"; fi
expect "4 result skipped-newer-deployed" test "$(result '.result')" = skipped-newer-deployed
expect "4 nothing was uploaded" bash -c "! grep -q 'upload' \"\$FAKE_LOG\""
expect "4 the marker still names run 101" test "$(jq -r '.runId' "$store/$account/saf-release/release.json")" = 101

# 5. tampered content: a file changed after the manifest; no az call at all
tamper="$root/tamper"; rm -rf "$tamper"; mkdir -p "$tamper"
tar -xf "$ws/site/site.tar" -C "$tamper"
printf 'evil' > "$tamper/index.html"
cp "$ws/site/site.tar" "$root/site-ok.tar"
tar --create --file "$ws/site/site.tar" --directory "$tamper" .
if deploy nonprod 102; then fail "5 tampered content fails"; else pass "5 tampered content fails"; fi
expect "5 ...before any az call" test ! -s "$FAKE_LOG"
expect "5 ...naming the file" grep -q 'index.html differs from site-files.json' "$ws/fake/deploy.log"
cp "$root/site-ok.tar" "$ws/site/site.tar"

# 6. promotion to prod (the prod service connection is logged in to prod's subscription)
FAKE_SUBSCRIPTION="$(cli pipeline instance-env --instance "$ws/s/config/instance.yaml" --env prod --output "$ws/fake/env.json" > /dev/null && jq -r '.subscriptionId' "$ws/fake/env.json")"
prod=webhotelnewsprod0
mkdir -p "$store/$prod/\$web" "$ws/release-result-nonprod"
jq -n --arg d "$hash2" '{result: "skipped-newer-deployed", digest: $d}' > "$ws/release-result-nonprod/release-result.json"
if deploy prod 101 nonprod; then pass "6 promotion without nonprod's release exits 0"; else fail "6 promotion without nonprod's release exits 0"; cat "$ws/fake/deploy.log"; fi
expect "6 ...as skipped-source-not-deployed, nothing in prod" \
  bash -c "test \"\$(jq -r .result \"$ws/saf-out/release-result/release-result.json\")\" = skipped-source-not-deployed && test -z \"\$(ls -A \"$store/$prod/\\\$web\")\""
jq -n --arg d "sha256:$(printf '0%.0s' {1..64})" '{result: "succeeded", digest: $d}' > "$ws/release-result-nonprod/release-result.json"
if deploy prod 101 nonprod; then fail "6 another content hash than nonprod's fails"; else pass "6 another content hash than nonprod's fails"; fi
jq -n --arg d "$hash2" '{result: "succeeded", digest: $d}' > "$ws/release-result-nonprod/release-result.json"
if deploy prod 101 nonprod; then pass "6 promotion of nonprod's content"; else fail "6 promotion of nonprod's content"; cat "$ws/fake/deploy.log"; fi
expect "6 prod has the same files as nonprod" \
  test "$(cd "$store/$prod/\$web" && find . -type f ! -name '*.meta' | sort | xargs sha256sum)" = "$(cd "$store/$account/\$web" && find . -type f ! -name '*.meta' ! -name 'odd name.txt' | sort | xargs sha256sum)"
expect "6 release-result names the promotion" test "$(result '"\(.mode) \(.promotedFrom) \(.digest)"')" = "promote nonprod $hash2"

# 7. redeploy of run 100 (its artifacts as stage source republishes them): no guard, marker names 100
FAKE_SUBSCRIPTION="$(cli pipeline instance-env --instance "$ws/s/config/instance.yaml" --env nonprod --output "$ws/fake/env.json" > /dev/null && jq -r '.subscriptionId' "$ws/fake/env.json")"
new_ws redeploy
website_v1
expect "7 build of run 100 again" build_and_scan 100
jq -n --arg c "$(jq -r '.commit' "$ws/release-manifest/release-manifest.json")" '{runId: 100, commit: $c, appRef: "refs/heads/main", path: "rollback"}' \
  > "$ws/release-manifest/source.json"
if SAF_ACTION=redeploy deploy nonprod 205; then pass "7 redeploy of run 100 in run 205"; else fail "7 redeploy of run 100 in run 205"; cat "$ws/fake/deploy.log"; fi
expect "7 the marker names run 100, the result the redeploy" \
  test "$(jq -r '.runId' "$store/$account/saf-release/release.json") $(result '"\(.action) \(.imageRunId) \(.runId)"')" = "100 redeploy 100 205"

# 8. static website off
rm -rf "$store/$account/\$web"
if deploy nonprod 206; then fail "8 a missing \$web fails"; else pass "8 a missing \$web fails"; fi
expect "8 ...with the provisioning hint" grep -q 'static website is not on yet' "$ws/fake/deploy.log"

# 9. saf_extract_site refuses links and odd paths
odd="$root/odd"; mkdir -p "$odd/c"; printf 'x' > "$odd/c/index.html"; ln -s /etc/hostname "$odd/c/link.txt"
tar --create --file "$odd/link.tar" --directory "$odd/c" .
rm "$odd/c/link.txt"; printf 'x' > "$odd/c/my page.html"
tar --create --file "$odd/space.tar" --directory "$odd/c" .
for t in link space; do
  if (PIPELINE_WORKSPACE="$ws" bash -c "source \"$scripts/lib.sh\"; saf_extract_site \"$odd/$t.tar\" \"$odd/out-$t\"") > /dev/null 2>&1; then
    fail "9 saf_extract_site refuses the $t archive"
  else
    pass "9 saf_extract_site refuses the $t archive"
  fi
done

if [ "$fails" -gt 0 ]; then
  echo "check-website-delivery: $fails failure(s)"
  exit 1
fi
echo "check-website-delivery: all passed"
