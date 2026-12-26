#!/usr/bin/env bash
set -euo pipefail
companion=$1
pin=$2
out=$3
node plugin/t3/qualification.mjs smoke "$companion" "$pin" > "$out/node-receipt.json"
node plugin/t3/qualification.mjs check "$companion" "$pin" --require node "$out/node-receipt.json"
TD_QUALIFY_DISTRIBUTION="$companion" TD_QUALIFY_SHA256="$pin" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/qualification.test.ts

# Desktop ships independently of the feature SDK. Exercise the Electron that T3's
# lockfile pins against the same staged inventory that passed under Node.
desktop="$T3_ROOT/apps/desktop"
node "$desktop/node_modules/electron/install.js"
electron=$(node -p 'require(process.argv[1])' "$desktop/node_modules/electron" | tr -d '\r')
node plugin/t3/qualification.mjs smoke "$companion" "$pin" --runtime "$electron" --electron > "$out/electron-receipt.json"
node plugin/t3/qualification.mjs check "$companion" "$pin" --require electron "$out/electron-receipt.json"
node -e 'const expected = require(process.argv[2]).dependencies.electron
  const actual = require(process.argv[1]).runtime.electron
  if (actual !== expected) throw Error("Expected Electron " + expected + ", received " + actual)
  console.log("Electron " + actual + " passed native symbols, search and project isolation")' "$out/electron-receipt.json" "$desktop/package.json"

# The macOS job cancels through portableParity.test.ts. Windows needs its own
# file lock and Ctrl+C, so exercise them on the Windows runner.
if [[ "${RUNNER_OS:-}" == Windows ]]; then
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/portableCancellation.test.ts
fi
