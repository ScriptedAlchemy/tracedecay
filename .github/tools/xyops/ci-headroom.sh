#!/bin/sh
# xyOps monitor on the Linux worker. Inactive file pages can be reclaimed.
set -eu
cd /sys/fs/cgroup/system.slice/xyops-worker.service
high=$(cat memory.high)
used=$(cat memory.current)
cold=$(awk '$1 == "inactive_file" {print $2}' memory.stat)
room=$((high - used + cold))
if [ "$room" -gt 0 ]; then echo "$room"; else echo 0; fi
