#!/usr/bin/env bash
set -euo pipefail

if [[ ${TRACEDECAY_FABRIC_REVISION:-} =~ ^[0-9a-f]{40}(\.dirty)?$ ]]; then
  printf 'STABLE_PRODUCT_GIT_SHA %s\n' "$TRACEDECAY_FABRIC_REVISION"
  exit 0
fi

sha=$(git rev-parse HEAD)
if [[ -n $(git status --porcelain --untracked-files=normal) ]]; then
  sha="${sha}.dirty"
fi
printf 'STABLE_PRODUCT_GIT_SHA %s\n' "$sha"
