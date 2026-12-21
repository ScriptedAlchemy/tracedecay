#!/usr/bin/env bash
# Build the local, trusted MF release in a disposable Linux workspace.
set -euo pipefail
cd ci/pr-sweep
pnpm --ignore-workspace --config.block-exotic-subdeps=false install --frozen-lockfile --ignore-scripts
node build.ts "${1:?provide the prepared image digest}"
tar -cf ../../sweep-release.tar dist release.json
