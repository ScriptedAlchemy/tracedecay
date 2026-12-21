# Development through Fabric

Use an enrolled Fabric CLI and Python 3 on the submitting machine. Use a
Docker context for Linux ARM64 on the submitter to prepare a root or to use
the Python dispatcher's image fallback. From the repository root, run:

```sh
fabric status
scripts/dev --dry-run bazel test //scripts:fabric_check_test
scripts/dev bazel test //scripts:fabric_check_test
scripts/dev bazel build //crates/tracedecay-engine-node:addon
scripts/dev pnpm --dir dashboard test
scripts/dev --stdin python3 -c 'import sys; print(sys.stdin.read())'
```

By default and with `--on`, `scripts/dev` gives one native Linux guest a
private copy of the checkout at `/workspace`. The copy includes tracked and
unignored files. Fabric discards guest writes at exit. Repeat `--output PATH`
to save named files from the copy to `artifacts/JOB` in your Fabric home
after a zero exit.

Pass `--live` to mount the live checkout read-write at `/workspace` instead.
Use it for lockfile repins and generators that must update the checkout:

```sh
scripts/dev --live pnpm --dir dashboard run contracts:generate
```

`--live` cannot be combined with `--output`. `scripts/dev --distributed` also
mounts the live checkout read-write, on every Span member. Use it only when
independent commands should spread across providers, not to keep writes.
Use trusted providers and keep secrets out of the checkout.
Avoid concurrent writes to the same files. Fabric mounts a linked worktree's
external Git directories read-only at the paths named by `.git` and
`commondir`. For Bazel stamping, `scripts/dev` passes the submitter's Git
revision and dirty flag.

Both `scripts/dev` and the Python check dispatcher request direct networking
by default. The provider must advertise `direct network approved` in
`fabric status` (start it with `--allow-guest-network`). A guest can fetch
packages and reach the internet and private networks accessible from the
provider. Host loopback stays private. Use `--network isolated` before the
command to opt out. The first transfer and root build can take minutes.
`scripts/dev` allows 15 minutes for admission, configurable with `--deadline`.
Later jobs reuse the provider's cached root.

Each guest requests 4 CPUs and 16 GiB by default. Change the request with
`--cpus 8 --memory-mib 24576`. Fabric selects providers with capacity for
the requested size. The `--max-resources` flag is available only on
`fabric span`. Connected runs select Linux hosts in the primary enrollment.
Reserve `--on NAME` for diagnosing a specific provider.

Submit independent jobs concurrently to spread work. Use `--distributed`
to let Fabric Span place independent commands. Span needs at least two
eligible providers. Each member must fit the entire request. A child that
inherits a file descriptor above 2 stays with its parent. This includes
build tool workers that inherit a jobserver descriptor or IPC channel.
By default, a child that writes to a pipe created inside the job also stays
with its parent. Set `FABRIC_SPAN_COST=cpu:10m` on an independent command
that you expect to use about 10 minutes of CPU. Set the hint on each heavy
command in the guest script so Span can place them as they start.
Use a Fabric version that supports `run --distributed --requires host=linux`
for connected Span jobs.
Use the job ID with `fabric inspect JOB --json` to check placement or
diagnose failures. The launcher never reruns a failed command locally.

## Prepare a guest

A prepared image is shared across worktrees on the submitting machine.
Check for `~/.local/share/tracedecay/dev.tar` or set `TRACEDECAY_FABRIC_ROOT`
to an existing uncompressed Linux ARM64 root tar outside the checkout.
With an image in place, agents can go straight to `scripts/dev`.

To create or refresh the image, select a trusted Docker context capable
of running Linux ARM64 containers and run this on the submitter.

```sh
scripts/prepare-fabric
scripts/dev bazel test //scripts:fabric_check_test //crates/tracedecay-framing:unit_test
scripts/dev pnpm --dir dashboard run typecheck
```

The builder sends current contents of Git-tracked files to a disposable
Debian container with network access. Use a trusted checkout. Stage any
new build inputs first. The builder fetches Bazel dependencies for the
CLI, framing tests and development checks, fills a pnpm store for the
locked workspace, and removes the source tree before exporting. To include more
targets, pass them after the command, e.g. `scripts/prepare-fabric //scripts:gen_builds`.
Use `--root /path/to/dev.tar` to choose another destination. The export
replaces the selected file only after the container succeeds.

Bazel seeds the ignored `MODULE.bazel.lock` on first
use. In a guest, pnpm installs the checkout's own lockfile before `run` and
`exec`, as CI does, reusing the root's store. The installed packages sit in
guest-private `node_modules` directories mounted over the checkout's, so a
`--live` checkout never receives Linux packages, though it can be left with
empty mount points. When the store predates `pnpm-lock.yaml`, pnpm says so
once and downloads the missing packages over the default direct network.
With `--network isolated` it fails on the first missing package instead.
Rebuild after toolchain changes, or to make such installs fast again.
Additional downloads in a guest last for that command. Update the download checksums
in `scripts/bazel/prepare-fabric.sh` and `MODULE.bazel` alongside version pins.

For the four self-contained Python suites, run `python3 scripts/fabric_check.py`
directly on the submitter. The dispatcher requests 1 CPU and 16 GiB for each
guest. It streams declared inputs to up to four ready Linux ARM64 providers,
checks each receipt, and prints counts and hashes. Without a configured or
installed root, the dispatcher uses the pinned Python image through Docker
on the submitter. Repeat `--on NAME` to select specific workers.

## Run Linux checks for open PRs

From a trusted TraceDecay checkout, use an enrolled Fabric CLI, Git with
`merge-tree --write-tree`, `uv` and a signed-in `gh`. The submitter reads
GitHub and fetches from this checkout's `origin`. It never posts checks,
changes branches or starts GitHub Actions.

```sh
scripts/fabric_pr_ci.py --dry-run
scripts/fabric_pr_ci.py
scripts/fabric_pr_ci.py --pool
scripts/fabric_pr_ci.py --pool --solo --provider gx10 --provider ubuntu-main
scripts/fabric_pr_ci.py --pool --wait-minutes 240
scripts/fabric_pr_ci.py --pr 123 --check linux-test
```

For first use on a new submitter, run `scripts/fabric_pr_ci.py --prepare origin/master`
with a trusted revision and Docker Buildx configured for both Linux architectures.
This builds `~/.local/share/tracedecay/ci/{arm64,amd64}.tar` with Bazel and pnpm
download caches. Refresh them after toolchain changes. You can point `--roots`
at a directory with one or both images.

The script merges each PR against the tip of its target branch in a temporary
Git database. This includes PRs stacked on other open branches. Conflicts
block only the affected PR. Each merged workflow supplies the commands for the
benchmark harness and gates. Drafts always get the dashboard, full Bazel
Linux build and tests (`//...`), and Clippy. Other PRs follow the target's
change filters when the local policy matches. Grammar qualification and the
release PR's shipped CLI check run when applicable. The runner adapts known
setup and packaging steps. Hosted setup, uploads and reporting stay on GitHub.

For the full Linux suite, configure the provider with `--work-disk-mib 65536`
and use an image with the SQLite CLI. A 32 GiB disk filled up during CLI tests.
The test job drops the root capabilities that bypass file permissions and
makes the guest's `/dev` directory read-only so tests cannot create lock
files there. Device I/O and `/dev/shm` remain available. It keeps Bazel's
project fixtures outside the process temp directory, where
TraceDecay ignores project markers. Both directories use the disposable
ext4 work disk. Grammar and shipped CLI checks also use that disk because
TraceDecay refuses database files on overlay mounts.

By default, each check gets a native ARM64 or AMD64 Linux guest with 4 CPUs
and 16 GiB. The Python harness needs only 1 CPU and 1 GiB. Shipping needs
AMD64. Repeat `--provider NAME` to limit the run to specific machines.
Guests receive the fetched history, separate from the submitter's
checkout and credentials. Same-repository PRs have direct network access,
including to provider networks. Forks always run alone with networking
disabled and can fail if a dependency is missing.

If a provider's network requires an extra certificate authority, verify the
public root against that host's trusted certificate store. Put each such PEM
certificate on the submitter in `~/.local/share/tracedecay/ci/provider-ca/`,
one certificate per `.pem` file. A check does not know which machine it will
run on, so every same-repository check adds all of them to its disposable
Linux trust bundle. An intercepting proxy trusted this way can read HTTPS
traffic from a guest on any machine. Leave private keys out of this directory.

Set `--cpus` and `--memory-mib` to fix the size of every guest.
`--wait-minutes` limits how long an idle queue waits for capacity (default
15). It does not limit a running build.

Use `--pool` to run a whole sweep as fast as the fleet allows. It shares
guests between same-repository branches, so use it only when you trust those
branches. Each machine boots one native guest sized from its free CPUs and
RAM, or several past 64 CPUs, which is the most an AMD64 guest brought online.
The guests stay up and take check after check from one queue, on either
architecture. Shipping still needs AMD64. Fork PRs keep their own isolated
guests.

ARM64 machines with the same job limit that can run the same checks share one
Span. Each member takes its own machine's maximum through
`fabric span --max-resources`. The queue sends each check into the Span as a
declared heavy job, `FABRIC_SPAN_COST=cpu:10m`, and names no machine. Span
places the check on the member with the fewest declared jobs for its CPUs, and
the whole check runs there. `--solo` gives every machine its own guest
instead. AMD64 machines always get their own guests, because native Span
members are ARM64.

A guest holds as many checks at once as it has slots: one build, test or
Clippy slot per 8 CPUs, 28 GiB and 16 GiB of work disk, then up to two gates
or dashboard slots per 4 CPUs and 14 GiB left over, plus two Python harnesses.
The worker names those slots from the guest it lands in and claims a free one,
preferring a slot that ran the same check before. Each slot keeps its
checkout, home and Bazel outputs on that guest's ext4 work disk, so the next
PR rebuilds only what its changes reach. The queue sends a Span no more checks
than its members' slots hold. Span balances by count and does not see slots,
so a check can land on a guest whose slots for it are taken while another
guest has room. It waits there for a minute, then returns to the queue.

A guest takes the full tests, Clippy, grammar and shipping checks only with
8 CPUs, 28 GiB, a 28 GiB work disk and enough of its provider's job limit left
for the check. Those checks were measured using 12 to 14 GiB of disk alone and
23 GiB with two running on one guest. A smaller guest takes gates, the
dashboard and the harness. A provider with the default 8 GiB work disk and
one-hour job limit therefore never runs a build. A work disk's size is known
only once a check lands on it. When Span sends a build to a member that turns
out too small, the check returns to the queue and the Span is released, so
its machines regroup by what each can hold.

A guest booted while its machine was busy keeps that size. Once the machine
has room for one more build slot and a build is waiting, the queue stops
sending that machine's guests checks, lets the running ones finish and boots
larger guests. The new guests start with cold slots. With `--cpus` and
`--memory-mib`, the queue boots a guest only on a machine with that much free.

Only the history archive crosses a Span's shared `/tmp`, which the submitter's
provider serves. Each member reads it once. Check scripts travel in the
worker's arguments, and logs and verdicts come back on its output streams. A
member that cannot read the archive ends the Span once its running checks
finish, and its machines continue as separate guests.

A check that fails runs once more, because a check sharing a guest with a
build can lose enough CPU to fail on time alone. Separate guests send the
second run to another machine when one fits. A Span places the second run
itself. The check is reported `failed` only after both runs fail, and
`result.json` names where each ran. A check that passes the second time
records the first failure in `recovered`. A check whose own setup fails twice,
or whose guest disk fills twice, is reported `unknown`. A check that was
running when the submitter stopped has no verdict and runs again on
`--resume`.

Each pool check's `result.json` records the provider and boot ID of the guest
it ran in, its slot, whether the slot had run that check before and how long
it waited for a slot. A Span's `pool-span-*` folder keeps Fabric's receipt in
`report`, one line per placed process in `processes` and each member's
placement tally in `log`.

The capacity line totals the offered free CPUs and RAM on physical machines
that can start at least one waiting check. A machine with several enrollments
counts once. The queue uses one enrollment per machine while its guests run.
If no waiting check fits, the runner shows the reasons it is waiting, such as
no free slots, the provider's job limit, a missing root, a work disk refusal,
architecture, CPU, or RAM.

A pool check's private `/tmp` lives on its slot of the guest's ext4 work disk.
The worker mounts the image's Bazel and pnpm caches with copy-on-write
overlays. Cache writes go to that same disk and disappear at teardown. Slots
provide no security boundary.

A failing check's log ends with the log of each Bazel test target that failed,
up to twenty of them. The guest and its Bazel output base are gone once the
check ends, so without that a failure reports only a count.

The printed results directory contains `plan.json`, per-check logs and Fabric
records, and a final `summary.json`. A moved head or target makes a result
stale. Failed, stale, blocked or incomplete runs exit nonzero.

```sh
scripts/fabric_pr_ci.py --pool --resume "$recent" --resume "$earlier"
scripts/fabric_pr_ci.py --pool --resume "$recent" --retry 123-dashboard
```

Use existing results directories in priority order. The first matching
check for an identical merge is linked into the new run. Keep the referenced
directories. Inspect the job with `fabric inspect JOB --json` before using
`--retry PR-CHECK` for a confirmed failure or admission refusal. Lost jobs
stay incomplete.

## Existing private Bazel execution

The following profile is for hosts running the NativeLink infrastructure.
Fabric guests use their own Bazel configuration and do not load the
submitter's home configuration.

The repository always expands its `tracedecay` Bazel configuration, which
selects the pinned Rust toolchain. Add the following to the host's
`~/.bazelrc` to extend that profile with private execution settings:

```bazelrc
build:tracedecay --config=rbe-linux
build:tracedecay --config=fleet
build:fleet --remote_executor=grpc://YOUR_PRIVATE_SCHEDULER:50051
build:fleet --remote_cache=grpc://YOUR_PRIVATE_SCHEDULER:50051
build:fleet --remote_instance_name=main
build:fleet --remote_local_fallback
```

Every new TraceDecay worktree inherits this host profile automatically. Other
repositories do not select it. Without a host extension, including under
`--nohome_rc` in CI, the repository still selects the pinned toolchain and
builds locally.
The ignored `.bazelrc.local` remains available for later per-checkout overrides;
command-line options take precedence over rc settings.

## Workstation and remote CPUs share one scheduler

The repository's `fleet` profile sends Rust compilation and test actions to
NativeLink. A workstation enrolled as a NativeLink worker contributes its CPU
and memory alongside the other workers. In this setup, Bazel's `remote` label
means execution through the shared scheduler; it does not mean execution only
on another physical machine. Ubuntu-main coordinates the pool, while both
Ubuntu-main and the enrolled Omarchy workstation can execute Linux actions.

Use the normal `bazel build` and `bazel test` commands with the host profile
above. No per-command Rustc or TestRunner strategy overrides are needed. The
scheduler admits actions against each worker's advertised capacity and action
requirements. Keep CPU counts, memory limits, in-flight action limits, private
addresses, and the client's `--jobs` queue depth in host configuration. A queue
deeper than the available worker slots lets the shared scheduler distribute
ready actions; it does not increase the workers' admission limits. Dependency
chains and memory-intensive links can still leave CPUs idle.

Do not add a competing local dynamic branch on a workstation whose cores are
already enrolled in that pool: Bazel and NativeLink would independently admit
work against the same machine. Dynamic execution is useful for a client that
is not itself a fleet worker, such as a GitHub-hosted runner. That client's
later `.bazelrc.local` can select dynamic strategies with its own resource
limits, as the CI setup does for Rust compilation and eligible tests. Dynamic execution races duplicate local
and remote copies; it is not a partition of work between the machines.

Verify distribution using executed-action worker identities or worker metrics,
not the coordinator address, cache hits, or Bazel's aggregate `remote` count.
Changing a worker's advertised capacity requires measurement on that host;
repository settings cannot safely infer its available CPU or RAM.

Use `rbe-linux` on Linux x86_64 clients, or `rbe-macos` on Apple Silicon macOS
clients. Windows x86_64 clients use `rbe-windows` with MSVC 14.44.35207
mapped to `V:/VC` and Windows SDK 10.0.26100.0 installed on both client and worker.
CI offloads Windows Rust compilation/linking while running build scripts and
tests on its hosted runner. These configurations attach `OSFamily` and `cpu_arch` execution
properties and matching Bazel constraints to the host platform. The scheduler
must match those properties exactly; Linux and macOS binaries require their
respective execution hosts. Set `--jobs` in the local configuration when the
pool's capacity calls for a limit. Bazel otherwise chooses its normal local
resource limits.

The Linux configuration selects the pinned
[`hermetic_cc_toolchain`](https://github.com/uber/hermetic_cc_toolchain)
compiler, headers, linker, and glibc 2.31 baseline. This allows Ubuntu and Arch
workers to execute the same C/C++ and Rust linking actions without depending
on the client's system compiler. Its writable compiler cache is
`/tmp/zig-cache`. The macOS configuration retains the native Apple toolchain
and SDK; macOS workers must provide the same Xcode and SDK installation as the
client. Worker system tools used by build scripts, such as `sh`, CMake, Perl,
and Git, must also be installed.

A Windows worker must run NativeLink natively; WSL cannot execute MSVC actions.
Use a service account without administrator privileges and keep its binary and
configuration read-only to that account. Its CAS and action directories must be
writable, including the parent of `work_directory`: NativeLink deletes and
recreates that directory at startup, so permissions granted only to the old
child directory are lost. Enable Windows long paths and unprivileged symbolic
link creation for Bazel input trees. Map the existing VC installation with
`subst V: <Visual-Studio-directory>` in the worker's service session; mapping it only in an
interactive session does not make the drive available to the service. The
worker initiates its scheduler and CAS connections through Tailscale and needs
no public listener.
Rust tests carry pinned Node, Rust Analyzer,
compiler libraries, and Rust sources in their declared runfiles. Test launchers
create private home and tool-state directories under `TEST_TMPDIR`; they do
not use the initiating machine's home or rustup installation. Remote Rust tests
reserve four CPU units and default to four harness threads.

Linux process isolation must mount `/proc` for the action's PID namespace.
A private PID namespace paired with host procfs makes process identity and
open-file checks incorrect. The action also needs normal signal delivery and
orphan reaping; an ordinary test executable should not become PID 1. Verify
these properties when configuring a worker, including action timeout cleanup.

Use a short, dedicated action work directory. The complete daemon socket path,
including the action UUID, temporary fixture home, and `.tracedecay/daemon.sock`,
must be shorter than 104 bytes on macOS and 108 bytes on Linux. Validate the
full path from an executed test; checking only the work directory misses this
limit. Worker sandboxes must allow Unix socket bind/connect inside the owned
action directories. On macOS, give the CAS and action trees matching sandbox
rights, including Unix socket permissions: macOS rejects hardlinks between
paths with different sandbox rights even when both allow file reads and writes.
Verify a CAS-to-action hardlink under the actual worker profile before starting
the worker. Scope these permissions to the worker-owned trees.

Keep action `TMPDIR` on the same writable filesystem and mount as
compiler outputs: a separate temporary mount can make Rust's artifact renames
fail with `EXDEV`. The action root may be separate from the CAS cache, but must
remain on the intended build volume.

NativeLink's macOS directory cache uses APFS `clonefile` automatically, with a
hardlink fallback. For many actions sharing a large toolchain, enable
`directory_cache.experimental_subtree_caching` so unchanged subtrees can be
prepared once and cloned across different action roots. Size `max_entries` and
`max_size_bytes` for subtree entries as well as roots; nested entries count their
logical sizes even when APFS shares their physical blocks. Confirm nonzero
`clonefile_hits` and `subtree_hits` in the directory-cache summary on a real run.
When input preparation stalls with little network activity, inspect local disk
throughput and the external drive's negotiated USB speed before tuning RPC limits.

See [CI fleet configuration](ci-remote-builds.md) for hosted runners, dynamic
execution, and restricted Tailscale enrollment.

Verify the real workload with local fallback and cached results disabled:

```sh
bazel test //scripts:rust_test_environment_probe --noremote_local_fallback --noremote_accept_cached --nocache_test_results --test_output=errors
bazel test //crates/tracedecay-code-extraction:unit_test --noremote_local_fallback --noremote_accept_cached --nocache_test_results --test_output=errors
bazel test //crates/tracedecay-query:index_bench_workload --noremote_local_fallback --noremote_accept_cached --nocache_test_results --test_output=errors
```

The first target exercises isolated homes, declared Node, a real Rust Analyzer
LSP request, and offline compiler tests/doctests; the second compiles and runs the native grammars, and the third
reads the committed corpus from test runfiles after changing directories.
Use Bazel's execution log or the scheduler's worker metrics to confirm which
machine executed actions; a remote cache hit alone does not prove execution.

The `code_index_chunks --run` benchmark defaults to
`TEST_UNDECLARED_OUTPUTS_DIR/result-provisional.json` under `bazel test`, so
Bazel retrieves the result with the test's undeclared outputs. Under
`bazel run` it writes to
`benchmark_data/query-code-index/result-provisional.json` in the source
workspace. An explicit `--output PATH` always selects the destination.
