#!/usr/bin/env bash
set -euo pipefail
unset FABRIC_SPAN_TARGET
export FABRIC_SPAN=local
key=$1
minutes=$2
shift 2
shared=$PWD
work="${TMPDIR:-/span-local}/$key"
export HOME="$work/home" TMPDIR="$work/tmp"
mkdir -p "$HOME" "$TMPDIR" "$work/src"
exec > "$work/log" 2>&1
trap 'cat "$work/log" > "$shared/$key.log"' EXIT
cd "$work/src"
boot=$(cat /proc/sys/kernel/random/boot_id || true)
echo "Guest $boot for $key"
printf 'boot=%s\ncpus=%s\nmemtotal_kib=%s\n' "$boot" "$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc || true)" \
    "$(awk '$1 == "MemTotal:" && $3 == "kB" {print $2}' /proc/meminfo || true)" > "$shared/$key.guest"
tar --no-same-owner --blocking-factor=256 -xf "$shared/history.tar"
cp "$shared/checks/$key" "$work/check.sh"
rc=0
timeout --kill-after=30s "${minutes}m" unshare --mount --propagation private bash -euc '
    source "$1"
    shift
    writable_cache() {
        mkdir "$HOME/$1" "/tmp/$1-upper" "/tmp/$1-work"
        mount -t overlay overlay -o "lowerdir=/opt/$1,upperdir=/tmp/$1-upper,workdir=/tmp/$1-work" "$HOME/$1"
    }
    if [[ "$0" != *-benchmark-harness ]]; then writable_cache bazel-repo-cache; fi
    if [[ "$0" == *-gates || "$0" == *-dashboard ]]; then writable_cache pnpm-store; fi
    exec bash "$@"
' "$key" "$shared/work-disk" "$work/check.sh" "$@" || rc=$?
df -h . || true
printf '%s\n' "$rc" > "$shared/$key.exit"
