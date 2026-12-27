#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../scripts/lib/gate-test.sh
. "$(dirname "${BASH_SOURCE[0]}")/../scripts/lib/gate-test.sh"

workflow="$GATE_REPO_ROOT/.github/workflows/pr-run-cleanup.yml"
sed -n '/^        run: |$/,$ {s/^          //p;}' "$workflow" >"$GATE_SCRATCH/cleanup.sh"
REPO=owner/repo
PR_NUMBER=53
CLOSED_AT=2026-12-17T01:00:00Z
log="$GATE_SCRATCH/calls"

gh() {
  case "$*" in
    "api repos/$REPO/pulls/53 "*)
      if [[ -f $GATE_SCRATCH/reopened ]]; then
        printf 'open\t\n'
      else
        printf 'closed\t%s\n' "$CLOSED_AT"
      fi ;;
    *"/actions/caches?ref=refs/pull/53/merge&"*) printf '7\n8\n' ;;
    "api -X DELETE repos/$REPO/actions/caches/"*)
      echo "delete ${4##*/}" >>"$log"
      if [[ $reopen == yes ]]; then touch "$GATE_SCRATCH/reopened"; fi ;;
    *) gate_fail "unexpected gh call: $*" ;;
  esac
}

for reopen in no yes; do
  : >"$log"
  # shellcheck disable=SC1091
  (source "$GATE_SCRATCH/cleanup.sh")
  expected='delete 7'
  if [[ $reopen == no ]]; then expected+=$'\ndelete 8'; fi
  [[ $(cat "$log") == "$expected" ]] || gate_fail "unexpected cleanup (reopen=$reopen): $(cat "$log")"
done
