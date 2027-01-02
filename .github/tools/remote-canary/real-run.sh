#!/usr/bin/env bash
# The one test of a real TraceDecay run: plugin/t3/test/journeys/realRun.test.ts.
# Builds the engine, the companion and T3's web app, then runs the test. Linux x64 only.
# Run at the root of a checkout with its packages installed: real-run.sh [cache directory]
# The cache keeps T3 with its web app and the last engine. Several runs can share it.
#   TRACEDECAY_ENGINE_ADDON  a built engine, to skip building one
#   T3_REVISION              another T3 commit than the pinned one
#   REAL_RUNS                how often to run the test (default 1)
# ${RUNNER_TEMP:-<cache>}/real-run/evidence keeps the screenshots and, after a failure, T3's log.
set -euo pipefail
cache=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/tracedecay-real-run}
mkdir -p "$cache" && cache=$(cd "$cache" && pwd)
work=${RUNNER_TEMP:-$cache}/real-run
rm -rf "$work" && mkdir -p "$work/evidence"
t3_revision=${T3_REVISION:-$(sed -n 's/^  T3_PIN_SHA: //p' .github/workflows/td-remote-t3-bazel.yml)}
[[ $t3_revision =~ ^[0-9a-f]{40}$ ]] || { echo "Not a T3 commit: $t3_revision" >&2; exit 2; }
export T3_ROOT=$cache/t3-$t3_revision
target=linux-x64-glibc

t3() {
  exec 9> "$cache/lock"
  flock 9
  # T3 revisions that no run has used for a week.
  find "$cache" -maxdepth 1 -name 't3-*' -mtime +7 ! -path "$T3_ROOT" -exec rm -rf {} +
  if [[ ! -e $T3_ROOT/.ready ]]; then
    rm -rf "$T3_ROOT" # An interrupted build starts over.
    git init -q "$T3_ROOT"
    cd "$T3_ROOT"
    git fetch -q --depth 1 https://github.com/ScriptedAlchemy/t3code "$t3_revision"
    git checkout -q --detach FETCH_HEAD
    npm install --silent --no-audit --no-fund --prefix "$T3_ROOT/.pnpm-cli" "$(node -p 'require("./package.json").packageManager')"
    .pnpm-cli/node_modules/.bin/pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter t3... \
      --filter @t3tools/web... --filter @t3tools/scripts... --filter @t3tools/plugin-thread-context...
    (cd apps/web && node_modules/.bin/rsbuild build)
    touch .ready
  fi
  touch "$T3_ROOT"
  "$T3_ROOT/apps/web/node_modules/.bin/playwright" install --only-shell chromium
}
engine() {
  exec 9> "$cache/engine.lock"
  flock 9
  if [[ ! -s $addon ]]; then
    bazel build --config=ci //engine/node:addon 9>&-
    rm -f "$cache"/engine-*.node
    cp -L "$(bazel info --config=ci bazel-bin 9>&-)/engine/node/tracedecay_engine_node.node" "$addon.new"
    chmod 555 "$addon.new"
    mv "$addon.new" "$addon"
  fi
  cp "$addon" "$work/engine.node"
}
# Each step prints only its time, and its log if it fails.
step() {
  local name=$1 began=$SECONDS code=0; shift
  set +e; (set -e; "$@") > "$work/$name.log" 2>&1; code=$?; set -e
  if [[ $code == 0 ]]; then echo "$((SECONDS - began)) s  $name"; return; fi
  echo "FAILED after $((SECONDS - began)) s  $name"; tail -n 60 "$work/$name.log"; return 1
}

step t3 t3 & t3_build=$!
engine_build=
if [[ -z ${TRACEDECAY_ENGINE_ADDON:-} ]]; then
  addon=$cache/engine-$(node .github/actions/build-engine/key.mjs Linux-X64 ci).node
  step engine engine & engine_build=$!
fi
ok=0; wait $t3_build || ok=1; [[ -z $engine_build ]] || wait "$engine_build" || ok=1; [[ $ok == 0 ]] || exit 1
addon=${TRACEDECAY_ENGINE_ADDON:-$work/engine.node}

step plugin node plugin/t3/build.ts "$T3_ROOT" --engine --target $target --dist "$work/dist" \
  --addon "$addon" --addon-sha256 "$(sha256sum "$addon" | cut -d' ' -f1)"
export TD_CANDIDATE_DISTRIBUTION=$work/companion
step companion node plugin/t3/package.ts "$T3_ROOT" "$TD_CANDIDATE_DISTRIBUTION" --dist "$work/dist" --target $target
TD_CANDIDATE_SHA256=$(sha256sum "$TD_CANDIDATE_DISTRIBUTION/federation-artifacts.json" | cut -d' ' -f1)
export TD_CANDIDATE_SHA256 TD_REAL_RUN_EVIDENCE=$work/evidence TEST_JOBS=1
failed=0
for ((run = 1; run <= ${REAL_RUNS:-1}; run++)); do
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/journeys/realRun.test.ts || failed=1
done
exit $failed
