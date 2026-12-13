#!/usr/bin/env bash
# Run at the TraceDecay root with a built native remote and a fresh output path.
set -euo pipefail
: "${T3_ROOT:?Set T3_ROOT to the pinned host checkout}"
: "${GITHUB_SHA:?Set GITHUB_SHA to the TraceDecay build revision}"
: "${T3_PIN_SHA:?Set T3_PIN_SHA to the T3 build revision}"
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $T3_PIN_SHA =~ ^[0-9a-f]{40}$ ]]
mkdir "$1"
out=$(cd "$1" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/package"
seed="$stage/seed"
node plugin/t3/package.mjs "$T3_ROOT" "$seed" --target darwin-arm64
pin=$(shasum -a 256 "$seed/federation-artifacts.json" | cut -d' ' -f1)
node plugin/t3/qualification.mjs smoke "$seed" "$pin" > "$out/node-receipt.json"
node plugin/t3/qualification.mjs check "$seed" "$pin" --require node "$out/node-receipt.json"
cat > "$stage/package/package.json" <<JSON
{
  "name": "@tracedecay/t3-darwin-arm64",
  "version": "0.0.0-pr.$GITHUB_SHA",
  "os": ["darwin"],
  "cpu": ["arm64"],
  "license": "MIT",
  "repository": "https://github.com/ScriptedAlchemy/tracedecay",
  "gitHead": "$GITHUB_SHA",
  "t3Host": "$T3_PIN_SHA"
}
JSON
# The installer recreates the selected web tree and lock from the verified inventory.
mkdir "$stage/package/store"
mv "$seed/federation-artifacts.json" "$seed/plugin-artifacts" "$stage/package/store/"
name="tracedecay-t3-darwin-arm64-$GITHUB_SHA.tgz"
COPYFILE_DISABLE=1 tar -czf "$out/$name" -C "$stage" package
npm install --prefix "$stage/consumer" --offline --ignore-scripts --no-audit --no-fund "$out/$name"
installed="$stage/consumer/node_modules/@tracedecay/t3-darwin-arm64/store"
node plugin/t3/distribution.mjs install "$T3_ROOT" "$stage/verified" "$pin" "$installed"
cmp "$stage/verified/plugin-artifacts/lock.json" "$installed/plugin-artifacts/lock.json"
TD_INSTALLED_TEST_STATE="$stage/state" T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$stage/verified/plugin-artifacts" \
  node --test plugin/t3/test/installedHost.mjs
(cd "$out" && shasum -a 256 "$name" > SHA256SUMS)
printf '%s\n' "$pin" > "$out/manifest.sha256"
printf 'TraceDecay %s\nT3 %s\nManifest SHA-256 %s\n' "$GITHUB_SHA" "$T3_PIN_SHA" "$pin"
