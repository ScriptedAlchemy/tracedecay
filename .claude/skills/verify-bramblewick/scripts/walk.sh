#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  doctor|village|touch|journey|rooms|travel|terrain|stage|world|full) mode=$1 ;;
  *) echo "Usage: $0 doctor|village|touch|journey|rooms|travel|terrain|stage|world|full" >&2; exit 2 ;;
esac
: "${T3_ROOT:?Set T3_ROOT to the paired T3 checkout}"
T3_ROOT="$(cd "$T3_ROOT" && pwd -P)"
export T3_ROOT
cd "$(git rev-parse --show-toplevel)"
test -f plugin/t3/build.ts || { echo 'Run inside TraceDecay.' >&2; exit 2; }
doctor() {
  source_head=$(git rev-parse HEAD)
  echo "TraceDecay $source_head"
  git status --short -- dashboard plugin/t3 engine
  local pin
  host=$(git -C "$T3_ROOT" rev-parse HEAD)
  pin=$(awk '$1=="T3_PIN_SHA:" {print $2; exit}' .github/workflows/td-remote-t3-bazel.yml)
  echo "T3 $host (workflow pin $pin)"
  git -C "$T3_ROOT" status --short
  if [[ "$host" != "$pin" ]]; then echo 'Host differs from CI. Report this pairing separately.'; fi
  node --input-type=module <<'JS'
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { accessSync, constants, realpathSync } from 'node:fs';
const root = process.env.T3_ROOT;
const web = createRequire(join(root, 'apps/web/package.json'));
const version = web(join(root, 'package.json')).engines.node;
console.log('Node', process.versions.node, 'T3 requests', version);
const browser = web('playwright').chromium.executablePath();
accessSync(browser, constants.X_OK);
console.log('Chromium', browser);
const linked = realpathSync('plugin/t3/node_modules/@t3tools/plugin-api');
if (linked !== realpathSync(join(root, 'packages/plugin-api')))
  throw Error('Plugin dependencies belong to another T3 checkout. Check the build pairing.');
const dist = process.env.TD_BUILD_DIST;
for (const file of dist ? ['native-build.json','node/mf-manifest.json','web/mf-manifest.json'].map(f => join(dist,f))
  : ['bazel-bin/engine/node/tracedecay_engine_node.node']) {
  accessSync(file, constants.R_OK);
  console.log(realpathSync(file));
}
JS
}
if [[ "$mode" == doctor ]]; then doctor; exit; fi
evidence=$(mktemp -d "${BW_EVIDENCE_ROOT:-${TMPDIR:-/tmp}}/bramblewick-$mode.XXXXXXXX")
echo "Evidence $evidence"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/bramblewick-install.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Do not inherit a selection from a running desktop or a previous fixture.
unset T3CODE_FEATURE_PLUGINS T3CODE_PLUGIN_ARTIFACT_STORE T3CODE_PLUGIN_ARTIFACT_LOCK \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE TRACEDECAY_INSTALLED_SELECTION TRACEDECAY_WEB_DIST \
  TD_INSTALLED_TEST_STATE TD_MAP_SHOTS TRACEDECAY_TOUR_EVIDENCE TOUCH
# A concurrent checkout change makes the reported pairing ambiguous.
check_pair() {
  local source_now host_now
  source_now=$(git rev-parse HEAD)
  host_now=$(git -C "$T3_ROOT" rev-parse HEAD)
  if [[ "$source_now" != "$source_head" || "$host_now" != "$host" ]]; then
    echo "Checkout changed during verification. Repeat on stable revisions." >&2
    echo "Final TraceDecay $source_now, T3 $host_now" >&2
    return 1
  fi
}
run_tests() { bash .github/tools/remote-canary/node-test.sh "$@"; }
verify() {
  doctor
  if [[ -z "${TD_BUILD_DIST:-}" ]]; then
    export TD_BUILD_DIST="$scratch/dist"
    node plugin/t3/build.ts "$T3_ROOT" --engine --dist "$TD_BUILD_DIST"
  fi
  node -e 'const fs=require("node:fs"); console.log("Native build metadata SHA-256",require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$TD_BUILD_DIST/native-build.json"
  local result=0
  if [[ "$mode" == village || "$mode" == full ]]; then
    echo 'Running village (desktop)'
    run_tests plugin/t3/test/journeys/installedVillage.test.ts || result=1
  fi
  if [[ "$mode" == touch || "$mode" == full ]]; then
    echo 'Running village (touch)'
    TOUCH=1 run_tests plugin/t3/test/journeys/installedVillage.test.ts || result=1
  fi
  if [[ "$mode" == village || "$mode" == touch ]]; then check_pair; return "$result"; fi
  node plugin/t3/package.ts "$T3_ROOT" "$scratch/seed" --dist "$TD_BUILD_DIST"
  local pin web
  pin=$(shasum -a 256 "$scratch/seed/federation-artifacts.json" | cut -d' ' -f1)
  node plugin/t3/distribution.ts install "$T3_ROOT" "$scratch/installed" "$pin" "$scratch/seed"
  export TD_QUALIFY_SHA256="$pin"
  export T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$scratch/installed/plugin-artifacts"
  export TRACEDECAY_INSTALLED_SELECTION="$T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE/selection.json"
  web=$(node -e 'const [{release}]=JSON.parse(require(process.argv[1]).environment.T3CODE_FEATURE_PLUGINS).plugins
    console.log(require("node:path").dirname(release.artifacts.web.entry))' "$TRACEDECAY_INSTALLED_SELECTION")
  export TRACEDECAY_WEB_DIST="$scratch/installed/public$web"
  test -s "$TRACEDECAY_WEB_DIST/mf-manifest.json"
  export TD_MAP_SHOTS="$evidence" TRACEDECAY_TOUR_EVIDENCE="$evidence/travel"
  local tests=()
  if [[ "$mode" == journey || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedJourney.test.ts); fi
  if [[ "$mode" == rooms || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedInterior.test.ts); fi
  if [[ "$mode" == travel || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedProjectTravel.test.ts); fi
  if [[ "$mode" == terrain || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedTerrain.test.ts); fi
  if [[ "$mode" == stage || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedStage.test.ts); fi
  if [[ "$mode" == world || "$mode" == full ]]; then tests+=(plugin/t3/test/journeys/installedWorld.test.ts); fi
  echo "Running ${tests[*]}"
  run_tests "${tests[@]}" || result=1
  check_pair
  return "$result"
}
verify 2>&1 | tee "$evidence/run.log"
