#!/usr/bin/env bash
# The tests that need neither a Mac, Windows nor a GPU. Only Linux runs these.
# Run at the TraceDecay root with built remotes: linux-suite.sh <part>...
# Parts: native, host, evidence, installed, overhead, soak, scale. The files of the
# first four share one queue, so no part waits for the slowest file of another.
# The last three are the benchmarks that long-run.yml schedules.
set -euo pipefail
: "${T3_ROOT:?Set T3_ROOT to the pinned host checkout}"
: "${TRACEDECAY_ENGINE_ADDON:?Set TRACEDECAY_ENGINE_ADDON to the built engine}"
: "${RUNNER_TEMP:?Set RUNNER_TEMP to a scratch directory}"
run=.github/tools/remote-canary/node-test.sh
companion="$RUNNER_TEMP/verified/companion"
installed="$RUNNER_TEMP/installed"
queue="$RUNNER_TEMP/test-queue"
: > "$queue"
overhead=false
soak=false
scale=false
# add <list> [KEY=value,...]
add() { sed "s|^|${2:+$2@}|" "$1" >> "$queue"; }
install_companion() {
  pin=$(tr -d '\r\n' < "$RUNNER_TEMP/verified/manifest.sha256")
  [[ -d "$installed" ]] || node plugin/t3/distribution.ts install "$T3_ROOT" "$installed" "$pin" "$companion"
}
pack_standalone() {
  export TD_STANDALONE_TARBALL="$RUNNER_TEMP/standalone/tracedecay-standalone.tgz"
  [[ ! -s "$TD_STANDALONE_TARBALL" ]] || return 0
  local work sha archive
  work=$(dirname "$TD_STANDALONE_TARBALL")
  mkdir "$work"
  sha=$(sha256sum "$TRACEDECAY_ENGINE_ADDON" | cut -d' ' -f1)
  node plugin/t3/package-standalone.ts "$work/package" --addon "$TRACEDECAY_ENGINE_ADDON" --addon-sha256 "$sha"
  archive=$(cd "$work/package" && npm pack --ignore-scripts --offline --silent --pack-destination "$work")
  mv "$work/$archive" "$TD_STANDALONE_TARBALL"
}
(($#)) || { echo 'Name at least one part.' >&2; exit 2; }
for part in "$@"; do
  case $part in
    native)
      add .github/tools/remote-canary/tests/native.txt
      add .github/tools/remote-canary/tests/standalone.txt
      add .github/tools/remote-canary/tests/contracts.txt
      ;;
    host)
      # The provider CLIs talk to a loopback server and use no credentials.
      providers="$RUNNER_TEMP/providers"
      npm install --prefix "$providers" --ignore-scripts --no-audit --no-fund \
        @anthropic-ai/claude-code-linux-x64@2.1.354 @openai/codex@0.179.0-linux-x64
      claude="$providers/node_modules/@anthropic-ai/claude-code-linux-x64/claude"
      codex="$providers/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex"
      add .github/tools/remote-canary/tests/host.txt "TD_TEST_SDK_EXPORT=1,TRACEDECAY_TEST_CLAUDE=$claude,TRACEDECAY_TEST_CODEX=$codex"
      ;;
    evidence)
      add .github/tools/remote-canary/tests/evidence.txt
      ;;
    installed)
      : "${T3_PR_LENS_DIST:?Set T3_PR_LENS_DIST to the PR Lens web remote built against that host}"
      add .github/tools/remote-canary/tests/panels.txt
      install_companion
      # Mount the installed web tree, not dist/web, so a missing manifest or chunk fails here.
      selection="$installed/plugin-artifacts/selection.json"
      web=$(node -e 'const s = require(process.argv[1]); const [{ release }] = JSON.parse(s.environment.T3CODE_FEATURE_PLUGINS).plugins
        console.log(require("node:path").dirname(release.artifacts.web.entry))' "$selection")
      test -s "$installed/public$web/mf-manifest.json"
      add .github/tools/remote-canary/tests/installed.txt "TD_QUALIFY_SHA256=$pin,T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE=$installed/plugin-artifacts,TRACEDECAY_INSTALLED_SELECTION=$selection,TRACEDECAY_WEB_DIST=$installed/public$web"
      ;;
    overhead) overhead=true ;;
    soak) soak=true ;;
    scale) scale=true ;;
    *)
      echo "Unknown part: $part" >&2
      exit 2
      ;;
  esac
done

failed=0
if [[ -s "$queue" ]]; then
  # slow-first.txt keeps the long files from starting last. Its order need not be exact.
  mapfile -t files < <(awk -F@ 'NR == FNR { rank[$0] = NR; next } { print ($NF in rank ? rank[$NF] : 9999) "\t" $0 }' \
    .github/tools/remote-canary/tests/slow-first.txt "$queue" | sort -s -n -k1,1 | cut -f2-)
  # Keep model compilation, capture and paced roster refreshes out of the
  # parallel queue. Hook admission launches eight processes together.
  # Checkout listing runs two Git histories. Alias recall and Scout need to
  # finish collection before the host drops an overdue optional contribution.
  # PR Lens builds a browser host. The large checkout and named-use suites
  # each drive multiple readers against real Git repositories.
  parallel=()
  for file in "${files[@]}"; do
    case "$file" in
      */checkModels.test.ts|*/captureEvidence.test.ts|*/providers/hookAdmission.test.ts|*/host/host.test.ts|\
      */panels/prLens.test.ts|*/code/largeCheckout.test.ts|*/code/usesNamed.test.ts|\
      */checkout/checkoutListing.test.ts|*/checkout/checkoutIdentity.test.ts|*/history/context.test.ts)
        TEST_JOBS=1 bash "$run" "$file" || failed=1 ;;
      *) parallel+=("$file") ;;
    esac
  done
  if ((${#parallel[@]})); then
    bash "$run" "${parallel[@]}" || failed=1
  fi
fi
if [[ $overhead == true ]]; then
  # Nothing may run beside a measurement.
  export TEST_JOBS=1
  work="$RUNNER_TEMP/overhead"
  mkdir "$work"
  pack_standalone
  install_companion
  export TD_QUALIFY_SHA256="$pin" T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$installed/plugin-artifacts"
  export TD_SURFACE_REPORT="$work/readers.jsonl" TD_SURFACE_TRIALS="${TD_SURFACE_TRIALS:-3}"
  compare=(bash "$run" plugin/t3/test/benchmarks/surfaceOverhead.bench.ts)
  "${compare[@]}" || failed=1
  # The pinned T3 checkout is the real repository. Its delivery test would only repeat the one above.
  # long-run.yml leaves it out: a first `affected` query of its 43,000 files runs out of the plugin's time.
  if [[ ${TD_SURFACE_FIXTURE_ONLY:-false} != true ]]; then
    TD_SURFACE_REPOSITORY="$T3_ROOT" TD_SURFACE_RECEIPTS=0 \
      TD_SURFACE_TARGET='{"path":"packages/shared/src/String.ts","symbol":"truncate","testPath":"packages/shared/src/String.test.ts","other":"packages/shared/src/git.ts"}' \
      "${compare[@]}" || failed=1
  fi
  node plugin/t3/test/surfaceOverheadReport.mjs "$TD_SURFACE_REPORT" | tee "$work/readers.md"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$work/readers.md" >> "$GITHUB_STEP_SUMMARY"; fi
fi
if [[ $soak == true ]]; then
  # Both installations stay open for the whole run, which ends by comparing its first and last quarter.
  : "${TD_DASHBOARD_TARBALL:?Set TD_DASHBOARD_TARBALL to the package from //dashboard:npm_package}"
  pack_standalone
  install_companion
  work="$RUNNER_TEMP/long-run"
  mkdir -p "$work"
  npm install --prefix "$work/cli" --offline --ignore-scripts --no-audit --no-fund \
    "$TD_STANDALONE_TARBALL" "$TD_DASHBOARD_TARBALL"
  TEST_JOBS=1 TD_PARITY_BENCH=1 TD_INGESTION_SOAK_MS="${TD_INGESTION_SOAK_MS:-1800000}" \
    TD_INGESTION_ROUND_MS="${TD_INGESTION_ROUND_MS:-15000}" TD_INGESTION_REPORT="$work/soak.jsonl" \
    TD_INGESTION_CLI="$work/cli/node_modules/.bin/tracedecay" TD_QUALIFY_SHA256="$pin" \
    T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$installed/plugin-artifacts" \
    bash "$run" plugin/t3/test/benchmarks/ingestionSoak.bench.ts || failed=1
fi
if [[ $scale == true ]]; then
  TEST_JOBS=1 BRAMBLEWICK_SCALE="${BRAMBLEWICK_SCALE:-full}" TD_BUILD_DIST="$PWD/plugin/t3/dist" \
    bash "$run" plugin/t3/test/benchmarks/bramblewickScale.bench.ts || failed=1
fi
exit $failed
