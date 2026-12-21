#!/usr/bin/env bash
# Run one queued check on this pool member.
#
# The check gets private mount and PID namespaces, so whatever it leaves running ends with it.
# Each slot keeps its checkout, home and Bazel outputs on the guest's ext4 work disk between
# checks, which lets the next pull request rebuild only what its changes reach.
set -euo pipefail
work_disks() {
    local serial
    for serial in /sys/block/vd*/serial; do
        if [[ -r $serial && $(cat "$serial") == fabric-work ]]; then echo "${serial%/serial}"; fi
    done
}
if [[ ${1:-} == --probe ]]; then
    # What this member's guest really has: its boot, CPUs, MemTotal in KiB and work disk in bytes.
    disk=0
    for device in $(work_disks); do disk=$(( $(cat "$device/size") * 512 )); done
    printf '%s %s %s %s\n' "$(cat /proc/sys/kernel/random/boot_id)" "$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc)" \
        "$(awk '$1 == "MemTotal:" && $3 == "kB" {print $2}' /proc/meminfo)" "$disk"
    exit
fi
if [[ ${1:-} != --inside ]]; then
    unset FABRIC_SPAN_TARGET
    export FABRIC_SPAN=local
    exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc bash "$0" --inside "$@"
fi
shift
key=$1 slot=$2 minutes=$3
shift 3

# The queue's shared files stay at /srv after this check takes a private /tmp.
mount --bind "$PWD" /srv
out=/srv/out
phase=setup
rc=
log=
report() {
    local code=$?
    [[ -n $rc ]] || rc=$code
    if [[ -n $log ]]; then cp "$log" "$out/$key.log" || true; fi
    if [[ -s ${least:-} ]]; then printf 'least_available_kib=%s\n' "$(cat "$least")" >> "$out/$key.guest"; fi
    printf '%s %s\n' "$rc" "$phase" > "$out/$key.exit"
}
trap report EXIT

mapfile -t work_disk < <(work_disks)
if [[ ${#work_disk[@]} != 1 ]]; then
    echo 'Expected one Fabric guest work disk' >&2
    exit 1
fi
mount -t ext4 -o nodev,nosuid "/dev/${work_disk[0]##*/}" /mnt
root=/mnt/ci
work=$root/$slot
mkdir -p "$work/home" "$work/bazel"
log=$work/log
exec > "$log" 2>&1
boot=$(cat /proc/sys/kernel/random/boot_id)
echo "Guest $boot slot $slot for $key"
printf 'boot=%s\ncpus=%s\nmemtotal_kib=%s\n' "$boot" "$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc)" \
    "$(awk '$1 == "MemTotal:" && $3 == "kB" {print $2}' /proc/meminfo)" > "$out/$key.guest"
# The guest's smallest MemAvailable while this check ran. Every check on the guest shares it, so it
# bounds what they used together, which is what decides how many a guest of this size can take.
least=$out/$key.least
(
    while sleep 30; do
        tail -c 4096 "$log" | tr '\r' '\n' | awk 'NF {line = $0} END {print line}' > "$out/$key.now.new" &&
            mv -f "$out/$key.now.new" "$out/$key.now"
        awk -v seen="$(cat "$least" 2>/dev/null)" '$1 == "MemAvailable:" && $3 == "kB" {
            print (seen == "" || $2 < seen) ? $2 : seen }' /proc/meminfo > "$least.new" &&
            mv -f "$least.new" "$least"
    done
) &

(
    flock 9
    if [[ ! -d $root/history ]]; then
        rm -rf "$root/history.new"
        mkdir "$root/history.new"
        tar --no-same-owner --blocking-factor=256 -xf /srv/history.tar -C "$root/history.new"
        mv "$root/history.new/history" "$root/history"
        rmdir "$root/history.new"
    fi
) 9> "$root/history.lock"

free_space() { df --output=size,avail -B1 /mnt | tail -n 1; }
read -r size avail < <(free_space)
if (( avail * 10 < size * 3 )); then
    echo "$((avail >> 30)) of $((size >> 30)) GiB free: dropping this slot's Bazel outputs"
    rm -rf "$work/bazel"
    mkdir "$work/bazel"
fi

export HOME=$work/home TMPDIR=/tmp POOL_SLOT=$work
rm -rf "$work/tmp"
mkdir -m 1777 "$work/tmp"
mount --bind "$work/tmp" /tmp
# A Span member's /tmp is already a mount, so the bind stacks above it and findmnt lists both.
tmp_type=$(findmnt -no FSTYPE -T /tmp | tail -n 1)
if [[ $tmp_type != ext4 ]]; then
    echo "The check's /tmp is on $tmp_type, not the work disk" >&2
    exit 1
fi
for cache in bazel-repo-cache pnpm-store; do
    if [[ -d /opt/$cache ]]; then
        mkdir -p "$HOME/$cache" "$work/$cache-upper" "$work/$cache-work"
        mount -t overlay overlay -o "lowerdir=/opt/$cache,upperdir=$work/$cache-upper,workdir=$work/$cache-work" "$HOME/$cache"
    fi
done
if [[ ! -d $work/src/.git ]]; then
    rm -rf "$work/src"
    mkdir "$work/src"
    cp -a "$root/history" "$work/src/.git"
    git --git-dir="$work/src/.git" config core.bare false
fi
cd "$work/src"

phase=check
rc=0
timeout --kill-after=30s "${minutes}m" bash -eo pipefail "/srv/checks/$key" "$@" || rc=$?
if [[ $rc != 0 ]]; then
    # This guest and its Bazel output base go when the check ends, so copy out what the failure said.
    # Without it a failing check reports only a count, and has to be run again to learn anything.
    while IFS= read -r target; do
        path=${target#//}
        path=bazel-testlogs/${path%%:*}/${target##*:}/test.log
        [[ -r $path ]] || continue
        printf '\n+++ %s\n' "$target"
        tail -c 20000 "$path"
    done < <(sed -n 's|^\(//[^ ]*\)  *FAILED.*|\1|p' "$log" | sort -u | head -20)
fi
df -h /mnt | tail -n 1
read -r size avail < <(free_space)
if [[ $rc != 0 ]] && { (( avail < 1 << 30 )) ||
        { (( avail * 100 < size * 15 )) && grep -q 'No space left on device' "$log"; }; }; then
    # A full disk says nothing about the pull request. A test may print that message with room to spare.
    phase=disk
    rm -rf "$work/bazel"
fi
