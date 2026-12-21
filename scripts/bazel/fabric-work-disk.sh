work_disk=()
for serial in /sys/block/vd*/serial; do
    if [[ -r "$serial" && $(cat "$serial") == fabric-work ]]; then
        device=${serial%/serial}
        work_disk+=("/dev/${device##*/}")
    fi
done
if [[ ${#work_disk[@]} != 1 ]]; then
    echo 'Expected one Fabric guest work disk' >&2
    exit 1
fi
disk_root=$(mktemp -d "$HOME/work-disk.XXXXXX")
mount -t ext4 -o nodev,nosuid "${work_disk[0]}" "$disk_root"
private_tmp=$(mktemp -d "$disk_root/ci-tmp.XXXXXX")
chmod 1777 "$private_tmp"
if mountpoint -q /tmp; then umount -l /tmp; fi
mount --bind "$private_tmp" /tmp
# A pool guest can have several mounts at /tmp. Check the directory the job actually sees.
test /tmp -ef "$private_tmp"
umount "$disk_root"
rmdir "$disk_root"
export TMPDIR=/tmp
findmnt -no SOURCE,FSTYPE,TARGET -T /tmp
