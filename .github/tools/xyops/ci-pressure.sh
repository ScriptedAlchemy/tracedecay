#!/bin/sh
# xyOps monitor on the Linux worker: percent of recent time in which work waited for the
# disk, or half of it for CPU, as in ci-admit.py. A saturated disk leaves CPUs idle, so
# CPU usage cannot show it.
# The short average reacts to a burst. The long one keeps a pause from ending early.
set -eu
cd "${1:-/proc/pressure}"
# Print nothing without both readings, so that a broken monitor starts no jobs.
awk '
  $1 == "some" {
    seen++
    for (i = 2; i <= 3; i++) {
      split($i, part, "=")
      value = part[2] / (FILENAME == "cpu" ? 2 : 1)
      if (value > most) most = value
    }
  }
  END { if (seen != 2) exit 1; printf "%.2f\n", most }' cpu io
