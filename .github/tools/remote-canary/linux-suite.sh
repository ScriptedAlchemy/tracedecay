#!/usr/bin/env bash
# One part of the tests that need neither a Mac, Windows nor a GPU. Only Linux runs these.
# Run at the TraceDecay root with built remotes: linux-suite.sh <native|host|evidence|installed|overhead>
set -euo pipefail
: "${T3_ROOT:?Set T3_ROOT to the pinned host checkout}"
: "${TRACEDECAY_ENGINE_ADDON:?Set TRACEDECAY_ENGINE_ADDON to the built engine}"
: "${RUNNER_TEMP:?Set RUNNER_TEMP to a scratch directory}"
run=.github/tools/remote-canary/node-test.sh
companion="$RUNNER_TEMP/verified/companion"
installed="$RUNNER_TEMP/installed"
install_companion() {
  TD_QUALIFY_SHA256=$(tr -d '\r\n' < "$RUNNER_TEMP/verified/manifest.sha256")
  export TD_QUALIFY_SHA256 T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$installed/plugin-artifacts"
  # The installed and overhead parts can share a machine.
  [[ -d "$installed" ]] || node plugin/t3/distribution.mjs install "$T3_ROOT" "$installed" "$TD_QUALIFY_SHA256" "$companion"
}
failed=0
case ${1:?Name a suite} in
  native)
    xargs bash "$run" < .github/tools/remote-canary/tests/native.txt || failed=1
    xargs bash "$run" < .github/tools/remote-canary/tests/standalone.txt || failed=1
    xargs bash "$run" < .github/tools/remote-canary/tests/contracts.txt || failed=1
    ;;
  host)
    # The provider CLIs talk to a loopback server and use no credentials.
    providers="$RUNNER_TEMP/providers"
    npm install --prefix "$providers" --ignore-scripts --no-audit --no-fund \
      @anthropic-ai/claude-code-linux-x64@2.1.354 @openai/codex@0.179.0-linux-x64
    export TRACEDECAY_TEST_CLAUDE="$providers/node_modules/@anthropic-ai/claude-code-linux-x64/claude"
    export TRACEDECAY_TEST_CODEX="$providers/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex"
    TD_TEST_SDK_EXPORT=1 xargs bash "$run" < .github/tools/remote-canary/tests/host.txt || failed=1
    ;;
  evidence)
    node_modules/.bin/rstest run --root plugin/t3 plugin/t3/test/*.test.ts || failed=1
    xargs bash "$run" < .github/tools/remote-canary/tests/evidence.txt || failed=1
    ;;
  installed)
    : "${T3_PR_LENS_DIST:?Set T3_PR_LENS_DIST to the PR Lens web remote built against that host}"
    xargs bash "$run" < .github/tools/remote-canary/tests/panels.txt || failed=1
    install_companion
    # Mount the installed web tree, not dist/web, so a missing manifest or chunk fails here.
    TRACEDECAY_INSTALLED_SELECTION="$installed/plugin-artifacts/selection.json"
    web=$(node -e 'const s = require(process.argv[1]); const [{ release }] = JSON.parse(s.environment.T3CODE_FEATURE_PLUGINS).plugins
      console.log(require("node:path").dirname(release.artifacts.web.entry))' "$TRACEDECAY_INSTALLED_SELECTION")
    export TRACEDECAY_INSTALLED_SELECTION TRACEDECAY_WEB_DIST="$installed/public$web"
    test -s "$TRACEDECAY_WEB_DIST/mf-manifest.json"
    xargs bash "$run" < .github/tools/remote-canary/tests/installed.txt || failed=1
    ;;
  overhead)
    # Nothing may run beside a measurement.
    export TEST_JOBS=1
    work="$RUNNER_TEMP/overhead"
    mkdir "$work"
    sha=$(sha256sum "$TRACEDECAY_ENGINE_ADDON" | cut -d' ' -f1)
    node plugin/t3/package-standalone.mjs "$work/package" --addon "$TRACEDECAY_ENGINE_ADDON" --addon-sha256 "$sha"
    archive=$(cd "$work/package" && npm pack --ignore-scripts --offline --silent --pack-destination "$work")
    export TD_STANDALONE_TARBALL="$work/tracedecay-standalone.tgz"
    mv "$work/$archive" "$TD_STANDALONE_TARBALL"
    install_companion
    export TD_SURFACE_REPORT="$work/readers.jsonl" TD_SURFACE_TRIALS="${TD_SURFACE_TRIALS:-3}"
    compare=(bash "$run" plugin/t3/test/surfaceOverhead.test.mjs)
    "${compare[@]}" || failed=1
    # The pinned T3 checkout is the real repository. Its delivery test would only repeat the one above.
    TD_SURFACE_REPOSITORY="$T3_ROOT" TD_SURFACE_RECEIPTS=0 \
      TD_SURFACE_TARGET='{"path":"packages/shared/src/String.ts","symbol":"truncate","testPath":"packages/shared/src/String.test.ts","other":"packages/shared/src/git.ts"}' \
      "${compare[@]}" || failed=1
    node plugin/t3/test/surfaceOverheadReport.mjs "$TD_SURFACE_REPORT" | tee "$work/readers.md"
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$work/readers.md" >> "$GITHUB_STEP_SUMMARY"; fi
    ;;
  *)
    echo "Unknown suite: $1" >&2
    exit 2
    ;;
esac
exit $failed
