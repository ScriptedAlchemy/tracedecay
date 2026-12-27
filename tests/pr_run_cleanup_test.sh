#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../scripts/lib/gate-test.sh
. "$(dirname "${BASH_SOURCE[0]}")/../scripts/lib/gate-test.sh"

# Run the inline step itself with a fake GitHub API and the real jq filters.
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
    *"/actions/workflows/ci.yml/runs "*"event=pull_request "*)
      # Repeated listings exercise deduplication when a queued run starts.
      cat <<'JSON'
{"workflow_runs":[
  {"id":1,"display_title":"CI for PR #53 [native=none] [targets=//...]","created_at":"2026-12-17T00:00:00Z"},
  {"id":2,"display_title":"CI for PR #534 [native=none] [targets=//...]","created_at":"2026-12-17T00:00:00Z"},
  {"id":3,"display_title":"CI for PR #53","created_at":"2026-12-17T00:00:00Z"},
  {"id":4,"display_title":"CI for PR #53","created_at":"2026-12-17T01:00:00Z"},
  {"id":5,"display_title":"CI for PR #53","created_at":"2026-12-17T00:00:00Z"}
]}
JSON
      ;;
    *"/actions/workflows/td-remote-t3-bazel.yml/runs "*"event=pull_request "*)
      cat <<'JSON'
{"workflow_runs":[
  {"id":6,"display_title":"TraceDecay T3 remotes for PR #53","created_at":"2026-12-17T00:00:00Z"},
  {"id":8,"display_title":"TraceDecay T3 remotes for PR #534","created_at":"2026-12-17T00:00:00Z"},
  {"id":9,"display_title":"TraceDecay T3 remotes for v1.0.0-beta.53","created_at":"2026-12-17T00:00:00Z"}
]}
JSON
      ;;
    "api repos/$REPO/actions/runs/3") echo '{"status":"in_progress","run_attempt":2,"run_started_at":"2026-12-17T00:30:00Z"}' ;;
    "api repos/$REPO/actions/runs/5") echo '{"status":"in_progress","run_attempt":2,"run_started_at":"2026-12-17T01:30:00Z"}' ;;
    "api repos/$REPO/actions/runs/"*) echo '{"run_attempt":1,"status":"queued"}' ;;
    "api -X POST repos/$REPO/actions/runs/"*"/cancel")
      local id=${4%/cancel}
      echo "cancel ${id##*/}" >>"$log" ;;
    "run watch "*)
      echo "watch $3" >>"$log"
      if [[ $reopen == yes ]]; then touch "$GATE_SCRATCH/reopened"; fi ;;
    *"/actions/caches?ref=refs/pull/53/merge&"*) echo 7 ;;
    "api -X DELETE repos/$REPO/actions/caches/7") echo "delete 7" >>"$log" ;;
    *) gate_fail "unexpected gh call: $*" ;;
  esac
}

for reopen in no yes; do
  : >"$log"
  # shellcheck disable=SC1091
  (source "$GATE_SCRATCH/cleanup.sh")
  expected=$'cancel 1\nwatch 1'
  if [[ $reopen == no ]]; then
    expected+=$'\ncancel 3\nwatch 3\ncancel 6\nwatch 6\ndelete 7'
  fi
  [[ $(cat "$log") == "$expected" ]] || gate_fail "unexpected cleanup (reopen=$reopen): $(cat "$log")"
done
