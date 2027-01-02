#!/bin/sh
# Print the swap in use on a Mac and the size of fseventsd, in bytes, for xyOps monitors.
# Only the footprint shows a leak: resident leaves out compressed memory, and virtual is over 400 GB from the start.
set -eu
pid=$(pgrep -x fseventsd | head -1)
bytes='function bytes(v) { return v * (v ~ /G/ ? 1073741824 : v ~ /M/ ? 1048576 : v ~ /K/ ? 1024 : 1) }'
swap=$(/usr/sbin/sysctl -n vm.swapusage | awk "$bytes"' { printf "%.0f", bytes($6) }')
footprint=$(top -l 1 -pid "$pid" -stats mem | tail -1 | awk "$bytes"' { printf "%.0f", bytes($1) }')
ps -o rss=,vsz= -p "$pid" | awk -v swap="$swap" -v footprint="$footprint" \
  '{ printf "{\"swap\": %s, \"footprint\": %s, \"resident\": %.0f, \"virtual\": %.0f}\n", swap, footprint, $1 * 1024, $2 * 1024 }'
