#!/usr/bin/env bash
# Pictures and measures what Bramblewick lays over its world: plugin/t3/test/journeys/installedLook.test.ts,
# with a keyboard at the docked and full widths and with a finger at a phone's.
# Builds the engine, the plugin and T3's packages as real-run.sh does. Linux x64 only.
# Run at the root of a checkout with its packages installed: look.sh [cache directory]
#   LOOK_BASELINE=1   record without judging, to show how a revision looked before a change
#   LOOK_SOURCES=ref  build the dashboard and plugin sources of that revision, with this checkout's tests
#   LOOK_ARCHIVE=1    print each picture to stdout in base64 with its checksum, to bring them home
#   LOOK_TESTS=files  run these test files against the same build instead, such as the panels that a change touched
# ${RUNNER_TEMP:-<cache>}/look/shots keeps the pictures and each state's measures.json.
set -euo pipefail
cache=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/tracedecay-real-run}
mkdir -p "$cache" && cache=$(cd "$cache" && pwd)
work=${RUNNER_TEMP:-$cache}/look
rm -rf "$work" && mkdir -p "$work/shots"
t3_revision=${T3_REVISION:-$(sed -n 's/^  T3_PIN_SHA: //p' .github/workflows/td-remote-t3-bazel.yml)}
[[ $t3_revision =~ ^[0-9a-f]{40}$ ]] || { echo "Not a T3 commit: $t3_revision" >&2; exit 2; }
export T3_ROOT=$cache/t3-$t3_revision
target=linux-x64-glibc

# The cache, its locks and the engine's key are real-run.sh's, so both share one T3 and one engine.
t3() {
  exec 9> "$cache/lock"
  flock 9
  if [[ ! -e $T3_ROOT/.ready ]]; then
    rm -rf "$T3_ROOT"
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

[[ -z ${LOOK_SOURCES:-} ]] || git checkout -q "$LOOK_SOURCES" -- dashboard/src plugin/t3/src
step plugin node plugin/t3/build.ts "$T3_ROOT" --engine --target $target --dist "$work/dist" \
  --addon "$addon" --addon-sha256 "$(sha256sum "$addon" | cut -d' ' -f1)"
export TD_BUILD_DIST=$work/dist TRACEDECAY_WEB_DIST=$work/dist/web TD_LOOK_DIR=$work/shots TD_LOOK_BASELINE=${LOOK_BASELINE:-}
export TEST_JOBS=${TEST_JOBS:-2}
failed=0
# shellcheck disable=SC2086 # LOOK_TESTS is a list of files.
bash .github/tools/remote-canary/node-test.sh ${LOOK_TESTS:-TOUCH=@plugin/t3/test/journeys/installedLook.test.ts \
  TOUCH=1@plugin/t3/test/journeys/installedLook.test.ts} || failed=1
if [[ -n ${LOOK_ARCHIVE:-} ]]; then
  # One block for each file, with its checksum. A long stream can lose lines, and the reader must know which file to ask for again.
  (cd "$work/shots" && find . -type f | sort | while read -r file; do
    echo "-----BEGIN LOOK FILE ${file#./} $(sha256sum "$file" | cut -d' ' -f1)-----"
    base64 -w 76 "$file"
    echo '-----END LOOK FILE-----'
    sleep 0.2
  done)
fi
exit $failed
