#!/usr/bin/env bash
# Run at the TraceDecay root with a built native remote and a fresh output path.
set -euo pipefail
: "${T3_ROOT:?Set T3_ROOT to the pinned host checkout}"
: "${GITHUB_SHA:?Set GITHUB_SHA to the TraceDecay build revision}"
: "${T3_PIN_SHA:?Set T3_PIN_SHA to the T3 build revision}"
: "${T3_PR_LENS_DIST:?Set T3_PR_LENS_DIST to the PR Lens web remote built against that host}"
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $T3_PIN_SHA =~ ^[0-9a-f]{40}$ ]]
mkdir "$1"
out=$(cd "$1" && pwd)
stage=$(mktemp -d "${TMPDIR:-/tmp}/td-pack.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/package"
seed="$stage/seed"
node plugin/t3/package.mjs "$T3_ROOT" "$seed" --target darwin-arm64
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
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/canary.test.mjs
installed="$stage/consumer/node_modules/@tracedecay/t3-darwin-arm64/store"
node plugin/t3/distribution.mjs install "$T3_ROOT" "$stage/verified" "$pin" "$installed"
cmp "$stage/verified/plugin-artifacts/lock.json" "$installed/plugin-artifacts/lock.json"
cmp "$stage/verified/federation-artifacts.json" "$installed/federation-artifacts.json"
export TD_QUALIFY_SHA256="$pin"
store="$stage/verified/plugin-artifacts"
# Mount the installed web tree, not dist/web, so a missing manifest or chunk fails here.
web=$(node -e 'const s = require(process.argv[1]); const [{ release }] = JSON.parse(s.environment.T3CODE_FEATURE_PLUGINS).plugins
  console.log(require("node:path").dirname(release.artifacts.web.entry))' "$stage/verified/plugin-artifacts/selection.json")
test -s "$stage/verified/public$web/mf-manifest.json"
# Every group below runs even if an earlier one fails, so one build reports all failures.
# The walks through the map take longest and fail most often, so they come first.
failed=0
(
  export T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$store" TRACEDECAY_INSTALLED_SELECTION="$store/selection.json"
  export TRACEDECAY_WEB_DIST="$stage/verified/public$web"
  failed=0
  # Its cases run side by side, so nothing else runs beside them.
  TD_TRAVEL_CASES="${TEST_JOBS:-1}" bash .github/tools/remote-canary/node-test.sh plugin/t3/test/installedProjectTravel.test.mjs || failed=1
  bash .github/tools/remote-canary/node-test.sh \
    plugin/t3/test/installedWorldWalk.test.mjs plugin/t3/test/installedInterior.test.mjs plugin/t3/test/installedTerrain.test.mjs \
    plugin/t3/test/installedJourney.test.mjs plugin/t3/test/installedWorld.test.mjs plugin/t3/test/installedChange.test.mjs \
    plugin/t3/test/panel.test.mjs plugin/t3/test/panelOperatorPresence.test.mjs plugin/t3/test/panelSelection.test.mjs \
    plugin/t3/test/panelDecisionResult.test.mjs plugin/t3/test/panelChecksProvenance.test.mjs plugin/t3/test/prLens.test.mjs \
    plugin/t3/test/runtimeImpact.test.mjs plugin/t3/test/linkedPullRequest.test.mjs || failed=1
  # Each panel width needs its own T3 host process. Keep the screenshots out of the companion archive.
  export TRACEDECAY_TOUR_EVIDENCE="${RUNNER_TEMP:-$stage}/workshop"
  bash .github/tools/remote-canary/node-test.sh \
    TOUCH=@plugin/t3/test/installedWork.test.mjs TOUCH=1@plugin/t3/test/installedWork.test.mjs || failed=1
  for width in 1280 460; do
    test -s "$TRACEDECAY_TOUR_EVIDENCE/$width-bench-two.png" || failed=1
  done
  exit $failed
) || failed=1
TD_INSTALLED_TEST_STATE="$stage/state" T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$store" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/installedHost.mjs \
    plugin/t3/test/installedCheckouts.test.mjs plugin/t3/test/installedLifecycle.test.mjs plugin/t3/test/providerCode.test.mjs \
    plugin/t3/test/durability.test.mjs plugin/t3/test/retraction.test.mjs \
    plugin/t3/test/readerIdentity.test.mjs plugin/t3/test/standalonePortable.test.mjs \
    plugin/t3/test/installedWorkerRecovery.test.mjs plugin/t3/test/hostedEvidenceReads.test.mjs plugin/t3/test/portableParity.test.mjs \
    plugin/t3/test/peerActivity.test.mjs \
    plugin/t3/test/modelReviewHost.test.mjs plugin/t3/test/finalization.test.mjs || failed=1
# One file per line, so concurrent PRs can add files.
T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$store" \
  xargs bash .github/tools/remote-canary/node-test.sh < .github/tools/remote-canary/tests/installed.txt || failed=1
((failed == 0))
(cd "$out" && shasum -a 256 "$name" > SHA256SUMS)
printf '%s\n' "$pin" > "$out/manifest.sha256"
if [[ $# == 2 ]]; then
  qualified=$2
  mkdir -p "$qualified"
  mv "$installed" "$qualified/companion"
  cp "$out/"{manifest.sha256,node-receipt.json,electron-receipt.json} "$qualified/"
  sdk_pin=$(cut -d' ' -f1 "$RUNNER_TEMP/feature-sdk-archive/SHA256SUMS")
  node plugin/t3/release-candidate.mjs record "$qualified" darwin-arm64 "$sdk_pin"
fi
printf 'TraceDecay %s\nT3 %s\nManifest SHA-256 %s\n' "$GITHUB_SHA" "$T3_PIN_SHA" "$pin"
