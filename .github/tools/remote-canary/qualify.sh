#!/usr/bin/env bash
set -euo pipefail
companion=$1
pin=$2
out=$3
node -e 'const expected = require(process.argv[1]).dependencies.electron
  const actual = require("./.github/tools/remote-canary/package.json").dependencies.electron
  if (expected !== actual) throw Error("T3 Desktop requires Electron " + expected + ", qualification is pinned to " + actual)' \
  "$T3_ROOT/apps/desktop/package.json"

node plugin/t3/qualification.mjs smoke "$companion" "$pin" > "$out/node-receipt.json"
node plugin/t3/qualification.mjs check "$companion" "$pin" --require node "$out/node-receipt.json"
TD_QUALIFY_DISTRIBUTION="$companion" TD_QUALIFY_SHA256="$pin" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/qualification.test.mjs

# Desktop ships independently of the feature SDK. Exercise its pinned Electron
# executable against the same staged inventory that passed under Node.
npm ci --prefix .github/tools/remote-canary --ignore-scripts --no-audit --no-fund
node .github/tools/remote-canary/node_modules/electron/install.js
electron=$(node -p 'require("./.github/tools/remote-canary/node_modules/electron")' | tr -d '\r')
node plugin/t3/qualification.mjs smoke "$companion" "$pin" --runtime "$electron" --electron > "$out/electron-receipt.json"
node plugin/t3/qualification.mjs check "$companion" "$pin" --require electron "$out/electron-receipt.json"
node -e 'const expected = require("./.github/tools/remote-canary/package.json").dependencies.electron
  const actual = require(process.argv[1]).runtime.electron
  if (actual !== expected) throw Error("Expected Electron " + expected + ", received " + actual)
  console.log("Electron " + actual + " passed native symbols, search and project isolation")' "$out/electron-receipt.json"
