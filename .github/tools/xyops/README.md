# Tests on the owner's machines

xyOps runs TraceDecay jobs on private machines, so they do not use GitHub's
shared runner slots. The dashboard is on the tailnet only.

| File | Runs on | Purpose |
| --- | --- | --- |
| `bridge.py` | Mac Studio | Starts and stops jobs, and posts results on GitHub |
| `event.sh` | ubuntu-main | The script of the xyOps event `t3linux` |
| `t3-linux.sh` | ubuntu-main | The **Linux tests** of `td-remote-t3-bazel.yml` |

## What runs

- Each new commit of the owner's own pull requests, merged into its base branch.
  Drafts run too.
- The newest commit on each configured main branch. A running main-branch job
  always finishes.

Add a repository and its main branch to `REPOSITORIES` in `bridge.py`. Add
each event under that repository with its xyOps event ID, GitHub status name
and whether branch protection requires it. Event IDs must be unique. The
bridge tracks jobs separately by event and posts each status to its own
repository. Configure branch protection on GitHub.

A push or close cancels a pull request's older jobs by default. Events with
`cancel_superseded: false` let each run finish before testing a newer
revision of the same pull request. Pull requests from forks and from other
people run on GitHub's runners.

## Security

`bridge.py` uses the owner's `gh` login on the Mac Studio. That login never
reaches the machines that run tests. The bridge's xyOps key can only run and stop
jobs. Test jobs use an account without administrator rights. They run master's
copy of `t3-linux.sh`, so a pull request cannot change its own test script.

## Operate it

The LaunchAgent `com.scriptedalchemy.xyops-bridge` runs a copy of `bridge.py`
from `~/.config/xyops`. Copy the file there and restart the agent after a change:

```sh
cp .github/tools/xyops/bridge.py ~/.config/xyops/bridge.py
launchctl kickstart -k gui/$(id -u)/com.scriptedalchemy.xyops-bridge
tail ~/.config/xyops/bridge.log
```

To run another branch by hand, open **T3 Linux tests** in xyOps and enter its name.

## MacBook Pro CI

`t3mobile` runs T3 Code's mobile static analysis. The `xyOps / T3 mobile native
checks` status is informational while Fork CI still owns the required check.
Configure the xyOps event with the MacBook Pro's exact server target, one job
at a time, and the `ref` and `merge` fields. Use [mac-event.sh](mac-event.sh)
as the Shell Script, inserting `set -- t3mobile` immediately after the shebang.

Install [mac-job.sh](mac-job.sh) as the root-owned executable
`/usr/local/libexec/xyops-mac-job`. The worker account may run that executable
through sudo as the standard, login-disabled `xyops-ci` account. Give that
account a private home and its own primary group. Keep credentials in the
operator account. Install SwiftLint, ktlint, and detekt in Homebrew for the
mobile job. The launcher uses an empty environment and an isolated job home.
The job script comes from T3 Code's main branch, independently of the
commit selected for testing.

## Run a local checkout on the fleet

Install the client on the Mac Studio with Python 3.9 or later. It uses the same
run-and-stop key as the bridge.

```sh
mkdir -p ~/.local/bin
install -m 755 .github/tools/xyops/fleet ~/.local/bin/fleet
cd /path/to/checkout
fleet -- pnpm test
fleet --on linux --timeout 20 -- bazel test //scripts:unused_tool_context_measure_test
fleet --on 'MacBook Pro' -- sh -c 'pnpm install --frozen-lockfile && pnpm test'
```

`--on any` is the default. xyOps picks an available Linux worker or the
MacBook Pro and queues the job when all eligible slots are busy. `--on mac`
selects the MacBook Pro. You can also use a worker's xyOps name or hostname.
The MacBook Pro shares its one slot with CI. Windows, K3XJYYYX7H and the
Mac Studio are excluded. The execution limit defaults to 60 minutes and can
be shortened with `--timeout`. The queue holds up to 20 jobs for up to an hour.

Fleet keeps the command's argument boundaries and starting directory, streams
combined stdout and stderr to the terminal, and returns the remote command's exit
status. Ctrl-C requests an abort and returns 130. Use an explicit `sh -c`
for shell operators. Jobs run without a terminal or interactive stdin, and
receive the worker's environment and toolchains.

The client snapshots HEAD, the staged tree and the current files with a
temporary Git index and object directory. The worker advertises its cached Git
objects and receives a pack containing the snapshot objects absent from that
inventory. The inventory reports up to 22,000 object IDs. A private
or unpublished HEAD works without GitHub access from the workers. The remote
checkout has a detached, shallow HEAD with the original commit ID. Git history,
submodule checkouts, and Git LFS content require separate handling.

Fleet skips untracked ignored files and newly force-staged ignored files. It
refuses likely secrets among new files unless you pass `--allow-secrets`. The
check uses filenames and common key and token formats in the first 64 KiB.
A snapshot can contain private source and tracked credentials, so use the
trusted tailnet conductor and workers. The client overwrites the randomly
named xyOps pack upload after the run. xyOps's file expiration covers uploads
left behind by a disconnected client. Worker checkouts keep their contents
until reused or evicted. The pack upload limit is 256 MiB.

Each job leases one warm workspace under `~/.cache/xyops-fleet` on its worker.
Git removes old untracked worktree files while preserving ignored caches like
`node_modules`. Fleet keeps up to four workspaces per repository and eight per
worker. It evicts idle workspaces after seven days or under slot or disk
pressure, and reserves 5 GiB of free disk space at admission. A command can run
`pnpm install` explicitly when it needs dependencies. Tool downloads use
checksums. Fleet reads exact Node versions from `.node-version`, `.nvmrc` or
`engines.node`, with Node 26.15.1 as the default, and reads the pnpm version
from `packageManager`. Bazelisk is available as `bazel` and `bazelisk`.

### Provision the event

Create or update the manually triggered Shell Script event `fleetrun` in the
General category. Use [fleet-worker.py](fleet-worker.py) verbatim as the
script source and turn off log timestamps. Set the targets to the Linux
builders group and the MacBook Pro server, with the `fewest_jobs` selection
algorithm. Set the job limit to five with weight one, the queue limit to
20 with a one-hour wait, and the execution limit to one hour. The existing
server and group limits govern admission alongside CI. The worker script
also checks the Mac hostname before creating a workspace or executing a
command. Run the client tests with `python3 .github/tools/xyops/test-fleet.py`.
