#!/bin/sh
# A monitor sample helps xyOps pick a Mac. The lock still decides at launch.
set -eu
gate="$HOME/ci-heavy"
if [ -x /usr/local/libexec/xyops-mac-job ] &&
   [ -x "$gate/mac-heavy-gate.sh" ] &&
   [ -f "$gate/xyops-heavy-ready" ] &&
   [ "$(df -k /System/Volumes/Data | awk 'END { print $4 }')" -ge 31457280 ] &&
   /usr/bin/lockf -ks -t 0 "$gate/xyops.lock" /usr/bin/true; then
  echo 1
else
  echo 0
fi
