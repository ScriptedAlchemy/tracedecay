# Roll out the fleet clean-up

Follow these steps in order. Each has a check before it, a check after it and a way back. The
[README](README.md) explains the rules and the limits. Nothing here needs T3 Code.

**Files that a clean-up deleted do not come back.** They are copies of checkouts, packages and caches, and
the next job fetches what it needs. A rollback stops the new code. It does not restore files.

## What is live without these steps

Merging to master is a small deployment, because these job scripts are read from master at each run:

| Script | Read by | Effect from the next run |
| --- | --- | --- |
| `linux-ci.sh` | `tdlinuxci` on ubuntu-main | Deletes `/tmp/tdlinuxci.*` of `xyops-worker` older than 12 hours. Runs `fleet-models.py` if the tested checkout has it |
| `td-pr-checks.sh` | The path-filtered checks on ubuntu-main | Deletes folders in `~xyops-worker/pr-checks` older than 12 hours |
| `tracedecay-mac.sh` | `tdmac` on the MacBook | Creates and touches its cache folders. Drops Bazel's own limit for the disk cache, which `--batch` never applied |

The hosted workflow `ci.yml` runs `fleet-models.py` too. A revert on master takes all of this back.

The worker, the client, the bridge, both schedules, the alert and the `fseventsd` daemon stay as they are
until someone does the steps below. No merge changes them.

## Old and new jobs side by side

The queue does not need to be drained, and no step needs a quiet machine.

- Each job holds the lock in its workspace until it ends, in the old script and in the new one. Each takes
  it while it holds `workspace.lock`. A new clean-up therefore sees the workspaces of old jobs as in use.
- The package store and the downloads have no lock of their own. The new clean-up removes the current ones
  only while no workspace at all is in use. That covers jobs of the old script.
- Old jobs still skip their clean-up if another one runs. The next new clean-up finishes their work.
- Old and new files fit together. The new script adds `branches` in a workspace, and `sizes.json` and
  `closed.json` in the fleet folder. The old script ignores them.

Revision `064c20520d` and earlier ones of this branch were **not** safe in this way. Do not deploy them.
`test_a_full_disk_takes_workspaces_first_then_what_all_jobs_share` covers the rule.

One order matters: the bridge comes after the event. The old script does not know the field `clean`. Each such
job would fail, and the bridge would send it again every five minutes.

**To pause new fleet jobs anyway**, turn off *Enabled* on the event `fleetrun` in xyOps. The documentation of xyOps says that
a disabled event refuses to run. It does not say what happens to jobs that already wait, so look at them. Tell the
people who use `fleet` first: their instructions say to run suites locally if it fails, and that overloads the Mac Studio.

## Before you start

Run everything from a checkout of TraceDecay's master that contains this file, on the Mac Studio as
`zackjackson`:

```sh
cd .github/tools/xyops
scratch=$(git rev-parse --show-toplevel)/target/fleet-rollout; mkdir -p "$scratch"   # Git ignores it.
mac() { ssh -o BatchMode=yes macbook-pro "$@"; }                            # Account Apple
linux() { ssh -o BatchMode=yes -o IdentityAgent=none ubuntu-main "$@"; }    # Account zack, with sudo
cat > "$scratch/fleet-state.py" <<'E'
import fcntl, os, shutil
r = os.path.expanduser("~/.cache/xyops-fleet/")
used = []
for name in os.listdir(r + "workspaces"):
    with open(r + "workspaces/" + name + "/lock", "a") as f:
        try: fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError: used.append(name[-8:])
print({d: len(os.listdir(r + d)) for d in ("workspaces", "retired", "tmp", "pnpm-stores")}, "in use:", used,
      shutil.disk_usage(r).free >> 30, "GiB free")
E
mac_state() { python3 -c 'import json, sys; print(json.dumps({"env": {}, "script": open(sys.argv[1]).read()}))' "$scratch/fleet-state.py" |
  mac 'sudo -nH -u xyops-ci /usr/local/libexec/xyops-mac-fleet'; }
linux_state() { linux 'sudo -n -u xyops-worker python3 -' < "$scratch/fleet-state.py"; }
mac_state; linux_state
```

Write both lines down. They are the figures before the rollout. The two functions delete nothing. They test each
workspace lock for a moment, so a job that starts just then may take a new workspace instead of a warm one.

Steps 3 and 8 need an xyOps API key that may edit events, and create plugins, monitors and alerts. Put it in
`XYOPS_ADMIN_KEY`. Step 9 needs the administrator password of the MacBook.

## 1. First clean-up on the MacBook, by hand

- **Runs on:** the MacBook, as `Apple`. The script switches to `xyops-ci` by itself.
- **Before:** `mac_state` answers. Jobs may run.
- **Do:**

  ```sh
  mac 'mkdir -p ~/.local/share/xyops-fleet'
  scp -o BatchMode=yes fleet-worker.py macbook-pro:.local/share/xyops-fleet/fleet-worker.py
  mac 'data_clean= /usr/bin/python3 ~/.local/share/xyops-fleet/fleet-worker.py'
  ```

- **After:** it prints a `before` and an `after` line. `after` shows `0 retired` and no less free space.
  `mac_state` still lists each workspace that was in use and whose job still runs. Expect `bazel-disk` in
  `~xyops-ci/cache/tracedecay` to go if no pull request job runs: it has 12 GiB and the limit is 8.
- **Back:** `mac 'rm -r ~/.local/share/xyops-fleet'`

## 2. First clean-up on ubuntu-main, by hand

- **Runs on:** ubuntu-main, as `xyops-worker` through `sudo` of `zack`.
- **Before:** `linux_state` answers. The first run counts every workspace, so it can take several minutes on a busy machine.
- **Do:**

  ```sh
  linux 'sudo install -d -o xyops-worker -g xyops-worker /var/lib/xyops-worker/.local/share/xyops-fleet &&
    sudo install -o xyops-worker -g xyops-worker -m 755 /dev/stdin /var/lib/xyops-worker/.local/share/xyops-fleet/fleet-worker.py' < fleet-worker.py
  linux 'sudo -n -u xyops-worker env HOME=/var/lib/xyops-worker data_clean= nice python3 /var/lib/xyops-worker/.local/share/xyops-fleet/fleet-worker.py'
  ```

- **After:** as in step 1. At most four workspaces stay for each repository, apart from those in use.
- **Back:** `linux 'sudo rm -r /var/lib/xyops-worker/.local/share/xyops-fleet'`

## 3. The worker: the event `fleetrun`

This reaches the MacBook, ubuntu-main and mini-linux at once. Jobs that run keep the old script.

- **Runs on:** the Mac Studio, against the xyOps API.
- **Before:** the event has revision **31**. Its script must be the one of master `85349da573`, with the SHA-256
  `6bff9e895317375b87d886645428d53437e31b87ba3ea4a4a039b1108f8a2cd3`. Steps 1 and 2 went well. If the
  revision is another one, find out what changed before you go on.
- **Do:** put both expressions into files, then set the event.

  ```sh
  git show 85349da573:.github/tools/xyops/fleet-worker.py > "$scratch/fleet-worker.old.py"
  shasum -a 256 "$scratch/fleet-worker.old.py"
  printf '%s\n' "info.monitors.cpu_usage < 100 && info.memory.available >= 8589934592 && (info.platform != 'linux' || id == 'smy6tmeqgb9ncsr2' || (info.monitors.ci_headroom >= 8589934592 && info.monitors.ci_pressure < 20))" > "$scratch/expression.new"
  printf '%s\n' "info.monitors.cpu_usage < 100 && info.memory.available >= 8589934592 && (info.platform != 'linux' || id == 'smy6tmeqgb9ncsr2' || (info.monitors.ci_headroom >= 8589934592 && info.monitors.ci_pressure < 20)) && (info.platform != 'darwin' || info.monitors.mac_data_free >= 42949672960)" > "$scratch/expression.old"
  python3 set-fleetrun-event.py 31 fleet-worker.py "$scratch/expression.new"
  ```

  Without an API key, an administrator can paste both into the event in xyOps instead.
- **After:** it prints the new revision, and `none` for other fields. Then run one job that passes and one that fails on
  each worker, with `mac_state` or `linux_state` before and a minute after each:

  ```sh
  cd "$(git rev-parse --show-toplevel)"
  for worker in mac linux mini-linux; do
    fleet --on $worker --no-setup -- true; echo "expected 0, got $?"
    fleet --on $worker --no-setup -- false; echo "expected 1, got $?"
  done
  cd .github/tools/xyops
  ```

  `retired` must be 0 again within a few minutes. This also shows that the clean-up which a job starts in the background
  outlives its job. No machine has shown that yet.
- **Back:** use the revision that the command printed.

  ```sh
  python3 set-fleetrun-event.py NEW_REVISION "$scratch/fleet-worker.old.py" "$scratch/expression.old"
  ```

  If step 6 is done, go back on it first.

## 4. The schedule on the MacBook

- **Runs on:** the MacBook, as `Apple`, without administrator rights.
- **Before:** step 1 is done, and `~/.local/share/xyops-fleet/fleet-worker.py` has the same SHA-256 as the file here.
- **Do:**

  ```sh
  scp -o BatchMode=yes com.scriptedalchemy.xyops-fleet-clean.plist macbook-pro:Library/LaunchAgents/
  mac 'launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.scriptedalchemy.xyops-fleet-clean.plist'
  ```

- **After:** `mac 'sleep 20; cat ~/Library/Logs/xyops-fleet-clean.log; launchctl list | grep fleet-clean'` shows
  a `before` and an `after` line and the exit status 0. Look again after six minutes. The times must have changed.
- **Back:** `mac 'launchctl bootout gui/$(id -u)/com.scriptedalchemy.xyops-fleet-clean; rm ~/Library/LaunchAgents/com.scriptedalchemy.xyops-fleet-clean.plist'`

## 5. The schedule on ubuntu-main

- **Runs on:** ubuntu-main, as `zack` with `sudo`.
- **Before:** step 2 is done, and the script there is the same as the file here.
- **Do:**

  ```sh
  for unit in service timer; do
    linux "sudo install -m 644 /dev/stdin /etc/systemd/system/xyops-fleet-clean.$unit" < xyops-fleet-clean.$unit
  done
  linux 'sudo systemd-analyze verify /etc/systemd/system/xyops-fleet-clean.timer && sudo systemctl daemon-reload &&
    sudo systemctl enable --now xyops-fleet-clean.timer && sudo systemctl start xyops-fleet-clean.service'
  ```

- **After:** `linux 'systemctl list-timers xyops-fleet-clean.timer; journalctl -u xyops-fleet-clean -n 5 --no-pager'`
  shows the next run and the two lines.
- **Back:** `linux 'sudo systemctl disable --now xyops-fleet-clean.timer; sudo rm /etc/systemd/system/xyops-fleet-clean.*; sudo systemctl daemon-reload'`

mini-linux has no scheduler. It cleans up after its jobs and when the bridge writes to it.

## 6. The bridge

- **Runs on:** the Mac Studio, as `zackjackson`.
- **Before:** step 3 is done and its jobs passed. The installed `bridge.py` is the one of commit `b023d44752`:
  `git hash-object ~/.config/xyops/bridge.py` prints `b3fe38455398d697e268bc39c6622c25c3b52f37`. It is four commits behind
  master. Read `git diff b023d44752 HEAD -- bridge.py` first. The newer path filters can start checks for open
  pull requests that the old ones left out.
- **Do:**

  ```sh
  cp bridge.py mac-workspaces.py ~/.config/xyops/
  launchctl kickstart -k gui/$(id -u)/com.scriptedalchemy.xyops-bridge
  ```

- **After:** `tail -20 ~/.config/xyops/bridge.log` shows no error. Within five minutes xyOps lists a job
  `fleet clean-up` on each of the three workers, and it passes. No second one follows until another pull request closes.
- **Back:** `git show b023d44752:./bridge.py > ~/.config/xyops/bridge.py`, then the same `kickstart`.

## 7. The client

- **Runs on:** the Mac Studio, as `zackjackson`.
- **Before:** `git show 85349da573:./fleet | cmp - ~/.local/bin/fleet` prints nothing.
- **Do:** `install -m 755 fleet ~/.local/bin/fleet`
- **After:** `fleet --no-setup -- true` passes.
- **Back:** `git show 85349da573:./fleet > "$scratch/fleet.old" && install -m 755 "$scratch/fleet.old" ~/.local/bin/fleet`

Until then a portable command can reach a MacBook that is short of space. It then ends with the numbers instead of using Linux.

Now check that a pull request job passes after its cache was removed. Name a finished `tdmac` job whose pull request
still points at the same commit: `touch ~/.config/xyops/retry/JOB_ID`. It must pass.

## 8. The swap monitors and the alert

- **Runs on:** the Mac Studio, against the xyOps API. From here on the alert can stop new jobs on the MacBook.
- **Before:** `mac 'sh -s' < mac-memory.sh` prints one JSON object, and its `swap` is below 17179869184.
- **Do:** `python3 create-mac-swap-alert.py`
- **After:** every line ends with `ok`. Two minutes later the MacBook shows a value for `mac_swap_used` in xyOps, and the alert is not active.
- **Back:** `python3 create-mac-swap-alert.py --remove`

## 9. Restarting `fseventsd`

This program runs as root. Install it only after its review.

- **Runs on:** the MacBook, as an administrator.
- **Before:** `bash -n xyops-restart-fseventsd` passes. Copy the program and its plist to the MacBook with `scp`.
- **Do:** run the block in the README that begins with `sudo install … xyops-restart-fseventsd`. Install the program first,
  then the sudoers entry, then the daemon.
- **After:** `sudo -n /usr/local/libexec/xyops-restart-fseventsd; echo $?` as `Apple` prints only `0` while swap is low.
  `sudo launchctl list | grep fseventsd` shows the daemon with the exit status 0.
- **Back:**

  ```sh
  sudo launchctl bootout system/com.scriptedalchemy.xyops-restart-fseventsd
  sudo rm /Library/LaunchDaemons/com.scriptedalchemy.xyops-restart-fseventsd.plist \
    /etc/sudoers.d/xyops_fseventsd /usr/local/libexec/xyops-restart-fseventsd
  ```

## 10. Afterwards

Run `mac_state` and `linux_state` again and compare them with the first lines. Look once more the next day: `retired`
is 0 while no clean-up runs, and the MacBook has at least 40 GiB free. If it has less, the last line of
`~/Library/Logs/xyops-fleet-clean.log` there says what fills the disk.

Delete the folder `$scratch`. Delete this runbook
once all three workers run the new script.
