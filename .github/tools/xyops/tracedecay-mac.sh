#!/bin/bash
# Native engine and packaged T3 remotes from td-remote-t3-bazel.yml.
set -euo pipefail
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
export SDKROOT="$DEVELOPER_DIR/SDKs/MacOSX.sdk"
export TEST_JOBS=3
export T3_ROOT="$GITHUB_WORKSPACE/t3code"
export TRACEDECAY_ENGINE_ADDON="$GITHUB_WORKSPACE/bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node"

step() {
  local name=$1 started=$SECONDS code
  shift
  set +e
  (set -e; "$@") > "$RUNNER_TEMP/$name.log" 2>&1
  code=$?
  set -e
  if [[ $code == 0 ]]; then
    echo "$((SECONDS - started)) s  $name"
  else
    echo "Failed after $((SECONDS - started)) s  $name" >&2
    tail -80 "$RUNNER_TEMP/$name.log" >&2
    exit 1
  fi
}

# Launch both in subshells so failure cannot tear down the other checkout.
# Test only wait's status. Calling a whole function inside "if" disables errexit.
run_pair() {
  local first second failed=0
  ( "$1" ) &
  first=$!
  ( "$2" ) &
  second=$!
  wait "$first" || failed=1
  wait "$second" || failed=1
  return "$failed"
}

checkout_t3() {
  git init -q "$T3_ROOT"
  git -C "$T3_ROOT" fetch -q --no-tags --depth=1 https://github.com/ScriptedAlchemy/t3code.git "$T3_PIN_SHA"
  git -C "$T3_ROOT" sparse-checkout set --no-cone '/*' '!/.repos/'
  git -C "$T3_ROOT" checkout -q --detach FETCH_HEAD
  test "$(git -C "$T3_ROOT" rev-parse HEAD)" = "$T3_PIN_SHA"
}

export T3_PIN_SHA
T3_PIN_SHA=$(sed -n 's/^  T3_PIN_SHA: //p' .github/workflows/td-remote-t3-bazel.yml)
[[ $T3_PIN_SHA =~ ^[0-9a-f]{40}$ ]]
step checkout-t3 checkout_t3

node_version=$(/usr/bin/jq -er '.engines.node' "$T3_ROOT/package.json")
[[ $node_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
install_node() {
  cd "$RUNNER_TEMP"
  local archive="node-v$node_version-darwin-arm64.tar.gz"
  curl -fsSLO "https://nodejs.org/dist/v$node_version/$archive"
  curl -fsSL "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" |
    awk -v archive="$archive" '$2 == archive' | shasum -a 256 -c -
  mkdir node
  tar -xzf "$archive" --strip-components=1 -C node
}
step setup-node install_node
export PATH="$RUNNER_TEMP/node/bin:$PATH"
export npm_config_cache="$XYOPS_CACHE/npm" npm_config_store_dir="$XYOPS_CACHE/pnpm"
export BAZELISK_HOME="$XYOPS_CACHE/bazelisk"
export electron_config_cache="$XYOPS_CACHE/electron" # Electron checks the checksum on each use.
td_pnpm=$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "").split("+")[0]')
t3_pnpm=$(node -p 'require("./t3code/package.json").packageManager.replace(/^pnpm@/, "").split("+")[0]')
pnpm_tools() {
  npm install --no-audit --no-fund --prefix "$RUNNER_TEMP/td-tools" "pnpm@$td_pnpm"
  npm install --no-audit --no-fund --prefix "$RUNNER_TEMP/t3-tools" "pnpm@$t3_pnpm"
}
install_bazelisk() {
  cd "$RUNNER_TEMP"
  curl -fsSL -o bazel https://github.com/bazelbuild/bazelisk/releases/download/v1.31.0/bazelisk-darwin-arm64
  echo "c3e737c6728970d967a9b0a06d1314fe1b829224f13ffc2360b9b97dae8db0d8  bazel" | shasum -a 256 -c -
  chmod 755 bazel
}
setup_pnpm() { step setup-pnpm pnpm_tools; }
setup_bazelisk() { step setup-bazelisk install_bazelisk; }
run_pair setup_pnpm setup_bazelisk
export PATH="$RUNNER_TEMP:$RUNNER_TEMP/td-tools/node_modules/.bin:$PATH"

# SealSuite on K3XJYYYX7H re-signs static.crates.io. macOS trusts its certificate, but Bazel's
# Java has its own list. Give Java one file with the system roots and that certificate.
# Bazel still checks every download against its pinned hash.
bazel_trust=()
trust_proxy() {
  local certificates=$RUNNER_TEMP/roots.pem store=$RUNNER_TEMP/roots.p12
  security find-certificate -a -p -c SealSuite /Library/Keychains/System.keychain >"$certificates" 2>/dev/null || true
  [[ -s $certificates ]] || return 0
  security find-certificate -a -p /System/Library/Keychains/SystemRootCertificates.keychain >>"$certificates"
  /opt/homebrew/opt/openssl@3/bin/openssl pkcs12 -export -nokeys -in "$certificates" \
    -jdktrust anyExtendedKeyUsage -passout pass:changeit -out "$store"
  bazel_trust=(--host_jvm_args=-Djavax.net.ssl.trustStore="$store"
    --host_jvm_args=-Djavax.net.ssl.trustStoreType=PKCS12
    --host_jvm_args=-Djavax.net.ssl.trustStorePassword=changeit)
}

engine() {
  trust_proxy
  local bazel=(bazel --batch --output_user_root="$HOME/bazel" ${bazel_trust[@]+"${bazel_trust[@]}"})
  local cpus
  cpus=$(/usr/sbin/sysctl -n hw.logicalcpu)
  local options=(--config=ci --jobs="$cpus" --local_resources=cpu="$cpus" --local_resources=memory=10240
    --disk_cache="$XYOPS_CACHE/bazel-disk" --experimental_disk_cache_gc_max_size=24G
    --repository_cache="$XYOPS_CACHE/bazel-repo")
  "${bazel[@]}" build "${options[@]}" --symlink_prefix=/ //crates/tracedecay-engine-node:addon
  "${bazel[@]}" test "${options[@]}" --symlink_prefix=/ --test_output=errors \
    //crates/tracedecay-process-resources:unit_test
  local bin
  bin=$("${bazel[@]}" info --config=ci bazel-bin)
  mkdir -p "$(dirname "$TRACEDECAY_ENGINE_ADDON")"
  cp -L "$bin/crates/tracedecay-engine-node/tracedecay_engine_node.node" "$TRACEDECAY_ENGINE_ADDON"
}
prepare_tracedecay() {
  step build-engine engine
  bash .github/tools/remote-canary/node-test.sh crates/tracedecay-engine-node/tests/*.cjs
  step install-tracedecay pnpm install --frozen-lockfile
}

host_dependencies() {
  cd "$T3_ROOT"
  pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter t3... \
    --filter @t3tools/web... --filter @t3tools/scripts... --filter @t3tools/plugin-thread-context... \
    --filter @t3tools/desktop
}

export FEATURE_SDK="$RUNNER_TEMP/feature-sdk/package"
feature_sdk() {
  cd "$T3_ROOT"
  node scripts/pack-feature-sdk.ts "$RUNNER_TEMP/feature-sdk-archive" --revision "$T3_PIN_SHA"
  git diff --exit-code
  node scripts/check-feature-sdk-archive.ts "$RUNNER_TEMP"/feature-sdk-archive/*.tgz
  (cd "$RUNNER_TEMP/feature-sdk-archive" && shasum -a 256 -c SHA256SUMS)
  mkdir "$RUNNER_TEMP/feature-sdk"
  tar -xzf "$RUNNER_TEMP"/feature-sdk-archive/*.tgz -C "$RUNNER_TEMP/feature-sdk"
}
prepare_t3() {
  export PATH="$RUNNER_TEMP/t3-tools/node_modules/.bin:$PATH"
  step install-t3 host_dependencies
  step pack-feature-sdk feature_sdk
}
run_pair prepare_tracedecay prepare_t3
export PATH="$RUNNER_TEMP/t3-tools/node_modules/.bin:$PATH"
step build-remotes node plugin/t3/build.mjs "$FEATURE_SDK" --engine
step typecheck-remotes dashboard/node_modules/.bin/tsc --noEmit -p plugin/t3
node -e 'const resources = require("./plugin/t3/dist/resources.json");
  for (const id of ["engine", "addon"]) {
    if (!resources.some(r => r.localId === id && r.size > 0)) throw Error("Missing " + id);
  }'
step prepare-host-imports node plugin/t3/build.mjs "$T3_ROOT" --prepare
check_package() {
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/release-candidate.test.ts \
    plugin/t3/test/code/nativeSelector.test.ts plugin/t3/test/release/nativeStaging.test.ts \
    plugin/t3/test/code/projectCode.test.ts plugin/t3/test/release/distribution.test.ts \
    plugin/t3/test/release/portableParity.test.ts
  step package-lifecycle node .github/tools/remote-canary/package-lifecycle.mjs
}
export PLAYWRIGHT_BROWSERS_PATH="$XYOPS_CACHE/playwright"
check_village() {
  step install-dashboard-chromium dashboard/node_modules/.bin/playwright install --only-shell chromium
  step install-t3-chromium "$T3_ROOT/apps/web/node_modules/.bin/playwright" install --only-shell chromium
  bash .github/tools/remote-canary/node-test.sh \
    TOUCH=@plugin/t3/test/journeys/installedVillage.test.ts TOUCH=1@plugin/t3/test/journeys/installedVillage.test.ts
}
# Both read the completed build and write separate temporary artifacts.
# Finish both before starting the packaged graphics and travel checks.
export TD_BUILD_DIST="$GITHUB_WORKSPACE/plugin/t3/dist"
export TD_MAP_SHOTS="$RUNNER_TEMP/village"
run_pair check_package check_village
export TRACEDECAY_WALK_EVIDENCE="$RUNNER_TEMP/world-walk"
bash .github/tools/remote-canary/pack.sh "$RUNNER_TEMP/canary"
