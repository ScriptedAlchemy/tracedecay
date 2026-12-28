#!/bin/bash
# Set the event's fixed identifier as the argument in its xyOps Shell Script source.
set -euo pipefail
cd /  # xyops-ci cannot read the worker's folder.
command=(/usr/bin/sudo -nH -u xyops-ci /usr/local/libexec/xyops-mac-job
  "${1:?Mac CI event missing}" "${ref:-}" "${merge:-}" "${JOB_ID:?Missing xyOps job ID}" "${head_ref:-}")
if [[ $1 == tdmac || $1 == t3ios ]]; then
  command=(/bin/bash "$HOME/ci-heavy/mac-heavy-gate.sh" "${command[@]}")
fi

# Record workload stdout as log text, including lines that contain JSON.
"${command[@]}" 2>&1 | while IFS= read -r line || [[ -n $line ]]; do printf '  %s\n' "$line"; done
