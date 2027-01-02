# Tests on the owner's machines

xyOps runs TraceDecay jobs on private machines, so they do not use GitHub's
shared runner slots. The dashboard is on the tailnet only.

| File | Runs on | Purpose |
| --- | --- | --- |
| `bridge.py` | Mac Studio | Starts and stops jobs, and posts results on GitHub |
| `fleet-worker.py` | Every fleet worker | Runs one `fleet` command, and cleans up the machine |
| `event.sh` | ubuntu-main | The script of the xyOps event `t3linux` |
| `t3-linux.sh` | ubuntu-main | The **Linux tests** of `td-remote-t3-bazel.yml` and shared cache helpers |
| `pr-event.sh` | ubuntu-main | Event source for each path-filtered TraceDecay PR check |
| `td-pr-checks.sh` | ubuntu-main | The test commands for those checks |
| `ci-event.sh` | ubuntu-main | The protected-branch loader for the event `tdlinuxci` |
| `linux-ci.sh` | ubuntu-main | The real TraceDecay run, repository gates, Linux tests, Dashboard, and package qualification |

## What runs

- Each new commit of the owner's own pull requests, merged into its base branch.
  Drafts run too.
- Each push to TraceDecay's master, for **TraceDecay Linux CI** and the full plugin and journey suites
  (**T3 Linux tests**). An event gets this with `every_default_commit`. Without it only the newest commit
  of the main branch runs. A running main-branch job always finishes.

**What blocks a merge.** `plugin/t3/test/journeys/realRun.test.ts` installs the plugin in a running T3, has an
agent edit a file and finds it in the world. `linux-ci.sh` runs it first, on ubuntu-main, and hosted CI runs it
as **Real TraceDecay run**, which the required **Feature gates** needs. Both use
`.github/tools/remote-canary/real-run.sh`. The full suites never block a merge. Their result is on the commit
in master, and a failure is fixed forward. GitHub notifies nobody of a status on a merged commit. So while the
newest finished run on master is red, an event with `tell_pull_requests` also puts **<status> on master** on every
open pull request. It is never required, and it turns green when master passes again.

Add a repository and its main branch to `REPOSITORIES` in `bridge.py`. Add
each event under that repository with its xyOps event ID, GitHub status name
and whether branch protection requires it. Setting `pr_paths` limits an event
to matching PR changes. Use exact paths, a directory followed by `/**`, or a wildcard in the filename.
Keep those entries in sync with the hosted workflow. Event IDs must be
unique. The
bridge tracks jobs separately by event and posts each status to its own
repository. Configure branch protection on GitHub.

A push or close cancels a pull request's older jobs by default. Events with
`cancel_superseded: false` let each run finish before testing a newer
revision of the same pull request. Closing the pull request still cancels them. Pull requests from forks and from other
people run on GitHub's runners.

## Security

`bridge.py` uses the owner's `gh` login on the Mac Studio. That login never
reaches the machines that run tests. The bridge's xyOps key can only run and stop
jobs. Test jobs use an account without administrator rights. The event gets the
job script and its helpers from master before it checks out the PR.

## Operate it

The LaunchAgent `com.scriptedalchemy.xyops-bridge` runs the bridge from
`~/.config/xyops`. Install it there and restart the agent after a change.

```sh
cp .github/tools/xyops/bridge.py ~/.config/xyops/
launchctl kickstart -k gui/$(id -u)/com.scriptedalchemy.xyops-bridge
tail ~/.config/xyops/bridge.log
```

To run another branch by hand, open **T3 Linux tests** in xyOps and enter its name.

The agent's plist must set `PATH` to `/opt/homebrew/bin:/usr/bin:/bin`. Never use the `gh` in
T3 Code's data folder: it belongs to one version of the app, and an update breaks it. To change
the plist, run `launchctl bootout` and `launchctl bootstrap`. `kickstart` keeps the old settings.

## macOS CI

If a cancellation interrupts the exit trap of a job, the [clean-up](#clean-up) of the fleet removes its folder in
`/Users/xyops-ci/jobs` once no process uses it.

`t3mobile` runs T3 Code's mobile static analysis. Fork CI consumes its status
for the owner's affected PRs and main. Configure the event with the MacBook
Pro's exact server target, one job at a time, and the `ref`, `merge`, and
`head_ref` fields. The bridge supplies `head_ref` for PRs so the launcher can
discard a superseded revision before running tests. Use [mac-event.sh](mac-event.sh)
as the Shell Script, inserting `set -- t3mobile` immediately after the shebang.

Install [mac-job.sh](mac-job.sh) as the root-owned executable
`/usr/local/libexec/xyops-mac-job`. The worker account may run that executable
through sudo as the standard, login-disabled `xyops-ci` account. Give that
account a private home and its own primary group. Keep credentials in the
operator account. Install SwiftLint, ktlint, and detekt in Homebrew for the
mobile job. The launcher uses an empty environment and an isolated job home.
Install [fleet-worker.py](fleet-worker.py) beside it as `/usr/local/libexec/xyops-fleet-worker`. The launcher removes its folder with that, and
both must write and read the same mark, so update them together.
The job script comes from T3 Code's main branch, independently of the
commit selected for testing.

`tdmac` runs the native-engine and packaged-T3 canary for the owner's pull
requests that change the paths in `td-remote-t3-bazel.yml`. Use the same fields and
Shell Script with `set -- tdmac`. Target the MacBook by
its exact xyOps ID. Select `monitor:cpu_usage` and require
`info.monitors.mac_canary_ready == 1 && info.monitors.cpu_usage < 100 && info.memory.available >= 17179869184`.
Install [mac-canary-ready.sh](mac-canary-ready.sh) as the Mac group's
`/bin/sh` text monitor plugin. Its integer monitor reads
`commands.mac_canary_ready`. A free local lock and at least 30 GiB of free
disk space are required. Space starts one minute apart for a fresh sample.
Use job amount 9999999 without a shared capacity key, queue depth 50,
six hours of queue wait and three hours of execution time. Keep the GitHub
release and publication paths available for their artifacts.

`t3ios` runs T3 Code's iOS simulator interactions from that repository's
`xyops-ios.sh`. Keep it on the MacBook alone, with `set -- t3ios` and one
simulator job at a time. The MacBook lock also excludes local native canaries.
It runs for the owner's pull requests that have the `t3-ios-ready` label and change
the paths in `native-federation-build.yml`. That workflow's iOS gate sets the label
when someone adds `run-ci` and removes it when it ends. Linux overflow never sets it.

While GitHub still uses the Mac, install [mac-heavy-gate.sh](mac-heavy-gate.sh)
in the worker's `~/ci-heavy`. The gate holds `xyops.lock` with macOS `lockf`.
In the existing `heavy.sh`, make `td_yields` true while that lock is held
and require the lock to be free in both `ios_gate` checks before a GitHub
iOS job starts. The TraceDecay listener must yield by signaling the exact
listener PID it started, after confirming no worker has accepted a job.
Reload the drained TraceDecay listener before creating `xyops-heavy-ready`
in the same directory. A heavy xyOps run refuses to start without that file.

## Provision a TraceDecay PR check

Create a manually triggered Shell Script event in the General category. Use
`pr-event.sh` as its source with `MODE=<check>` set immediately after the
shebang. Declare the `ref` and `merge` text fields with defaults `master` and
an empty string. Target the `linux` group. The script requires the
`ubuntu-main` hostname. Keep log annotation off. The terrain check attaches
its captures and report to the job.

## Schedule commands and Linux jobs by load

Use `monitor:cpu_usage` to choose the least busy eligible worker. Set
server Max Jobs to 0 on ubuntu-main and both Macs. Only ubuntu-main
runs Linux CI. Keep the exclusive Mac simulator and build locks.
Keep the high load average and high job count alerts informational by
turning off `limit_jobs` for both. Keep the low-memory block enabled.

Leave job weights and shared capacity keys off Linux CI events. Set
the event job amount to 9999999. In this version of xyOps the queue
loop requires a positive amount to resume waiting jobs. This value
lets CPU and memory decide when work starts. Keep Max Queue 50 and
six hours of queue wait, except for the 90-second wait on `t3forklinux`.
Give every event a time limit with `"abort": true`. Without it xyOps only notes that
the limit has passed, and a hung job holds its place for hours. Waiting in the queue does not
count. The bridge reports such a job as failed and does not start it again.

Create a Linux monitor plugin named `ci_headroom` using `/bin/sh`, text
output and [ci-headroom.sh](ci-headroom.sh). Create a bytes monitor with
the same ID and source `commands.ci_headroom`. Check that it reports a
value before installing the target expressions. It measures how much
more memory the worker can use before systemd starts throttling it.
The worker has its own memory budget even when the host has free RAM.

Add `ci_pressure` the same way as a float monitor, using
[ci-pressure.sh](ci-pressure.sh). It reports the percentage of recent time in
which work on ubuntu-main waited for CPU or disk. Checkouts and package
installs can saturate the disk while most CPUs are idle. On 2026-12-27 CPU
usage alone admitted 14 to 18 heavy jobs at once. Steps then took two to six
times as long, and 18 of 20 runs failed, mostly on test timeouts. New jobs
wait while the value is 20 or more. CPU counted half on 2026-12-28. The
CPUs were then 90% busy, single test steps took two to three times as long,
and tests ran into their time limits.

xyOps takes one sample a minute, so a good sample admits every waiting job.
Install [ci-admit.py](ci-admit.py) on ubuntu-main to read the load again as
each job starts:

```sh
sudo install -o root -g root -m 755 ci-admit.py /usr/local/bin/ci-admit
```

The TraceDecay events, `fleetrun` and T3 Code's Linux events call it first. It starts one job at a time
in order of arrival, while the last ten seconds of pressure are below 20
and less than 60% of the CPU time is in use. The 128 CPUs are two threads on each
of 64 cores. On 2026-12-28 one task took 0.55 s at 25% and 0.84 to 1.24 s above 85%,
while pressure stayed below 20. `t3-linux.sh` asks again before its test suite. The next
start follows 1 to 6 seconds later, depending on the pressure. A CI
job that has waited 30 minutes starts anyway, and a `fleet` command after 15. The wait counts toward its
time limit.

xyOps shows progress and time remaining only if a job prints a line such as `42%`.
The bridge passes the input data `expected`, the median duration of the event's last ten passing
runs, in seconds. `ci-admit` on ubuntu-main and `mac-heavy-gate.sh` on the Macs then
print the share of that time that has passed. It is an estimate, not a count of
finished tests, and it stays at 95% when a run takes longer. `fleet` commands and
`t3mobile` report none.

| Event | Available host GiB | Worker headroom GiB |
| --- | ---: | ---: |
| `t3forklinux` | 56 | 48 |
| `tdlinuxci`, `t3linux` | 36 | 28 |
| `tdsdkconformance`, `tdupstreamcompat` | 18 | 10 |
| `t3nativebundles` | 16 | 8 |
| Plugin, hermetic, terrain and Blender | 12 | 4 |
| `fleetrun` | 8 | 8 on Linux |

Use this expression for `tdlinuxci` and `t3linux`. Substitute the memory
thresholds above in bytes for other events. Load average includes tasks
waiting on I/O without showing how much time they lose.

```js
info.monitors.cpu_usage < 100 && info.memory.available >= 38654705664 && info.monitors.ci_headroom >= 30064771072 && info.monitors.ci_pressure < 20
```

Use a Mac text monitor plugin called `mac_data_free` running
`df -k /System/Volumes/Data | awk 'END {printf "%.0f\n", $4 * 1024}'`
with a bytes monitor reading `commands.mac_data_free`. While it is below 40 GiB,
the client sends portable commands to Linux. Never put free space into the
expression of `fleetrun`. Jobs then wait for room that only a job would make,
and nobody learns why. The worker makes room or refuses the job. Only the dedicated
WSL worker is exempt from the two Linux worker checks. Set the expression to

```js
info.monitors.cpu_usage < 100 && info.memory.available >= 8589934592 && (info.platform != 'linux' || id == 'smy6tmeqgb9ncsr2' || (info.monitors.ci_headroom >= 8589934592 && info.monitors.ci_pressure < 20))
```

**Swap on the Macs.** macOS keeps swap files on `/System/Volumes/VM`, which shares its space with the
data volume. On 2027-01-01 `fseventsd` on the MacBook had grown to 86 GB, and 60 GiB of swap filled the
disk. No listing of folders shows this. [create-mac-swap-alert.py](create-mac-swap-alert.py) creates what
follows. Create the monitor plugin `mac_memory` for the Mac group with
`/bin/sh`, JSON output and [mac-memory.sh](mac-memory.sh), and four bytes monitors:

| Monitor | Source |
| --- | --- |
| `mac_swap_used` | `commands.mac_memory.swap` |
| `mac_fseventsd_size` | `commands.mac_memory.footprint` |
| `mac_fseventsd_resident` | `commands.mac_memory.resident` |
| `mac_fseventsd_virtual` | `commands.mac_memory.virtual` |

Only the footprint shows a leak. Resident size leaves out compressed memory, and virtual size is over
400 GB in a healthy process. Then create the alert `mac_swap_high` for the Mac group with two samples,
`limit_jobs` on, the channel `sev1` as the action for a new alert, and this expression, which is half of the memory:

```js
monitors.mac_swap_used > 17179869184
```

While it is active no new job starts on that Mac. `fleet` sends portable commands to Linux and refuses
`--on mac` with the numbers. Let the message say what to run:

```text
{{bytes(monitors.mac_swap_used)}} of swap in use, and fseventsd takes {{bytes(monitors.mac_fseventsd_size)}}. No new job starts here. While no job runs, run: sudo /usr/local/libexec/xyops-restart-fseventsd. If that does not help, restart the machine.
```

The client groups waiting commands by target set
and spaces starts within each group by one second. This lets portable work
use a free Mac while Linux-only work waits. For events in the first four
rows, start one job per event per minute so memory measurements can catch
up. Running jobs stay on their original worker.

## What runs first

**Releases on the MacBook.** Every turn the bridge looks for an unfinished TraceDecay release
run, or a T3 Code release whose Mac build has not ended. While there is one, it starts no
`tdmac`, `t3ios` or `t3mobile` job. It stops those that wait or have more than 15 minutes left
by their usual duration, and starts them again after the release. Jobs that someone started by
hand are left alone. It also touches `~/ci-heavy/release` on the MacBook. While that file is
less than four minutes old, `heavy.sh` there keeps T3's simulator tests waiting. The owner's
pull requests do not use the GitHub runner on the MacBook, because `tdmac` runs the same tests.

**Heavy suites on ubuntu-main.** The bridge starts at most three jobs of `t3linux` and
`t3forklinux` together, and at most two of `t3linux`, so T3 Code always gets a turn. On 2026-12-28 these suites passed with three at once. With more than
four they ran into their time limits. It also starts one `tdmac` at a time.

Jobs started by hand count toward both limits. The others wait in the bridge, where they do
not use up their own time limit, and a release pull request goes first. Until a job starts,
its commit has no status for that event.

## T3 Code Linux overflow

Set the queue limit duration on `t3forklinux` to 90 seconds, and its time
limit to 75 minutes. Keep its queue independent. This
gives xyOps a full monitor cycle to find capacity. The conductor expires
unassigned jobs atomically. The bridge handles this result and a full queue
by selecting GitHub for that PR revision. It never moves a running job or
retries test failures on another machine.

Install T3 Code's Fork CI support first. The bridge uses the owner's existing
GitHub login to set the scoped route status and apply `t3-linux-ready` on
the owner's same-repository PR. GitHub verifies the decision before allowing
any Linux checks to be skipped. After a local pass GitHub still runs the
remaining gates. For overflow the bridge waits for the matching hosted run
and a successful Fork Check before reporting success and starting optional
native bundles. Superseded results cannot advance the new revision.

The bridge reuses a running or completed hosted suite for the same PR,
repository, head and base. It checks both **Checks and build** and **Fork
Check** before accepting a hosted pass. Only people request the full
`run-ci` suite. That label starts hosted native builds too, so the bridge
does not queue a second set of optional bundles. Ignored labels never
trigger a broader suite. When a newer run is pending, the bridge can
release an older manual run on the same branch if its only unfinished job
is a queued **Fork Check** and no open PR uses its commit.

## Route TraceDecay Linux CI

Provision `tdlinuxci` as a manually triggered Shell Script event targeting
ubuntu-main. Use `ci-event.sh` verbatim and declare six text fields in the
event's user-defined fields. xyOps exports the bridge's arguments only for
declared fields. Leave `ref`, `merge`, and `base_sha` empty by default. Set
`head_ref` to `master` and `draft` and `benchmarks` to `false`. Use the Linux scheduling
settings above.
The repository scripts overlap the Bazel steps, and their output is printed
after those steps. Core jobs share a Bazel server within a checkout and read from the NativeLink
action cache. The master job also uploads compiled outputs. Set
`benchmarks=true` on a manual event to exercise the engine benchmark inputs.

The bridge posts a separate source status per pull request and branch pair.
Drafts leave that status pending, and the transition to ready starts the full
suite even if the head SHA stayed the same. GitHub Actions reads the source
status only if the repository owner's account created it, verifies the hosted
job results for other pull requests, and publishes `TraceDecay CI` without
running pull request code.

The bridge runs that relay when a job finishes. For a new job it runs the relay
only if the commit may already have a combined result to replace. A commit
without one stays blocked. When xyOps refuses a job because its queue is full,
the status stays pending and the bridge asks again.

After fixing a machine or a job script, run a failed job again on the same commit
by naming its xyOps job ID. The bridge starts it on its next turn if the pull
request still points at that commit. Never edit `bridge-state.json` while it runs.

```sh
mkdir -p ~/.config/xyops/retry && touch ~/.config/xyops/retry/JOB_ID
```

Set `TD_XYOPS_LINUX=shadow` to verify the relay while the hosted jobs still
run. After GitHub Actions has reported a pass and a failure on real PRs, add
`TraceDecay CI` to branch protection with GitHub Actions as its source. Enable
the new route with `TD_XYOPS_LINUX=true` and remove the required contexts it
replaces. Release PRs and manual qualification use their hosted jobs.
Clearing the variable restores the hosted jobs and makes the relay use the
hosted results for future runs.

## Run a local checkout on the fleet

`fleet` runs a command from any Git checkout on a free machine, with your
uncommitted and new files. It streams the output and returns the exit status.

```sh
fleet -- pnpm test
fleet --on linux --timeout 20 -- bazel test //scripts:unused_tool_context_measure_test
fleet --on mac -- sh -c 'pnpm build && pnpm test'
```

| Option | Effect |
| --- | --- |
| `--on` | `any` (default), `linux`, `mac` or a worker (use `100.92.175.123` for the MacBook) |
| `--timeout` | Minutes the job may run, 60 at most and by default |
| `--setup` | Install dependencies even if nothing changed |
| `--no-setup` | Do not install dependencies |
| `--clean` | Use an empty workspace |
| `--allow-secrets` | Send new files that look like secrets |

**Machines.** `any` can use ubuntu-main or the MacBook Pro.
`linux` selects ubuntu-main and `mac` the MacBook Pro. xyOps picks the eligible worker with
the lowest measured CPU usage. When all are busy or offline the request
can wait up to an hour. Up to 50 commands can wait per target set.
Use `--on ubuntu-main` for browser tests. Windows and the Mac Studio take no fleet jobs.

**MINI.** Fleet uses MINI only when you name it. On 2026-12-27 one
package install inside WSL1 took over 13 minutes and 2 of 49 jobs passed. The
cause is not known. `--on mini-linux` uses Ubuntu on WSL1 under a dedicated
nonadministrator Windows account. The Linux user is `builder`. Windows
drive mounts and interop are disabled. WSL1 shares the Windows kernel.
Keep this worker out of the Linux PR group and send only trusted local
commands. Use `--on ubuntu-main` for Docker, cgroups or Linux kernel features.

**Files.** The worker gets HEAD, the staged tree and the files as they are when you
start the command. It checks that the Git tree IDs match before the command
starts. Ignored files never travel, even if they were staged by force. New files
that look like secrets are refused. Only objects that the worker lacks are sent,
256 MiB at most. Submodules and Git LFS content are not
included.

**History.** The worker gets the branch, its upstream, the remotes, and the commits since HEAD
left each remote's `main` or `master`. Those refs point at the merge base there, so
`git diff origin/main...HEAD` works, but newer commits on the base branch are missing. A ref
more than 500 commits back is left out.

**Setup.** Fleet runs `pnpm install --frozen-lockfile`, or the matching command for
npm, yarn, bun or uv, from the nearest folder with a lockfile. It runs again only
when lockfiles, manifests, patches or pinned versions change. Setup never edits a
lockfile: if you changed `package.json`, install locally first. To replace the
detected command, commit a shell script named `.fleet-setup` in the repository
root. An empty one turns setup off. Workers provide the pinned Node and pnpm,
npm, Bazelisk and the Rust of the worker's account. Programs in `node_modules/.bin`
also work by name. Other tools, such as uv, bun and yarn, must come from the setup.

**Environment.** Before the command starts, the client's own source runs on the worker and
completes what an install leaves out:

- If `playwright-core` or `electron` is installed at the root of the checkout, it fetches
  headless Chromium or the Electron program. It does so once after each install. `--no-setup`
  skips it. A failed download prints a line and the command still runs. The next job tries again.
- Checked-out files get modes 644 and 755, and the umask is 022.
- `TMPDIR` is a new folder in `/tmp` for each job, such as `/tmp/xyops-k3x9a_2b-q7d0mz1c`. It is not inside `.cache`, because
  packagers skip folders whose names start with a dot. The clean-up removes it once no process uses it.

The workspaces of a machine share one `~/.cache/xyops-fleet/shared/downloads-*`, so `--clean` does not fetch
these again: Playwright browsers, Electron, electron-builder's tools, Cargo's registry and the npm
downloads of commands. Playwright removes browsers that no workspace needs. Nothing removes the
others until the disk runs low or nobody has used the folder for seven days.

**Workspaces.** Clones and worktrees with the same `origin` share warm workspaces,
one job at a time each. Every run resets tracked and untracked files and keeps
ignored ones such as `node_modules`. If a reused workspace may be the problem, use
`--clean`. It gives up the warm workspace and starts a new one. The worker also creates one when all are in use. A new workspace
links the Git packs of the newest ready one, once Git has found every file of every commit in them. With 7,500 commits that
takes about ten seconds on a busy MacBook, and only new workspaces pay it. If Git fails in a workspace, no later job uses it. As
each job ends, the worker stops the processes it left behind.

All workspaces on a machine share one pnpm store, `shared/store-YEAR-WEEK-*`. Without
it each new workspace wrote every package again, up to 13 GB. The worker starts a new store each week.

### Clean-up

The worker cleans up in the background after each job, and on a schedule. A job
that finds too little free space cleans up first and then starts, or ends with the numbers. Four rules decide what goes:

- **Only what carries the fleet's mark.** Whatever makes a folder for the fleet writes the file `.xyops-fleet` into it, with the folder's own
  path. A copy or a folder that someone moved has another path, so it is not the fleet's. Nothing is deleted because of its name, place or
  age alone, with one exception below.
- **Only ready folders are used.** The file `.xyops-ready` comes last, once a folder is complete. For a workspace that is
  after Git has compared it with your checkout. It goes first when a folder is deleted. So a folder without it is garbage, however the last
  clean-up ended, and the next one goes on. An empty mark means that a kill
  or a full disk came while it was written. Nobody uses such a folder, and it goes if nothing but these two files is in it. A mark that cannot be
  read proves nothing. A kill right after a folder was made, or right before it goes, leaves an empty one without a mark. The summary counts it.
- **Nothing in use goes.** A folder is in use if a process of this account works in it or has a file, a mapped file or a socket
  in it. Jobs hold their folders open until they end. What a killed one left in `~/jobs` is no running job. If the system cannot answer for one process, everything stays until the next run.
- **No clean-up fails a job.** An error after a job's command is a line in its output, or in the next summary of the schedule.

| Limit | MacBook | Linux |
| --- | ---: | ---: |
| Idle warm workspaces for each repository | 1 | 4 |
| All fleet data, on the MacBook with the caches in `~/cache` | 50 GiB | 200 GiB |
| Each cache of a pull request job in `~/cache` | 8 GiB | |
| Its `bazel-disk` | 16 GiB | |
| Free space below which idle workspaces go | 60 GiB | 80 GiB |
| Free space below which no job starts | 40 GiB | 20 GiB |

These go in this order. The clean-up checks the limits again after each one:

1. Marked folders that are not ready, such as those of finished and killed jobs
2. Workspaces that only one branch has used, once its pull request has merged or closed, and those beyond the warm limit, oldest first
3. Workspaces, stores and downloads that nobody has used for seven days
4. Over the budget or short of free space: idle workspaces, least recently used first
5. Caches over their own limit
6. Over the budget or below the space a job needs: stores, the downloads and caches, least recently used first

Only one clean-up works at a time, and after jobs that end at most one more waits for it. That one must not skip its turn: on
2027-01-01 several jobs ended while one clean-up ran. Each left its work to that one, which had already listed
what to delete. 29 GB stayed on the MacBook, and no job could start there to remove it. A job script that starts on ubuntu-main
begins no clean-up beside a running one. Whatever is wrong with one folder, the clean-up reports it and goes on with the rest.

**What it may delete.** Folders that carry the fleet's mark, directly in one of these places. `~` is the home folder of the account that runs the
jobs: `xyops-ci` on the MacBook, `xyops-worker` on ubuntu-main and `builder` on mini-linux.

| Place | Folders | Made by |
| --- | --- | --- |
| `~/.cache/xyops-fleet/checkouts`, `~/.cache/xyops-fleet/shared` | Workspaces, package stores, downloads | `fleet-worker.py` |
| `/tmp`, `/dev/shm` | Temporary folders of jobs | `fleet-worker.py` and the job scripts |
| `~/jobs`, `~/pr-checks` | Folders of jobs | `mac-job.sh`, `t3-linux.sh`, `td-pr-checks.sh` |
| `~/jobs/t3code-JOB.XXXXXX` | **The exception, without a mark:** folders of T3 Code's jobs on ubuntu-main that are over three hours old and that no process uses. `JOB` must look like an ID of xyOps, `j` and 15 small letters or digits. If a clean-up is killed while it deletes one, the rest waits three hours again | T3 Code's `linux.sh`, which writes none |
| `~/cache/bazel-bases` | Bazel bases that a job script has given up | `t3-linux.sh` |
| `~/cache/tracedecay`, `~/cache/t3code` on the MacBook | The caches that `mac-job.sh` names, while no pull request job runs | `mac-job.sh` |
| `~/.cache/xyops-fleet` | What older versions left, if someone marked it by hand | |

`places()` in the worker is this list. The worker finds its home folder once, and stops if `HOME` is unset or the fleet's folder leads to the home folder
or above it. `delete()` is the only function that deletes folders. It opens each folder on the way from `/` and follows no link, and it enters no other volume.
The login account of a Mac is refused. A job script removes only the folders that it made itself, with the same
`delete()`, which takes the mark last. So the next clean-up finishes what a cancelled job began. It waits for that a minute at most. The summary counts the unmarked folders that nobody uses in each of these places. T3 Code's iOS evidence and client builds in
`~/cache/t3code` have no mark, and T3 Code's own script limits them.

**What counts.** Each file counts once, however many workspaces link it from the package store. On APFS
pnpm clones packages instead. `du` counts every clone in full, so the worker asks APFS for the clone ID and
counts clones with the same ID once. A clone that has changed counts in full, because APFS does not say how
much it still shares. For clones the worker can therefore count too much, and never too little.

The clean-up writes no file before it is done, so it also works on a disk without a free byte.

`bridge.py` checks every five minutes which pull requests have closed and sends new ones to all
workers as a `fleetrun` job with the data field `clean`. A worker keeps the list, so that a
workspace in use goes when its job ends.

**Accounts.** The MacBook Pro requires the root-owned launcher
`/usr/local/libexec/xyops-mac-fleet` and runs jobs as `xyops-ci`. Use
`fleet --on 100.92.175.123 -- …` to select it directly. The worker checks
that this Tailscale IP is assigned locally, so Bonjour name changes have no
effect.

To install it on a Mac that has the `xyops-ci` account, copy
[xyops-mac-fleet](xyops-mac-fleet) there and run this as an administrator. Replace
`Apple` with the account of the xyOps worker:

```sh
sudo install -d -o root -g wheel -m 755 /usr/local/libexec
echo 'Apple ALL=(xyops-ci) NOPASSWD: /usr/local/libexec/xyops-mac-fleet ""' > xyops_fleet
visudo -cf xyops_fleet && sudo install -o root -g wheel -m 440 xyops_fleet /etc/sudoers.d/xyops_fleet
sudo install -o root -g wheel -m 755 xyops-mac-fleet /usr/local/libexec/xyops-mac-fleet
```

Install the program last, because fleet switches accounts as soon as it exists.

Only an administrator can restart `fseventsd`. [xyops-restart-fseventsd](xyops-restart-fseventsd) does so
if more than 16 GiB of swap is in use, `fseventsd` is larger than 8 GiB, and no xyOps or GitHub job runs.
The scheduled clean-up is not such a job.
Install it with its LaunchDaemon, which tries every five minutes. The sudoers entry lets the account of the xyOps
worker, `Apple` here, run the same check by hand:

```sh
sudo install -o root -g wheel -m 755 xyops-restart-fseventsd /usr/local/libexec/xyops-restart-fseventsd
echo 'Apple ALL=(root) NOPASSWD: /usr/local/libexec/xyops-restart-fseventsd ""' > xyops_fseventsd
visudo -cf xyops_fseventsd && sudo install -o root -g wheel -m 440 xyops_fseventsd /etc/sudoers.d/xyops_fseventsd
sudo install -o root -g wheel -m 644 com.scriptedalchemy.xyops-restart-fseventsd.plist /Library/LaunchDaemons/
sudo launchctl bootstrap system /Library/LaunchDaemons/com.scriptedalchemy.xyops-restart-fseventsd.plist
```

Do not put `.fseventsd/no_log` on the data volume. It applies to a whole volume, not to a folder, and it
only stops the stored history that Spotlight and Time Machine use.

Jobs get Rust if their account has `~/.cargo/bin/cargo`. The `xyops-ci` account cannot log in,
so install it as an administrator and name both folders:

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/rustup-init.sh
cd / && sudo -u xyops-ci env HOME=/Users/xyops-ci CARGO_HOME=/Users/xyops-ci/.cargo \
  RUSTUP_HOME=/Users/xyops-ci/.rustup sh /tmp/rustup-init.sh -y --no-modify-path
```

Jobs use these toolchains, but keep Cargo's registry in the shared downloads.

Jobs have no terminal or input. Ctrl-C, or ending the client with a timeout, stops
the job. The client overwrites its upload after the run.

### Install and update

The client needs Python 3.9 or later and the bridge's run-and-stop key. Install it with
`install -m 755 .github/tools/xyops/fleet ~/.local/bin/fleet`.

The worker is the script of the xyOps event `fleetrun`, a manual Shell Script event with log
timestamps off. To update it, paste [fleet-worker.py](fleet-worker.py) there as an
administrator, or run [set-fleetrun-event.py](set-fleetrun-event.py) with an API key that may edit events. It
changes nothing if someone else has saved the event meanwhile. The bridge's key cannot edit events. The [runbook](fleet-clean-up-runbook.md) says how to roll out the clean-up and how to go back.

A change to the environment above needs only a new client, because every job brings its client's
source. Update both together if you change `FLEET_DOWNLOADS`, the manifest, the `fleet-ready` and `fleet-output`
lines, or what `prepare` in the client expects of a workspace: its `src`, `home` and `setup`
entries and the index `.git/fleet-index`.

The schedule runs its own copy of the worker. Replace it whenever you update the event. On the MacBook,
as the account of the xyOps worker:

```sh
install -d ~/.local/share/xyops-fleet
install -m 755 fleet-worker.py ~/.local/share/xyops-fleet/fleet-worker.py
install -m 644 com.scriptedalchemy.xyops-fleet-clean.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.scriptedalchemy.xyops-fleet-clean.plist  # Once.
cat ~/Library/Logs/xyops-fleet-clean.log  # The last run.
```

This LaunchAgent runs only while that account is logged in, and so does the xyOps worker. After a restart
neither works until someone logs in.

On ubuntu-main, as an administrator:

```sh
sudo install -d -o xyops-worker -g xyops-worker /var/lib/xyops-worker/.local/share/xyops-fleet
sudo install -o xyops-worker -m 755 fleet-worker.py /var/lib/xyops-worker/.local/share/xyops-fleet/
sudo install -m 644 xyops-fleet-clean.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now xyops-fleet-clean.timer
journalctl -u xyops-fleet-clean -n 5
```

mini-linux has no scheduler. It cleans up after each job and when the bridge writes to it. To clean a
worker by hand, run `fleetrun` on it with the input data `{"clean": ""}`.

The event targets the Linux builders group and the MacBook Pro, with
the algorithm `monitor:cpu_usage` and the CPU and memory checks above. Its limits match those in `fleet`. The worker
script also refuses Macs that it does not know. Run the tests with
`python3 .github/tools/xyops/test-fleet.py` and the models with
`python3 .github/tools/xyops/fleet-models.py`.
