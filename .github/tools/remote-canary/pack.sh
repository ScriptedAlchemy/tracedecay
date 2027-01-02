#!/usr/bin/env bash
# Run at the TraceDecay root with a built native remote and a fresh output path.
set -euo pipefail
: "${T3_ROOT:?Set T3_ROOT to the pinned host checkout}"
: "${GITHUB_SHA:?Set GITHUB_SHA to the TraceDecay build revision}"
: "${T3_PIN_SHA:?Set T3_PIN_SHA to the T3 build revision}"
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $T3_PIN_SHA =~ ^[0-9a-f]{40}$ ]]
# The canary upgrades from an earlier release and rolls back. package-lifecycle.mjs leaves one in RUNNER_TEMP.
TD_PREVIOUS_DISTRIBUTION=${TD_PREVIOUS_DISTRIBUTION:-${RUNNER_TEMP:+$RUNNER_TEMP/previous-companion}}
: "${TD_PREVIOUS_DISTRIBUTION:?Run package-lifecycle.mjs first, or set TD_PREVIOUS_DISTRIBUTION to an earlier companion}"
previous_pin=$(shasum -a 256 "$TD_PREVIOUS_DISTRIBUTION/federation-artifacts.json" | cut -d' ' -f1)
mkdir "$1"
out=$(cd "$1" && pwd)
stage=$(mktemp -d "${TMPDIR:-/tmp}/td-pack.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/package"
seed="$stage/seed"
node plugin/t3/package.ts "$T3_ROOT" "$seed" --target darwin-arm64
pin=$(shasum -a 256 "$seed/federation-artifacts.json" | cut -d' ' -f1)
bash .github/tools/remote-canary/qualify.sh "$seed" "$pin" "$out"
cat > "$stage/package/package.json" <<JSON
{
  "name": "@tracedecay/t3-darwin-arm64",
  "version": "0.0.0-pr.$GITHUB_SHA",
  "os": ["darwin"],
  "cpu": ["arm64"],
  "license": "MIT",
  "repository": "https://github.com/ScriptedAlchemy/tracedecay",
  "gitHead": "$GITHUB_SHA",
  "t3Host": "$T3_PIN_SHA"
}
JSON
# The installer recreates the selected web tree and lock from the verified inventory.
mkdir "$stage/package/store"
mv "$seed/federation-artifacts.json" "$seed/plugin-artifacts" "$stage/package/store/"
name="tracedecay-t3-darwin-arm64-$GITHUB_SHA.tgz"
COPYFILE_DISABLE=1 tar -czf "$out/$name" -C "$stage" package
npm install --prefix "$stage/consumer" --offline --ignore-scripts --no-audit --no-fund "$out/$name"
TD_CANARY_ARCHIVE="$out/$name" TD_CANDIDATE_SHA256="$pin" T3_ROOT="$T3_ROOT" \
  TD_PREVIOUS_DISTRIBUTION="$TD_PREVIOUS_DISTRIBUTION" TD_PREVIOUS_SHA256="$previous_pin" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/canary.test.ts
installed="$stage/consumer/node_modules/@tracedecay/t3-darwin-arm64/store"
node plugin/t3/distribution.ts install "$T3_ROOT" "$stage/verified" "$pin" "$installed"
cmp "$stage/verified/plugin-artifacts/lock.json" "$installed/plugin-artifacts/lock.json"
cmp "$stage/verified/federation-artifacts.json" "$installed/federation-artifacts.json"
export TD_QUALIFY_SHA256="$pin"
store="$stage/verified/plugin-artifacts"
# Mount the installed web tree, not dist/web, so a missing manifest or chunk fails here.
web=$(node -e 'const s = require(process.argv[1]); const [{ release }] = JSON.parse(s.environment.T3CODE_FEATURE_PLUGINS).plugins
  console.log(require("node:path").dirname(release.artifacts.web.entry))' "$stage/verified/plugin-artifacts/selection.json")
test -s "$stage/verified/public$web/mf-manifest.json"
# Every group below runs even if an earlier one fails, so one build reports all failures.
# Only this job has a GPU, so only it draws the world. The walks take longest and fail most often: they come first.
failed=0
(
  export T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$store" TRACEDECAY_INSTALLED_SELECTION="$store/selection.json"
  export TRACEDECAY_WEB_DIST="$stage/verified/public$web"
  failed=0
  # Its cases run side by side, so nothing else runs beside them.
  TD_TRAVEL_CASES="${TEST_JOBS:-1}" bash .github/tools/remote-canary/node-test.sh plugin/t3/test/journeys/installedProjectTravel.test.ts || failed=1
  xargs bash .github/tools/remote-canary/node-test.sh < .github/tools/remote-canary/tests/graphics.txt || failed=1
  # Each panel width needs its own T3 host process. Keep the screenshots out of the companion archive.
  export TRACEDECAY_TOUR_EVIDENCE="${RUNNER_TEMP:-$stage}/workshop"
  bash .github/tools/remote-canary/node-test.sh \
    TOUCH=@plugin/t3/test/journeys/installedWork.test.ts TOUCH=1@plugin/t3/test/journeys/installedWork.test.ts || failed=1
  for width in 1280 460; do
    test -s "$TRACEDECAY_TOUR_EVIDENCE/$width-bench-two.png" || failed=1
  done
  exit $failed
) || failed=1
# linux-suite.sh runs every other test of an installed companion. These prove this platform's own files.
TD_INSTALLED_TEST_STATE="$stage/state" T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$store" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/installedHost.test.ts \
    plugin/t3/test/host/installedCheckouts.test.ts plugin/t3/test/host/installedWorkerRecovery.test.ts || failed=1
# The bash of macOS does not stop at a failing (( )).
[ "$failed" = 0 ] || exit 1
(cd "$out" && shasum -a 256 "$name" > SHA256SUMS)
printf '%s\n' "$pin" > "$out/manifest.sha256"
if [[ $# == 2 ]]; then
  qualified=$2
  mkdir -p "$qualified"
  mv "$installed" "$qualified/companion"
  cp "$out/"{manifest.sha256,node-receipt.json,electron-receipt.json} "$qualified/"
  sdk_pin=$(cut -d' ' -f1 "$RUNNER_TEMP/feature-sdk-archive/SHA256SUMS")
  node plugin/t3/release-candidate.ts record "$qualified" darwin-arm64 "$sdk_pin"
fi
printf 'TraceDecay %s\nT3 %s\nManifest SHA-256 %s\n' "$GITHUB_SHA" "$T3_PIN_SHA" "$pin"
