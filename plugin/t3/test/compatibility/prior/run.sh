#!/bin/sh
set -eu

T3_ROOT=$(cd "${1:?Pass the prior T3 checkout as the first argument}" && pwd -P)
artifacts=$(cd "${2:?Pass the pinned v2 plugin-artifacts directory as the second argument}" && pwd -P)
prior=f43faaadad01125a4b1466add2f7025c2d688ef9
if [ "$(git -C "$T3_ROOT" rev-parse HEAD)" != "$prior" ] ||
   [ ! -f "$T3_ROOT/apps/server/src/project/adoption/withAdoptionSnapshot.ts" ]; then
  echo "Expected the prior T3 rehearsal at $prior with its local adoption exporter." >&2
  exit 1
fi

cd "$(dirname "$0")/../../.."
remote=$(pwd -P)
historical=254e8b8243c273a4e1c9fbd6eff43453935e482f
inventory=c33217dac979dcfd67de266642d063a6199ec25bd9c9b700a602b52f1807f413
installed="$artifacts/installed/$inventory"
stage=$(mktemp -d "${TMPDIR:-/tmp}/tracedecay-prior.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mirror="$stage/plugin/t3"
mkdir -p "$mirror/test/compatibility" "$mirror/dist" "$stage/home"
git -C ../.. archive --output="$stage/source.tar" "$historical" plugin/t3/src \
  plugin/t3/test/contextFixture.mjs plugin/t3/test/fixtureHost.mjs
tar -xf "$stage/source.tar" -C "$stage"
cp package.json tsconfig.json rstest.config.ts "$mirror"
# The archived host fixture matches the pinned T3 APIs. Adapt its test lifecycle in staging.
sed -e "/^import { after } from 'node:test';$/d" \
  -e '/^after(async () => {$/,/^});$/d' \
  -e 's/t\.after(/t.onTestFinished(/' \
  -e "s/await once(server, 'listening');/& server.unref();/" \
  "$mirror/test/fixtureHost.mjs" > "$mirror/test/fixtureHost.rstest.mjs"
mv "$mirror/test/fixtureHost.rstest.mjs" "$mirror/test/fixtureHost.mjs"

cp -R test/compatibility/prior "$mirror/test/compatibility"
ln -s "$T3_ROOT/packages/plugin-thread-context/node_modules" "$mirror/node_modules"
ln -s "$remote/../../node_modules" "$stage/node_modules"
ln -s "$remote/../../dashboard" "$stage/dashboard"
node --input-type=module - "$installed" "$inventory" "$artifacts" "$mirror/dist" <<'JS'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [installed, digest, artifacts, dist] = process.argv.slice(2);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = readFileSync(join(installed, 'inventory.json'));
assert.equal(sha256(bytes), digest);
for (const entry of JSON.parse(bytes).files) {
  const file = readFileSync(join(installed, 'files', entry.path));
  assert.equal(file.length, entry.size, entry.path);
  assert.equal(sha256(file), entry.sha256, entry.path);
}
const selection = JSON.parse(readFileSync(join(artifacts, 'selection.json')));
const [{ release }] = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins;
assert.equal(release.releaseId, 'tracedecay-v2');
assert.ok(release.artifacts.web.entry.includes(digest));
assert.ok(release.projectWorkers[0].resources.length > 0);
writeFileSync(join(dist, 'resources.json'), JSON.stringify(release.projectWorkers[0].resources));
for (const directory of ['node', 'resources']) symlinkSync(join(installed, 'files', directory), join(dist, directory));
JS

# This rehearsal must load the verified v2 bytes even from a newer SDK build shell.
export TD_BUILD_DIST="$mirror/dist"
unset T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE
export T3_ROOT HOME="$stage/home" TD_ADOPTION_CURRENT="$remote"
cd "$mirror"
../../dashboard/node_modules/.bin/tsc -p test/compatibility/prior
../../node_modules/.bin/rstest run --pool.maxWorkers 2 --include 'test/compatibility/prior/*.test.ts'
