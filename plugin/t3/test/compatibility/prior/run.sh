#!/bin/sh
set -eu

T3_ROOT=$(cd "${1:?Pass the prior T3 checkout as the first argument}" && pwd -P)
prior=f43faaadad01125a4b1466add2f7025c2d688ef9
if [ "$(git -C "$T3_ROOT" rev-parse HEAD)" != "$prior" ] ||
   [ ! -f "$T3_ROOT/apps/server/src/project/adoption/withAdoptionSnapshot.ts" ]; then
  echo "Expected the prior T3 rehearsal at $prior with its local adoption exporter." >&2
  exit 1
fi

cd "$(dirname "$0")/../../.."
remote=$(pwd -P)
stage=$(mktemp -d "${TMPDIR:-/tmp}/tracedecay-prior.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mirror="$stage/plugin/t3"
mkdir -p "$mirror/test/compatibility" "$stage/home"
cp -R src package.json tsconfig.json "$mirror"
cp test/fixtureHost.mjs test/contextFixture.mjs "$mirror/test"
cp -R test/compatibility/prior "$mirror/test/compatibility"
ln -s "$T3_ROOT/packages/plugin-thread-context/node_modules" "$mirror/node_modules"
ln -s "$remote/dist" "$mirror/dist"
ln -s "$remote/../../dashboard" "$stage/dashboard"

export T3_ROOT HOME="$stage/home"
cd "$mirror"
../../dashboard/node_modules/.bin/tsc -p test/compatibility/prior
node --test --test-concurrency=2 test/compatibility/prior/*.test.mjs
