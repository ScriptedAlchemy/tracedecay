#!/usr/bin/env bash
# Ad-hoc sign one tracedecay executable as dev.tracedecay.cli, with
# designated requirement `identifier "dev.tracedecay.cli"`.
#
# Used when a build bypasses scripts/macos-sign-linker.sh or
# scripts/macos-rustc-wrapper.sh. It runs on the final file, after release
# strip has already rewritten a link-time ad-hoc identifier. A matching identifier
# whose designated requirement is still a cdhash is re-signed. A Developer
# ID or other team signature is left unchanged.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  printf 'usage: %s <tracedecay-binary>\n' "$0" >&2
  exit 2
fi

root=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=macos-adhoc-identity.sh
source "$root/scripts/macos-adhoc-identity.sh"

stabilize_macos_adhoc_identity "$1"
