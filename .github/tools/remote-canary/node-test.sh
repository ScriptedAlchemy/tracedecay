#!/usr/bin/env bash
# Run node:test files serially. Fail if any test is skipped or todo, so an absent
# T3_ROOT, browser or remote cannot pass as success.
set -euo pipefail
(($#)) || { echo 'Pass at least one test file.' >&2; exit 2; }
tap=$(mktemp "${TMPDIR:-/tmp}/tap.XXXXXXXX")
trap 'rm -f "$tap"' EXIT
node --test --test-concurrency=1 --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$tap" "$@"
if ! grep -qx '# skipped 0' "$tap" || ! grep -qx '# todo 0' "$tap"; then
  grep -E '# (SKIP|TODO)' "$tap" >&2 || true
  echo 'Some tests did not run.' >&2
  exit 1
fi
