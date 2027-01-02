# Roll out the fleet clean-up

Follow these steps in order. Each says what must hold before it, what it must show after it, and the way back. The
[README](README.md#clean-up) explains the rules, the limits and **what a clean-up may delete**. Nothing here needs T3 Code.

Each step first saves what it finds installed, whatever that is, and its way back puts exactly that in place. No step
expects a known version. **Files that a clean-up deleted do not come back.**

## What a merge puts live

These job scripts are read from master at each run. A revert on master takes all of it back.

| Script | Runs for | Effect from the next run |
| --- | --- | --- |
| `linux-ci.sh`, `td-pr-checks.sh`, `t3-linux.sh` | ubuntu-main | They mark the folders that they make, and no error in their own clean-up changes a result. They no longer delete by name or age, and remove their own folders with the worker's `delete()`. Instead each starts the clean-up of `fleet-worker.py` in the background. It deletes marked folders that are not ready and that no process uses. Only these scripts make any before step 1. It also removes what cancelled T3 Code jobs left in `~/jobs/t3code-*` three hours ago |
| The same | ubuntu-main | Each Bazel base starts over once, in a new marked folder. The old ones, `~/cache/bazel-bases/POOL-N`, stay until step 3. Do not put step 3 off for long |

The worker, the client, the launchers, the bridge, the schedules, the alert and the daemon change only with the steps below.

## Old and new jobs side by side

The queue need not be drained, and no step needs a quiet machine.

- The new clean-up touches only folders with the fleet's mark. Older scripts never wrote one. So nothing that an old
  job uses can go, and no new job uses what an old job left.
- They share nothing. New workspaces are in `~/.cache/xyops-fleet/checkouts`, and package stores and downloads in `shared`. Old
  jobs look in `workspaces`, `pnpm-stores` and `downloads`.
- After step 1 no job of the old script starts. Those that run end within an hour. Step 3 refuses to mark anything until then.
- After a rollback old jobs start from nothing where step 3 is done. What new jobs left stays, and only the new clean-up limits
  it. So run `ask` with `clean` once more on each worker before you go back on step 1, and go forward again soon.

## The order of the machines

Step 1 reaches all three machines at once, because they share one event. That is safe, because the new worker touches only what it
made itself until someone marks old folders. But it means that a fault shows on all three, and only step 1's way back stops it. So run
the checks of step 1 on **mini-linux first**, and go back at once if one fails. Everything after step 1 goes machine by machine:
**mini-linux, then ubuntu-main, then the MacBook**. Each has a gate. Do not begin the next machine before it holds.

| Gate | What must hold |
| --- | --- |
| mini-linux, in step 3 | Start `fleet --on mini-linux --no-setup -- sleep 300`, and press Ctrl-C after ten seconds. Then `ask $MINI clean` prints a `before` and an `after` line, `0 folders to delete` in the second, no `RecursionError`, and not an error about `data_fleet` |
| ubuntu-main, in step 4 | Cancel one `t3linux` and one `t3forklinux` job during their own clean-up, when their last line of output has come. The folder of the first is gone after the next clean-up. That of the second goes three hours later, because T3 Code's script writes no mark. The timer runs under systemd and does not say `a process hides` each time. After the cancelled `t3linux` job and the next clean-up, `fleet --on ubuntu-main --no-setup -- sh -c 'ls -d /dev/shm/td-tests-* \| wc -l'` counts only folders of running jobs. New ones are inside `/dev/shm/td-sdk-job.*`, so the number only falls |
| MacBook, in step 6 | The times in the scheduled log change every five minutes. Cancel one `tdmac` job. After the next clean-up `~xyops-ci/jobs` is empty and `bazel-disk` is still there. The next `tdmac` uses its caches: it does not say `starts without caches` |

`fleet --on ubuntu-main --no-setup -- ls -A /var/lib/xyops-worker/jobs` and `fleet --on mac --no-setup -- ls -A /Users/xyops-ci/jobs` show the folders.

**Between two steps.** What an order other than this one would break:

- Mark the caches of the MacBook only after its new launcher is in place. The old one ignores marks, so its job would use a cache
  while a clean-up deletes it. Until they are marked, jobs of the new launcher start without caches. That is slow and safe.
- The client follows the worker. Until it does, a job's own folder is `/tmp/fleet-…` without a mark, and the old client still deletes
  folders in `/tmp` whose names look like that after a day, also those that a person made.
- The new bridge follows the new launcher. The old bridge removes folders in `~xyops-ci/jobs` by name. Until then both may remove the same
  folder, which harms neither. But if the old bridge's `rm` is stopped just as you replace it, what is left has no mark. Step 7 looks for that.
- The other steps do not depend on their neighbours.

**What cannot be undone.** Each `delete` that you answer in steps 3 and 5. The folder goes at once, and no way back brings it. `keep` and a line
that stays at `?` delete nothing by themselves. But a folder with `keep` is the fleet's from then on, and goes at the limits in the README. Everything
else in this file has a way back.

## Before you start

Run everything from a checkout of TraceDecay's master that contains this file, on the Mac Studio as `zackjackson`. Steps 1, 3, 5
and 8 need an xyOps API key in `XYOPS_ADMIN_KEY` that may edit and run events, and create plugins, monitors and alerts.
Steps 5 and 9 need the administrator password of the MacBook.

```sh
cd .github/tools/xyops
saved=$(git rev-parse --show-toplevel)/target/fleet-rollout; mkdir -p "$saved"   # Git ignores it.
mac() { ssh -o BatchMode=yes macbook-pro "$@"; }                            # Account Apple
linux() { ssh -o BatchMode=yes -o IdentityAgent=none ubuntu-main "$@"; }    # Account zack, with sudo
# save NAME WHERE FILE: keep a copy of an installed file, or the fact that there is none. It never overwrites a copy.
save() {
  [ ! -e "$saved/$1" ] && [ ! -e "$saved/$1.none" ] || { echo "$1 is saved already"; return; }
  "$2" "if sudo -n cat '$3' 2>/dev/null || cat '$3' 2>/dev/null; then exit 0; fi
    if sudo -n test -e '$3' 2>/dev/null || test -e '$3'; then exit 4; fi; exit 3" > "$saved/$1.new"
  case $? in
    0) mv "$saved/$1.new" "$saved/$1"; shasum -a 256 "$saved/$1" ;;
    3) rm "$saved/$1.new"; touch "$saved/$1.none"; echo "$1: nothing was installed" ;;
    *) rm "$saved/$1.new"; echo "Could not read $3. Stop here"; return 1 ;;
  esac
}
here() { sh -c "$1"; }   # WHERE for the Mac Studio
# ask SERVER NAME [FILE]: run fleetrun with the data field NAME and print its log
ask() {
  api() { curl -fsS -H "X-API-Key: $XYOPS_ADMIN_KEY" "http://100.125.144.4:5522/api/app/$@"; }
  id=$(jq -n --arg server "$1" --arg name "$2" --rawfile text "${3:-/dev/null}" \
    '{id: "fleetrun", targets: [$server], input: {data: {($name): $text}}}' | api run_event/v1 --json @- | jq -r .id)
  until api "get_job/v1?id=$id" | jq -e .job.final >/dev/null; do sleep 2; done
  api "get_job_log/v1?id=$id" --compressed; api "get_job/v1?id=$id" | jq -r '"exit code \(.job.code)"'
}
MAC=smy69j4d5ozw958h LINUX=smy69iw2hnk8rmmo MINI=smy6tmeqgb9ncsr2
```

## 1. The worker: the event `fleetrun`

This reaches the MacBook, ubuntu-main and mini-linux at once. Jobs that run keep the old script.

- **Save:** `revision=$(python3 set-fleetrun-event.py --save "$saved/event")`. This writes the event's `script` and `expression`
  there. Find the version of the script with the next command. If it prints nothing, someone changed the event by hand. Find out what
  for before you go on.

  ```sh
  git log --format=%h origin/master -- fleet-worker.py | while read -r c; do
    git show "$c:./fleet-worker.py" | cmp -s - "$saved/event/script" && echo "$c"; done
  ```
- **Do:** the new expression is the old one without its condition on free space. The worker makes room itself.

  ```sh
  python3 - "$saved/event/expression" > "$saved/expression.new" <<'E'
  import sys
  text, gone = open(sys.argv[1]).read(), " && (info.platform != 'darwin' || info.monitors.mac_data_free >= 42949672960)"
  print(text.replace(gone, "").strip()); print("free space:", "left out" if gone in text else "was not in it", file=sys.stderr)
  E
  python3 set-fleetrun-event.py "$revision" fleet-worker.py "$saved/expression.new"
  ```

  If someone else saves the event meanwhile, this changes nothing. After an error it reads the event again and says
  whether the new worker is live.
- **After:** one job that passes and one that fails on each worker. Then a job must pass on mini-linux right after another
  was killed while a process of it still has a file open in its temporary folder:

  ```sh
  for worker in mini-linux linux mac; do
    fleet --on $worker --no-setup -- true; echo "expected 0, got $?"
    fleet --on $worker --no-setup -- false; echo "expected 1, got $?"
  done
  fleet --on mini-linux --no-setup -- sh -c 'setsid sleep 120 >"$TMPDIR/log" 2>&1 & kill -9 $PPID'; echo "expected a failure, got $?"
  fleet --on mini-linux --no-setup -- true; echo "expected 0, got $?"
  for server in $MINI $LINUX $MAC; do ask $server clean; done
  ```

  Each `after` line must show `0 folders to delete`. This also shows that the clean-up which a job starts in the background
  outlives its job. No machine has shown that yet.
- **Back:** undo steps 7, 6, 5, 4 and 2 first, if they are done. Then, with the revision that the command printed:
  `python3 set-fleetrun-event.py NEW_REVISION "$saved/event/script" "$saved/event/expression"`

## 2. The client

- **Save:** `save fleet here "$HOME/.local/bin/fleet"`
- **Do:** `install -m 755 fleet ~/.local/bin/fleet`. Do it right after step 1. Until then jobs put their downloads into an unmarked folder.

  **A known fault of the old client:** a folder nested more than about 1,000 deep in a job's temporary folder fails every later job that gets that
  workspace, with a `RecursionError` from `shutil.rmtree`. It happened on the MacBook on 2027-01-02. The check is
  `fleet --on mac --no-setup -- sh -c 'echo ok in $TMPDIR'`, and the same with `mini-linux`. The new client does not delete such
  folders, so this step is the cure. Before it, remove `/tmp/fleet-WORKSPACE-*` of that workspace by hand.
- **After:** `fleet --no-setup -- sh -c 'echo $TMPDIR; echo $PLAYWRIGHT_BROWSERS_PATH'` prints `/tmp/xyops-…` and `…/shared/downloads-…/browsers`.
- **Back:** `install -m 755 "$saved/fleet" ~/.local/bin/fleet`

## 3. What older versions left on the two Linux machines: once, and by hand

Nothing deletes folders without the fleet's mark, so the old ones stay until you mark them. Do mini-linux, look at its gate, and then ubuntu-main.
The MacBook follows in step 5.

- **Before:** an hour has passed since step 1.
- **Save:** the list. `for s in MINI LINUX; do ask ${!s} mark > "$saved/$s.list"; done` (in bash). It changes nothing. Each line is
  `? FOLDER  # SIZE, last used DAY`.
- **Do:** copy each list to `$s.request` and read it. Replace `?` with `delete` or `keep`. A line that still has `?` changes nothing.

  | Folder | Answer |
  | --- | --- |
  | `workspaces`, `retired`, `tmp`, `pnpm-stores` and `downloads` in `~/.cache/xyops-fleet` | `delete` |
  | ubuntu-main: `~/cache/bazel-bases/*` | `delete` |
  | `~/jobs/*`, `~/pr-checks/*`, `/dev/shm/td-*`, `/tmp/tdlinuxci.*`, `/tmp/fleet-????????-????????` | `delete` if it is older than a day and you know that a job made it. Other tools use such names too |
  | Anything else | leave `?` |

  Then `ask $MINI mark "$saved/MINI.request" | tee "$saved/MINI.log"`, and the same with `LINUX` once the gate holds. It marks the folders and cleans up. It skips what
  a process uses. Ask again later for those.
- **After:** on each machine

  - each `deleted` line is in the request: `sed -n 's/^deleted //p' "$saved/LINUX.log" | while read -r f; do grep -qxF "delete $f" <(sed 's/  # .*//' "$saved/LINUX.request") || echo "NOT ASKED: $f"; done`.
    A folder that the limits remove is new and marked. Its line names `shared/`, `checkouts/` or a cache that you kept;
  - the workspaces that `before` lists as in use are also in the `after` line, unless their job has ended;
  - the `after` line shows `0 folders to delete`, and under `without the fleet's mark` only places whose folders you left at `?`. The count leaves out
    what a process uses. `/tmp`, `/dev/shm` and the folders in `~/cache` always hold some of other tools. `~/.cache/xyops-fleet`, `~/jobs` and
    `~/pr-checks` must not appear. If one does, a job was killed between making or removing a folder and its mark. Ask with `mark` to see which.
- **Back:** there is none for what it deleted. The next jobs fetch it again. A folder that it only marked becomes unmanaged again
  without its file `.xyops-fleet`.

## 4. The schedule on ubuntu-main

- **Save:** `save linux-worker linux /var/lib/xyops-worker/.local/share/xyops-fleet/fleet-worker.py; for u in service timer; do save linux-$u linux /etc/systemd/system/xyops-fleet-clean.$u; done`
- **Do:**

  ```sh
  linux 'sudo install -d -o xyops-worker -g xyops-worker /var/lib/xyops-worker/.local/share/xyops-fleet &&
    sudo install -o xyops-worker -g xyops-worker -m 755 /dev/stdin /var/lib/xyops-worker/.local/share/xyops-fleet/fleet-worker.py' < fleet-worker.py
  for unit in service timer; do
    linux "sudo install -m 644 /dev/stdin /etc/systemd/system/xyops-fleet-clean.$unit" < xyops-fleet-clean.$unit
  done
  linux 'sudo systemd-analyze verify /etc/systemd/system/xyops-fleet-clean.timer && sudo systemctl daemon-reload &&
    sudo systemctl enable --now xyops-fleet-clean.timer && sudo systemctl start xyops-fleet-clean.service'
  ```
- **After:** `linux 'systemctl list-timers xyops-fleet-clean.timer; journalctl -u xyops-fleet-clean -n 9 --no-pager'`
  shows the next run and both lines. If it says `a process hides what it uses` at each run, that process keeps everything in place. Find it
  with `linux 'sudo -u xyops-worker sh -c "ls -d /proc/[0-9]*/cwd; ls -l /proc/[0-9]*/cwd" 2>&1 | grep denied'` among those of `xyops-worker`.
- **Back:** `linux 'sudo systemctl disable --now xyops-fleet-clean.timer'`, then put the saved files back, or remove those with a `.none`, and run
  `sudo systemctl daemon-reload`. Enable the timer again if there was one.

mini-linux has no scheduler. It cleans up after its jobs and when the bridge writes to it.

## 5. The launcher and the caches on the MacBook

Do both parts one right after the other. Until the second is done, pull request jobs there start without their caches.

- **Before:** the gate of ubuntu-main holds.
- **Save:** `save mac-job mac /usr/local/libexec/xyops-mac-job; save mac-job-worker mac /usr/local/libexec/xyops-fleet-worker`, and the list: `ask $MAC mark > "$saved/MAC.list"`.
- **Do, part 1:** copy `mac-job.sh` and `fleet-worker.py` to the MacBook. There, as an administrator, in the folder with both:

  ```sh
  sudo -v
  if pgrep -fl /usr/local/libexec/xyops-mac-job; then
    echo "A pull request job runs. Nothing was installed. Try again when it has ended"
  else
    sudo install -o root -g wheel -m 755 fleet-worker.py /usr/local/libexec/xyops-fleet-worker &&
      sudo install -o root -g wheel -m 755 mac-job.sh /usr/local/libexec/xyops-mac-job
    pgrep -fl /usr/local/libexec/xyops-mac-job && echo "This job can still have the old launcher. Wait for its end before part 2"
  fi
  ```
- **Do, part 2:** answer the list as in step 3, with these besides, and send it with `ask $MAC mark "$saved/MAC.request" | tee "$saved/MAC.log"`. It skips
  a cache with `a pull request job runs`. Then send it again later.

  | Folder | Answer |
  | --- | --- |
  | `npm` and `pnpm` in `~/cache/t3code`. In `~/cache/tracedecay` also `electron`, `bazelisk`, `bazel-disk`, `bazel-repo`, `playwright` | `keep` |
  | `ios-evidence` and `native-clients-*` in `~/cache/t3code`. T3 Code's script limits them itself | leave `?` |
- **After:** what step 3 asks for, and `bazel-disk` is still there: `fleet --on mac --no-setup -- ls /Users/xyops-ci/cache/tracedecay/bazel-disk`. It has 12 GiB when
  full and its limit is 16. Without it `tdmac` builds everything, and nobody has shown that it then ends in time.
- **Back:** first take the marks off the caches, or the old launcher would use one while a clean-up deletes it:

  ```sh
  for c in tracedecay/{npm,pnpm,electron,bazelisk,bazel-disk,bazel-repo,playwright} t3code/{npm,pnpm}; do
    echo "unmark /Users/xyops-ci/cache/$c"; done > "$saved/unmark.request"
  ask $MAC mark "$saved/unmark.request"
  ```

  Each must answer `unmark FOLDER`. `a pull request job runs` means: again later. `not in the list` means that it has no mark, or that a clean-up is
  deleting it. Ask with `clean`, and look that it is gone. Only then install `$saved/mac-job` as in part 1, with the same check for a running job, and
  `$saved/mac-job-worker`, or remove `xyops-fleet-worker` if there is a `.none`.

## 6. The schedule on the MacBook

- **Save:** `save mac-worker mac /Users/Apple/.local/share/xyops-fleet/fleet-worker.py; save mac-plist mac /Users/Apple/Library/LaunchAgents/com.scriptedalchemy.xyops-fleet-clean.plist`
- **Do:**

  ```sh
  mac 'mkdir -p ~/.local/share/xyops-fleet'
  scp -o BatchMode=yes fleet-worker.py macbook-pro:.local/share/xyops-fleet/fleet-worker.py
  scp -o BatchMode=yes com.scriptedalchemy.xyops-fleet-clean.plist macbook-pro:Library/LaunchAgents/
  mac 'launchctl bootout gui/$(id -u)/com.scriptedalchemy.xyops-fleet-clean 2>/dev/null
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.scriptedalchemy.xyops-fleet-clean.plist'
  ```
- **After:** `mac 'sleep 20; cat ~/Library/Logs/xyops-fleet-clean.log; launchctl list | grep fleet-clean'` shows
  a `before` and an `after` line and the exit status 0. Look again after six minutes. The times must have changed.
- **Back:** `mac 'launchctl bootout gui/$(id -u)/com.scriptedalchemy.xyops-fleet-clean'`. Then copy back each of the two saved files, or
  remove the file if there is a `.none`. If there was a plist, bootstrap it again.

This is a LaunchAgent, so it runs only while `Apple` is logged in. The same holds for the xyOps worker. After a restart no job
starts and nothing of the fleet grows until someone logs in. Then both start by themselves.

## 7. The bridge

- **Before:** steps 1, 5 and 6 are done. The old worker does not know the field `clean`, and would fail each such job. The new bridge no longer
  removes folders in `~xyops-ci/jobs` itself. The marks of step 5 and the schedule of step 6 replace that.
- **Save:** `for f in bridge.py mac-workspaces.py; do save $f here "$HOME/.config/xyops/$f"; done`. Then `diff "$saved/bridge.py" bridge.py` must show only
  what this rollout adds: `closed_branches`, `tell_fleet_worker` and `reclaim_fleet_workspaces` instead of `mac_workspaces`. If it would
  remove anything else, such as `tell_pull_requests`, this checkout is older than what is installed. Update it first.
- **Do:**

  ```sh
  cp bridge.py ~/.config/xyops/ && rm -f ~/.config/xyops/mac-workspaces.py
  launchctl kickstart -k gui/$(id -u)/com.scriptedalchemy.xyops-bridge
  ```
- **After:** `tail -20 ~/.config/xyops/bridge.log` shows no error. Within five minutes xyOps lists a job
  `fleet clean-up` on each of the three workers, and it passes. No second one follows until another pull request closes.
  `fleet --on mac --no-setup -- ls -A /Users/xyops-ci/jobs` lists only folders of running jobs, and did so before you replaced the old bridge. Mark
  anything else there as in step 3.
- **Back:** `cp "$saved/bridge.py" "$saved/mac-workspaces.py" ~/.config/xyops/`, then the same `kickstart`.

## 8. The swap monitors and the alert

- **Save:** nothing. The script creates new entries, and fails where one exists already.
- **Before:** `mac 'sh -s' < mac-memory.sh` prints one JSON object, and its `swap` is below 17179869184. From here on the alert can stop new jobs there.
- **Do:** `python3 create-mac-swap-alert.py`
- **After:** every line ends with `ok`. Otherwise it names what failed. Remove what it did create with `--remove` before you try again. Two
  minutes later the MacBook shows a value for `mac_swap_used`, and the alert is not active.
- **Back:** `python3 create-mac-swap-alert.py --remove`

## 9. Restarting `fseventsd`

This program runs as root. Install it only after its review. It waits for running jobs, and recognizes the scheduled clean-up by
its parent, `~/.local/share/xyops-fleet/fleet-worker.py`. Keep the script at that path.

- **Save:** `save fseventsd mac /usr/local/libexec/xyops-restart-fseventsd; save fseventsd-plist mac /Library/LaunchDaemons/com.scriptedalchemy.xyops-restart-fseventsd.plist`
- **Do:** copy the program and its plist to the MacBook and run the block in the README that begins with `sudo install … xyops-restart-fseventsd`, in its order.
- **After:** `sudo -n /usr/local/libexec/xyops-restart-fseventsd; echo $?` as `Apple` prints only `0` while swap is low.
  `sudo launchctl list | grep fseventsd` shows the daemon with the exit status 0.
- **Back:** install the saved files again. If there were none:

  ```sh
  sudo launchctl bootout system/com.scriptedalchemy.xyops-restart-fseventsd
  sudo rm /Library/LaunchDaemons/com.scriptedalchemy.xyops-restart-fseventsd.plist \
    /etc/sudoers.d/xyops_fseventsd /usr/local/libexec/xyops-restart-fseventsd
  ```

## 10. Afterwards

Run `for s in $MAC $LINUX $MINI; do ask $s clean; done` the next day. Each must show `0 folders to delete` and nothing unmarked in the three places of step 3, and the MacBook
at least 40 GiB free. If it has less, the last line says what fills the disk. Then delete `$saved`, this runbook, and
`mark_old_folders` in the worker.
