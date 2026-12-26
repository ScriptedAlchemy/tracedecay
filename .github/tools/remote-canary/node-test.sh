#!/usr/bin/env bash
# Run node:test files. See run-tests.mjs for TEST_JOBS and the order of the files.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/run-tests.mjs" "$@"
