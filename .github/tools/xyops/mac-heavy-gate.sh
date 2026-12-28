#!/bin/bash
# Reserve the Mac against the legacy TraceDecay listener and T3 iOS start hook.
set -eo pipefail
ci="$HOME/ci-heavy"
[[ -f $ci/xyops-heavy-ready ]] || { echo "GitHub heavy CI handoff is not configured" >&2; exit 2; }
# Print the share of the usual duration that has passed, as xyOps expects it. bridge.py
# supplies `data_expected`. This process becomes the job, so its ID lasts until the job ends.
if [[ ${1:-} != --reserved && ${data_expected:-} =~ ^[1-9][0-9]*$ ]]; then
  (
    shown=0
    while kill -0 $$ 2>/dev/null; do
      percent=$((100 * SECONDS / data_expected))
      ((percent <= 95)) || percent=95
      if ((percent > shown)); then echo "$percent%"; shown=$percent; fi
      sleep 1
    done
  ) &
fi
# The dedicated canary worker has no GitHub listener or simulator. It
# uses its own local lock so the two Macs never serialize each other.
if [[ -f $ci/canary-only ]]; then
  [[ ${1:-} == /usr/bin/sudo && ${5:-} == /usr/local/libexec/xyops-mac-job &&
     ${6:-} == tdmac ]] || { echo "Only TraceDecay canaries run here" >&2; exit 2; }
  exec /usr/bin/lockf -k -t 7200 "$ci/xyops.lock" "$@"
fi
. "$ci/heavy.sh"

if [[ ${1:-} != --reserved ]]; then
  # A superseded commit must not hold the slot while it waits. The launcher checks again when its turn comes.
  if [[ -n ${head_ref:-} ]]; then
    repo=tracedecay
    [[ " $* " != *" t3ios "* ]] || repo=t3code
    if head=$(GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote \
      "https://github.com/ScriptedAlchemy/$repo.git" "refs/heads/$head_ref") && [[ ${head%%$'\t'*} != "${ref:-}" ]]; then
      echo "The queued commit is no longer the pull request branch head" >&2
      exit 2
    fi
  fi
  # Take turns with GitHub's iOS job. It cannot start while queued xyOps jobs keep the lock.
  waited=$SECONDS
  while [[ $(last) != ios ]] && ios_waits && (( SECONDS - waited < LONGEST_WAIT )); do sleep 2; done
  exec /usr/bin/lockf -k -t "$LONGEST_WAIT" "$HEAVY/xyops.lock" /bin/bash "$0" --reserved "$@"
fi
shift
echo xyops > "$HEAVY/last"

# Wait for the TraceDecay listener itself to go away so it cannot admit more work.
td_listening() {
  pgrep -f '^/Users/Apple/tracedecay-mac-runner/runner/bin[^ ]*/Runner.Listener( |$)' >/dev/null
}
echo "Reserved the MacBook Pro heavy CI slot; draining legacy jobs"
start=$SECONDS
while td_listening || td_busy || ios_runs; do
  if (( SECONDS - start >= LONGEST_WAIT )); then
    echo "The legacy GitHub jobs did not finish before the Mac lease deadline" >&2
    exit 1
  fi
  sleep 2
done
exec "$@"
