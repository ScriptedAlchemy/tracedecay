#!/usr/bin/env bash
# Run one queued check in whichever guest this script was started in.
#
# The queue names no machine. A Span picks the guest when this script is exec'd, so the script
# finds its own place to work: it names the slots this guest's CPUs, RAM and work disk hold,
# claims a free one and keeps its lock until it exits. A slot keeps its checkout, home and Bazel
# outputs on the guest's ext4 work disk between checks, which lets the next pull request rebuild
# only what its changes reach.
#
# The check gets private mount and PID namespaces, so whatever it leaves running ends with it.
# stdout carries the check's log. stderr carries name=value lines about the guest and the verdict.
# Neither touches a Span's shared storage. Only the history archive is read from there, once a guest.
set -euo pipefail

# Name the checks a guest of this size runs at once: any check on main*, gates or the dashboard
# on mid*, the Python harness on side*.
slots() {
    local cpus=$1 memory=$(( $2 >> 10 )) disk=$3 build_cpus=$4 build_mib=$5 light_cpus=$6 light_mib=$7 slot_disk=$8 heavy_disk=$9
    local mains mids names=() i
    least() { local n=$1; shift; for i; do (( n <= i )) || n=$i; done; echo "$n"; }
    mains=$(least $(( cpus / build_cpus )) $(( memory / build_mib )) $(( disk / slot_disk )))
    # A guest's MemTotal is a few percent under the RAM it was given, which its kernel keeps.
    (( mains || cpus < build_cpus || memory * 10 < build_mib * 9 )) || mains=1
    (( disk >= heavy_disk )) || mains=0
    mids=$(least $(( (cpus - mains * build_cpus) / light_cpus )) $(( (memory - mains * build_mib) / light_mib )) 2)
    (( mains || mids || cpus < light_cpus || memory * 10 < light_mib * 9 )) || mids=1
    for (( i = 1; i <= mains; i++ )); do names+=("main$i"); done
    for (( i = 1; i <= mids; i++ )); do names+=("mid$i"); done
    names+=(side1 side2)
    echo "${names[@]}"
}
if [[ ${1:-} == --slots ]]; then
    shift
    slots "$@"
    exit
fi
if [[ ${1:-} != --inside ]]; then
    # Span placed this exec. Everything the check starts stays beside it.
    export FABRIC_SPAN=local
    exec env --default-signal=INT,QUIT unshare --mount --propagation private --pid --fork --kill-child --mount-proc \
        bash -c "$BASH_EXECUTION_STRING" "$0" --inside "$@"
fi
shift
key=$1 minutes=$2 kinds=$3 sizing=$4 script=$5
shift 5
check=${key#*-}
history=${FABRIC_POOL_ROOT:-/tmp/pool}/history.tar

exec 3>&2 4>&1
phase=setup
rc=
tee_pid=
least=
report() {
    local code=$?
    [[ -n $rc ]] || rc=$code
    exec >&4 2>&3
    if [[ -n $tee_pid ]]; then
        # Whatever the check left running holds the log open, so it ends before the log does.
        for pid in /proc/[0-9]*; do
            [[ ${pid##*/} == 1 || ${pid##*/} == "$$" || ${pid##*/} == "$tee_pid" ]] || kill -KILL "${pid##*/}" 2> /dev/null || true
        done
        wait "$tee_pid" || true
    fi
    if [[ -s $least ]]; then echo "least_available_kib=$(cat "$least")" >&3; fi
    echo "exit=$rc" >&3
    echo "phase=$phase" >&3
}
trap report EXIT

work_disk=()
for serial in /sys/block/vd*/serial; do
    if [[ -r $serial && $(cat "$serial") == fabric-work ]]; then work_disk+=("${serial%/serial}"); fi
done
if [[ ${#work_disk[@]} != 1 ]]; then
    echo 'Expected one Fabric guest work disk'
    exit 1
fi
mount -t ext4 -o nodev,nosuid "/dev/${work_disk[0]##*/}" /mnt
root=/mnt/ci
mkdir -p "$root"
cpus=$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc)
memory=$(awk '$1 == "MemTotal:" && $3 == "kB" {print $2}' /proc/meminfo)
disk=$(( $(cat "${work_disk[0]}/size") * 512 ))
# shellcheck disable=SC2086
read -ra names <<< "$(slots "$cpus" "$memory" "$disk" $sizing)"
printf 'boot=%s\ncpus=%s\nmemtotal_kib=%s\ndisk_bytes=%s\nslots=%s\n' "$(cat /proc/sys/kernel/random/boot_id)" \
    "$cpus" "$memory" "$disk" "$(IFS=,; echo "${names[*]}")" >&3

# This check's slots, best first: one that ran it before has its Bazel outputs, and an unused one has room.
mine=()
for kind in $kinds; do
    for want in ran unused any; do
        for name in "${names[@]}"; do
            [[ $name == "$kind"[0-9]* && " ${mine[*]} " != *" $name "* ]] || continue
            case $want in
                ran) [[ -e $root/$name/ran/$check ]] || continue ;;
                unused) [[ ! -d $root/$name/ran ]] || continue ;;
            esac
            mine+=("$name")
        done
    done
done
if [[ ${#mine[@]} == 0 ]]; then
    echo "This guest has $cpus CPUs, $((memory >> 20)) GiB RAM and a $((disk >> 30)) GiB work disk, too little for $check"
    phase=unfit
    exit 1
fi
# A guest already running all it holds makes this check wait, so no guest takes more than its memory fits.
slot=
while [[ -z $slot ]]; do
    for name in "${mine[@]}"; do
        exec 8> "$root/$name.lock"
        if flock -n 8; then
            slot=$name
            break
        fi
    done
    if [[ -z $slot ]]; then
        if (( SECONDS >= 60 )); then
            # Span may place the next attempt on a guest with room.
            echo "Every slot this guest has for $check stayed busy for a minute"
            phase=busy
            exit 1
        fi
        sleep 5
    fi
done
work=$root/$slot
warm=0
[[ ! -e $work/ran/$check ]] || warm=1
printf 'slot=%s\nwarm=%s\nwaited=%s\n' "$slot" "$warm" "$SECONDS" >&3
mkdir -p "$work/home" "$work/bazel" "$work/ran"
log=$work/log
exec > >(tee "$log" >&4) 2>&1
tee_pid=$!
echo "Guest $(cat /proc/sys/kernel/random/boot_id) slot $slot for $key"
# The guest's smallest MemAvailable while this check ran. Every check on the guest shares it, so it
# bounds what they used together, which is what decides how many a guest of this size can take.
least=$work/least
rm -f "$least"
(
    while sleep 30; do
        awk -v seen="$(cat "$least" 2>/dev/null)" '$1 == "MemAvailable:" && $3 == "kB" {
            print (seen == "" || $2 < seen) ? $2 : seen }' /proc/meminfo > "$least.new" &&
            mv -f "$least.new" "$least"
    done
) > /dev/null 2>&1 &

unpack() {
    [[ ! -d $root/history ]] || return 0
    rm -rf "$root/history.new" && mkdir "$root/history.new" &&
        tar --no-same-owner --blocking-factor=256 -xf "$history" -C "$root/history.new" &&
        mv "$root/history.new/history" "$root/history" && rmdir "$root/history.new"
}
if ! ( flock 9 && unpack ) 9> "$root/history.lock"; then
    # The archive is all a guest reads from a Span's shared storage, and it can fail under the whole Span.
    head -c 1 "$history" > /dev/null 2>&1 || phase=storage
    exit 1
fi

free_space() { df --output=size,avail -B1 /mnt | tail -n 1; }
read -r size avail < <(free_space)
if (( avail * 10 < size * 3 )); then
    echo "$((avail >> 30)) of $((size >> 30)) GiB free: dropping this slot's Bazel outputs"
    rm -rf "$work/bazel" "$work/ran"
    mkdir "$work/bazel" "$work/ran"
fi

export HOME=$work/home TMPDIR=/tmp POOL_SLOT=$work
rm -rf "$work/tmp"
mkdir -m 1777 "$work/tmp"
mount --bind "$work/tmp" /tmp
# A Span member's /tmp is already a mount, so the bind stacks above it and findmnt lists both.
tmp_type=$(findmnt -no FSTYPE -T /tmp | tail -n 1)
if [[ $tmp_type != ext4 ]]; then
    echo "The check's /tmp is on $tmp_type, not the work disk"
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
base64 -d <<< "$script" > "$work/check.sh"
touch "$work/ran/$check"

phase=check
rc=0
left=$(( minutes * 60 - SECONDS ))
timeout --kill-after=30s "$(( left > 60 ? left : 60 ))" bash -eo pipefail "$work/check.sh" "$@" 3>&- 4>&- 8>&- || rc=$?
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
    rm -rf "$work/bazel" "$work/ran"
fi
