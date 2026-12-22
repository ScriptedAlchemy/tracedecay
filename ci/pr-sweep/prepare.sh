#!/usr/bin/env bash
# Build the local, trusted MF release in a disposable Linux workspace. Standard input is a tar of the Fabric packages
# that pnpm-workspace.yaml names. The lockfile checks their content.
set -euo pipefail
cd ci/pr-sweep
tar -xf -
pnpm install --frozen-lockfile --ignore-scripts
node build.ts "$@"
tar -cf ../../sweep-release.tar dist release.json
