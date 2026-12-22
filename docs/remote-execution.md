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

Run the speedrun locally from a trusted checkout. It reads public GitHub
metadata and Git refs, runs Linux checks on enrolled Fabric machines, and
writes local evidence. It never dispatches GitHub Actions or posts a result.

```sh
pnpm run pr-speedrun --dry-run
pnpm run pr-speedrun --check benchmark-harness
pnpm run pr-speedrun --pr 123 --pr 456 --check gates
pnpm run pr-speedrun
pnpm run pr-speedrun --resume "$sweep_id" --retry 123-gates
```

### Prepare the submitter

Use Node 26 and the workspace pnpm version. Two Fabric parts are involved, and
they may come from different builds:

- The SDK opens the Span. It must use the stream format of every machine in it
  (`spanWire` in Fabric's `packages/contract/src/span.ts`). Fabric refuses
  another format before it starts a guest. Link the fleet client's SDK, which
  each fleet update replaces:

  ```sh
  pnpm install --frozen-lockfile
  ln -s "$HOME/.local/share/fabric/clients/current/app/node_modules/@fabric" node_modules/@fabric
  ```

- The release contains the `application`, `client`, `contract` and `peer`
  packages that `ci/pr-sweep/pnpm-workspace.yaml` names. They need not be the
  fleet's build. They must speak the application protocol of the linked SDK, so
  move the pins and rebuild when a release no longer opens. The pinned build was
  never published. On the machine that updates the fleet, its packages are in
  `~/.local/share/fabric/fleet-update/local/<commit>/`. Copy the four named files
  to the ignored `ci/pr-sweep/fabric-packages`. The lockfile holds their
  checksums.

Build a prepared image for each architecture from trusted files with Docker
Buildx. Keep large image archives and Fabric work disks on a volume with room
for the toolchain and build caches. Set the Docker storage location before
building. Most checks run on either architecture and use ARM64 when its image
is present. The shipped CLI check needs AMD64. The ARM64 and Windows release packages
need other systems and are not part of a sweep. Without an AMD64 image it is
reported as `not-run`, and the pull request is `partial`.

```sh
for arch in arm64 amd64; do
  git archive HEAD | docker buildx build --platform "linux/$arch" --load \
    -t "tracedecay-speedrun:$arch" -f scripts/bazel/fabric-ci.Dockerfile -
done
digest() { docker image inspect "tracedecay-speedrun:$1" --format '{{.Id}}'; }
tar -C ci/pr-sweep -cf - fabric-packages | \
  scripts/dev --stdin --output sweep-release.tar ci/pr-sweep/prepare.sh \
  "linux/arm64=$(digest arm64)" "linux/amd64=$(digest amd64)"
```

Leave out an architecture you have no image or provider for.

The last command installs the isolated application dependencies in a
disposable guest, builds the Node federation remote, and seals its manifest.
Install the artifact from the directory printed by Fabric.

```sh
tar -xf "$artifact_directory/files/sweep-release.tar" -C ci/pr-sweep
```

A submitter using an exported root filesystem can set
`TRACEDECAY_CI_ROOT` (ARM64) or `TRACEDECAY_CI_ROOT_AMD64` to its absolute path
and supply `sha256:$(shasum -a 256 "$TRACEDECAY_CI_ROOT" | cut -d' ' -f1)` as
that platform's digest instead. The launcher checks the archive digest.
Set these variables in the ignored `ci/pr-sweep/.env` to keep that choice.
A provider keeps each image it has received. Send an image to a distant
provider from a machine near it, because the first session otherwise uploads
several GiB from the submitter to every provider.
Rebuild the release when the image, sweep code, or trusted scope policy
changes. Only install releases you built or verified.

### Execution and results

The command asks Fabric which Linux machines can take a guest with 4 CPUs and
16 GiB now, and opens each session on those. While none can, it waits and prints
the reason of each machine. It never uses the submitting workstation or
another Mac for checks. A provider too small for a check, such as one named
`*-origin`, runs only the application. Losing any other machine then ends
only the checks on it.

A session takes all the memory that Fabric offers on those machines until it
closes, so other Fabric jobs can wait for a long sweep.

A Fabric session runs one architecture. The first session plans every check
and runs those its architecture can. If the plan holds AMD64 checks, the
command opens an AMD64 session for them while the first one works. The two
sessions list the pull requests separately. Their results are joined only when
both tested the same merge. Otherwise the pull request is stale.

The session workspace carries plans, results and finished logs. Everything
else stays on the machine that runs a check, because each small write to the
workspace waits for the submitter. Every machine fetches the pinned commits
from GitHub, repeats the test merge and stops if the result is not the planned
commit. It also keeps its own pnpm store and Bazel caches. The application pins branch tips
from Git, verifies the fetched heads and targets, and plans from deterministic
test merges. A conflict blocks only that PR. The local runner includes
drafts. It plans fork changes conservatively and refuses to execute them in
the shared, networked workspace. Only run trusted same-repository code.
Each attempt has its own Git repository, which shares only the fetched objects.
Its edits, Git settings, hooks and refs do not reach other checks, but this is
no security boundary against malicious code.

Each attempt gets a fresh checkout, home, temporary directory and Bazel output
root on its machine's own disk. It also gets at least what a GitHub runner has:
4 CPUs that no other check uses, 16 GiB of memory and 18 GiB of disk. A check
waits while its machine is full. Without that, tests with time limits fail on
a busy machine. A machine whose disk is too small for one check reports it as
`unknown`. The log names the machine by the boot ID that the command prints
when the session opens. One machine runs all steps of a check, and
different checks can run on different machines. Each step runs in its own PID namespace. When the step exits or is
cancelled, everything it started ends too, including detached processes, so a
later step cannot use a server that an earlier one left running. The disk cache
reuses action outputs across checkouts. Closing the session discards the working
files and warm caches.

The submitter saves evidence under
`~/.local/share/tracedecay/ci/results/<sweep-id>` while the sweep runs.
The plan arrives first. Each attempt's log and updated result record follow
when that attempt ends, and the summary arrives last. AMD64 evidence is in the
`amd64` subdirectory. The top-level summary then holds the combined verdict,
and `--resume` reads both. A file still in transfer
ends in `.part`. After a dropped stream, the command continues at the last
saved byte. It gives up after five consecutive failures. Every sweep
writes a summary, which is empty when the sweep was cancelled or stopped by an
error. The command reports a result only after the summary has arrived.

Press Ctrl-C once to cancel. Running checks stop, and the command saves their
partial logs before it exits. A second Ctrl-C ends the command at once and
can lose evidence that has not arrived.

If Fabric loses a machine, the command names it and the checks that ran there
are `unknown`. The other machines continue. Resume the sweep to run the lost
checks again. If the session itself is lost, the guest and its running checks are gone. Finished
attempts that already arrived stay on the submitter. The log of an attempt
that was still running is lost, because logs are sent only after an attempt
ends. The command never restarts a sweep by itself. When the plan was saved,
it prints the ID to pass to `--resume`, which starts a new sweep in a new
session.

A step that fails while less than 1 GiB is free, on the workspace or on the
local disk of the machine that ran it, is `unknown` instead of failed. The
local disk is checked every second, so a shorter shortage can be missed. A step
that fails while the kernel kills any process of the guest for memory is
`unknown` too.

A nonzero exit gets one fresh confirmation. If the second attempt passes, the
check counts as passed, but the console and `summary.json` report it as
`passed-after-failure`, also after a resume. Resume keeps only passes and
confirmed failures whose merge, recipe, runner, image, Node and platform
identities match. It runs unknown, cancelled and interrupted checks again
from their first attempt. An earlier single failure does not count toward the
new confirmation. A check without a saved record also runs again. Resume reads
only the named sweep. If a resumed sweep is interrupted before its retained
records arrive, resume the earlier sweep instead to keep those results. Keep
the source sweep for retained logs. Explicit retries require a matching
confirmed failure. A record that contradicts the summary of its sweep is not
reused. A sweep that was interrupted or cancelled has no such summary, so resume
one only if you trust the branches it ran.

Resume sends all prior records in one message, which Fabric limits to 1 MiB.
Reasons are cut to 256 characters for that message, which leaves room for
at least 100 pull requests with every check. The saved files keep the full text.

A pull request is `passed` only when every check that applies to it ran and
passed. If some did not run, it is `partial`, and the table shows them as
`not-selected` (left out with `--check`) or `not-run` (no machine of the needed
architecture). The command exits with 0 only when every pull request passed.

GitHub and Git are checked again at completion, and once more before the results
of two sessions are joined. A changed head, target, draft or trust status makes
the verdict `stale`. If GitHub cannot be read, it is `incomplete`.

A sweep is not all of GitHub's CI. The line of each pull request, also a passed
one, names the statuses that branch protection requires and a sweep cannot run,
such as macOS, Windows and the debug CLI. The list is read from GitHub each time.
If it is empty, for example because the rules moved to a ruleset, the line says
that it is unknown. Workflow steps marked
`continue-on-error` are left out, and the plan names them.

`ci/pr-sweep/verdict.ts` holds these rules and imports nothing, so another
runner can use it with its tests.

Run the local adapter, Git, cancellation and evidence tests in the prepared
Linux guest with `scripts/dev --root "$TRACEDECAY_CI_ROOT" node --test
'ci/pr-sweep/*.test.ts'`. The guest needs Git, Node 26, Python and PyYAML, which
the ordinary development image lacks. To exercise the sealed module
independently of SDK admission, run `node ci/pr-sweep/verify-release.ts
--check benchmark-harness` in the same disposable guest as preparation. It also
resumes that sweep, and exits with 0 when the selected checks passed.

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
