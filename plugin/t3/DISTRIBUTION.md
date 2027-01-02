# Distributing the T3 feature release

`package.ts` turns one native build into an offline T3 distribution. It also writes a
pinned companion manifest that lets a T3 execution host install the matching addon
from a URL.

## Portable feature SDK

A host maintainer can export the feature SDK from an installed T3 checkout with
`node scripts/export-feature-sdk.ts /path/to/new-sdk`. Transfer the directory with
relative symlinks intact. Use a trusted export from the host revision you intend
to run. The SDK contains executable build tools. Its descriptor checks the host
API, platform, CPU, Linux libc and installed React and Effect versions before
loading platform-specific tools. It does not authenticate the producer. Use
the same build platform and Linux libc as the exporter.

For a single archive, run these commands in a T3 checkout that includes
the feature SDK packer. Use a clean checkout of the intended host revision
and a new output directory.

```sh
node scripts/pack-feature-sdk.ts "$OUTPUT/sdk-archive" --revision "$(git rev-parse HEAD)"
node scripts/check-feature-sdk-archive.ts "$OUTPUT"/sdk-archive/*.tgz
```

For a trusted archive, set `ARCHIVE` to the downloaded file and `SDK_PIN` to
its SHA-256 from the producer. Extract with tar to preserve the package links.
An npm install discards those links.

```sh
test "$(shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)" = "$SDK_PIN" || exit 1
sdk_dir=$(mktemp -d)
tar -xzf "$ARCHIVE" -C "$sdk_dir"
T3_SDK="$sdk_dir/package"
```

From the TraceDecay root, run `pnpm install --frozen-lockfile` for the shared
dashboard source dependencies. The T3 distribution builds its own web remote
and needs no standalone dashboard tarball or profile installation.

Build the native addon with Bazel, or supply a prebuilt addon and its trusted digest
with `--addon` and `--addon-sha256`. From the TraceDecay root, with Node 24.2 or
newer, set `T3_SDK` to the exported directory and `OUT` to an empty directory.

```sh
node plugin/t3/build.ts "$T3_SDK" --engine --dist "$OUT/build"
node plugin/t3/package.ts "$T3_SDK" "$OUT/release" --dist "$OUT/build"
# Use the sha256 printed by the producer, verified through your release channel.
node plugin/t3/distribution.ts install "$T3_SDK" "$OUT/installed" "$PIN" "$OUT/release"
node plugin/t3/qualification.ts smoke "$OUT/release" "$PIN"
```

The build prepares the plugin's local dependency links. Run `build.ts "$T3_SDK"
--prepare` before packaging or installing in another clean TraceDecay checkout.
The build, package and offline install steps work without an application checkout.
The T3 host integration tests still need an installed host. To test export and
relocation against that host, run `TD_TEST_SDK_EXPORT=1 T3_ROOT="$T3_ROOT" node
--test plugin/t3/test/host/sdk.test.ts`.

## Layout

```
<distribution>/
  federation-artifacts.json      server-only companion, pinned by SHA-256
  public/federation/installed/<inventory>/web/...      browser remote only
  plugin-artifacts/
    installed/<inventory>/inventory.json
    installed/<inventory>/files/{node,web,resources/...}
    lock.json, selection.json    selected installations only
```

`public/` holds the web remote and the license and attribution files. Each
inventory pins `web/LICENSE`, `web/NOTICE` and `web/LICENSE-APACHE-2.0` in
the installed store so both the offline distribution and browser copy include them.
The Node remote, the worker helper and the
compressed addon stay under `plugin-artifacts/`. The companion sits outside
`public/`, so the browser never receives it.

Native builds require a T3 host that supports gzip staging for project worker
data. The companion requires size and SHA-256 pins for both the compressed and
expanded addon. T3 expands the verified addon once per release registration into
its private worker staging directory. Concurrent project workers and replacement
children load that same read-only file. T3 removes it when the registration
closes and reclaims abandoned staging after a host crash. A fresh host
registration expands the addon again.

## Companion manifest

```ts
{
  format: 1,
  pluginId: string,
  releaseId: string,
  variants: Array<{
    platform: "darwin" | "linux",
    architecture: "arm64" | "x64",
    libc?: "glibc" | "musl",       // Linux only
    minNapi: number,               // Node-API level of the addon
    release: FeaturePluginRelease, // prepared release: installed web entry, target resources
    inventorySha256: string        // plugin-artifacts/installed/<this>/inventory.json
  }>
}
```

The file is canonical JSON: keys sorted, no whitespace, variants ordered by target.
The pin is the SHA-256 of its exact bytes. Offline packaging and installation
use T3's public companion checks. TraceDecay additionally requires a canonical
manifest and the exact `query-v3` worker and addon declarations. Each variant's release hashes to the
`descriptorSha256` that T3's lock expects. Each inventory hashes to its directory
name.

The target identity comes from the addon bytes. `distribution.ts` reads the
Mach-O, ELF or PE header for the platform and CPU. For Linux it reads the C
library from the addon's `DT_NEEDED` and interpreter entries. Windows x64
requires a PE32+ DLL and omits libc.
Packaging fails if the addon disagrees with its declared worker resources, or if the
C library is missing or ambiguous. `minNapi` is the `NAPI_VERSION` that `engine/node/BUILD.bazel`
defines for the C host. The current value is 8.

A companion holds one release. Every variant must have the same plugin ID, release
ID and descriptor, apart from its installed web entry and its worker resources. Two
variants cannot share a target.

## Produce one target

Use a native runner for each execution target. Start from the same TraceDecay
revision and the same compatible T3 checkout with JavaScript dependencies
installed. Run these commands from the TraceDecay root with Node 26.14.0.
Export `T3_ROOT` pointing to the T3 checkout and set `OUT` to a private, empty working directory.
For example, on a Linux x64 runner with glibc use the following commands.

```sh
export TARGET=linux-x64-glibc
bazel build //engine/node:addon
export TD_BUILD_DIST="$OUT/build"
node plugin/t3/build.ts "$T3_ROOT" --engine --target "$TARGET" --dist "$TD_BUILD_DIST"
node plugin/t3/package.ts "$T3_ROOT" "$OUT/release" --dist "$TD_BUILD_DIST" --target "$TARGET"
pnpm exec rstest run --root plugin/t3 test/release/distribution.test.ts test/release/package.test.ts
```

On a Windows x64 runner with MSVC, use `bazel build --config=ci-windows
//engine/node:addon` and set the target to `win32-x64`.
Keep the directory containing Git for Windows on the execution host's PATH.

The build loads the actual addon and checks the worker contract. For a trusted
prebuilt addon from the same sources, replace the Bazel step by adding
`--addon "$ADDON" --addon-sha256 "$ADDON_PIN"` to the build command. Use the
SHA-256 of the **uncompressed** Node library from the build system. The pin,
binary type, CPU, libc and runtime Node-API checks precede loading. The target
argument asserts the intended runner. It cannot cross-compile or relabel bytes.

The optional `--dist` selects a new build directory. Without it the scripts
use `plugin/t3/dist`. A native build records the canonical descriptor in
`release.json` and binds its digest, target, Node-API level and every emitted
Node and web asset to `native-build.json`. The packager checks the copy it
will ship, including both worker resources. Rebuild after any change, including
a change to the release ID. A development build without `--engine` can read
saved decisions and summaries. It is not a release: `package.ts` refuses to
package it, and no JavaScript-only companion is shipped. The
[JS-only test](test/host/jsOnlyRelease.test.ts) assembles one with T3's artifact
store to check that a native release's records stay readable without the engine.

Keep the printed lock, target and **companion** SHA-256 with the build evidence.
Keep each release and pin immutable. Commits share `identity.releaseId` in
`src/schema.ts` until a pin publishes it. The first change after that to
anything a companion is built from must set the next ID. The
[release test](test/release/release-candidate.test.ts) compares the checkout with the
commit of the newest pin and fails until it does. Per-target
bundles must agree on the release, worker helper and protocol. The addon,
platform declarations, inventory and installed web entry can vary.

## Merge and install

On a separate packaging machine, first run
`node plugin/t3/build.ts "$T3_ROOT" --prepare` to link the T3 dependencies.
Use one trusted companion pin and directory per input. The merge checks the
pins before parsing, checks each selected inventory through T3's artifact store
and rechecks the native headers against the manifest. It emits a new pin for the
combined companion. A merged source has no selected lock or selection.

```sh
node plugin/t3/distribution.ts merge "$T3_ROOT" "$OUT/combined" \
  "$MAC_PIN" "$MAC_RELEASE" "$LINUX_PIN" "$LINUX_RELEASE"
```

For offline installation, transfer a single-target or combined source with its
companion and the matching `plugin-artifacts/installed/` tree. Obtain the
trusted companion pin separately. Run the following on the execution host
with the same packaging tools. The source can be read-only. The command
installs only the matching inventory, recreates the browser tree, lock and
selection, and preserves the exact companion bytes and pin.

```sh
node plugin/t3/distribution.ts install "$T3_ROOT" "$OUT/installed" "$PIN" "$SOURCE"
```

### The T3 that a release needs

TraceDecay needs a T3 that shares its file index, bounded checkout byte reader,
and scoped Git evidence with plugins. The engine declares the worker protocol
`query-v3`. A T3 without that protocol refuses the whole
manifest, whether it comes through `plugins feature enable`, the companion catalog or
the `install` command above. There is no build or fallback for such a host, and no
command rewrites a manifest to fit one. Update T3 first, or keep the
TraceDecay release that is installed. Hosted review cleanup and project fact reads
also require T3's project storage scan API. Use the host revision pinned by the
[qualification workflow](../../.github/workflows/td-remote-t3-bazel.yml) or a
newer host with both APIs. The standalone CLI and server need no T3.

Bramblewick is a live screen view, so TraceDecay also needs a T3 whose screen
declaration has `view`. The build and the installer refuse an older T3.

Project Memory also requires a host that supports project collection revision
notifications (`projectStorageWatch: "1"`). The host and companion installer
refuse a release that requires this capability if it is missing.

T3 nightly 463 and earlier nightlies can select TraceDecay for T3's own project memory and
conversation summaries. Releases after beta.153 no longer provide those services, and
these nightlies have no fallback while TraceDecay is selected. Update T3 first, stay on
beta.153, or clear both choices in T3's plugin settings before you update TraceDecay.

For a hosted source, use the [verified release process](#stage-a-verified-hosted-release).
Give T3 the credential-free HTTPS manifest URL and the separately trusted pin.
Choose the target T3 profile with `--base-dir`. Staging verifies the bytes without
changing activation.

```sh
node "$T3_ROOT/apps/server/src/bin.ts" plugins feature stage "$URL" --manifest-sha256 "$PIN" --base-dir "$PROFILE"
node "$T3_ROOT/apps/server/src/bin.ts" plugins feature enable "$URL" --manifest-sha256 "$PIN" --base-dir "$PROFILE"
```

Restart T3 to load the new selection. T3 can reuse a verified companion
offline for the same profile and pin. Use `plugins feature status` to inspect
the selection. If a previous selection is available, use `plugins feature rollback`
with the same `--base-dir` and restart. Rollback restores a selection and leaves
application data and migration history in place. Verify that both releases
support the same host and storage versions before switching.

Only the checkout host chooses the native addon. Browsers and paired phones
use the selected web assets. A local package, merge or offline install uses a
new directory and publishes it by rename after verification.

## Target selection and recovery

- Use `darwin-arm64`, `darwin-x64`, `linux-x64-glibc`, `linux-arm64-glibc`,
  `linux-x64-musl`, `linux-arm64-musl` or `win32-x64` only on a matching runner. These
  are recognized target names. Each needs a real successful native build,
  installation and runtime test before advertising it. The automated ELF and
  merge fixtures alone establish no runtime support. Ambiguous ELF libc,
  universal Mach-O and 32-bit libraries are refused.
  [Qualify every target](#qualify-every-target) before publishing a companion.
- T3 allows 64 MiB per file and 512 MiB across installed companion inventories.
  A companion manifest is limited to 8 MiB. The expanded addon is limited to 192 MiB.
- On a mismatch, check the execution host and the trusted release pin. Never
  rewrite a manifest to fit a host. A host without a published target is not
  supported. For Linux ARM64, check that the selected release includes
  `linux-arm64-glibc`. Earlier releases only support `darwin-arm64`, `linux-x64-glibc` or
  `win32-x64`. Browsers and paired clients on other hosts can connect to it.
- After an interrupted URL acquisition, repeat the same command. T3 reclaims
  the abandoned activation lock. A corrupt download
  cannot replace the selected release. Keep the previous installation selected
  until verification of the separate candidate succeeds.

## Check the browser renderer

The street uses WebGL 2. Chromium selects its graphics backend by default.
On a headless Linux host with NVIDIA Vulkan drivers, run the panel tests
with the prepared T3 checkout and emitted web build.

```sh
TRACEDECAY_TEST_WEBGL=nvidia T3_ROOT="$T3_ROOT" pnpm exec rstest run --root plugin/t3 --pool.maxWorkers 1 \
  test/panels/panel.test.ts test/panels/panelSelection.test.ts
```

This mode requests ANGLE Vulkan, reports the WebGL renderer and fails if
Chromium falls back to software. It requires no CUDA toolkit. On macOS,
set `TRACEDECAY_TEST_WEBGL=metal` to check that Chromium selected Metal
without forcing the backend. Both checks probe WebGL 2 in the test browser
before mounting the panel.

For the installed web build, set `TRACEDECAY_WEB_DIST` and
`TRACEDECAY_INSTALLED_SELECTION` as in the remote canary. Browser results
do not qualify the native worker.

## Qualify every target

A companion may name a target only after its exact inventory answered a native
query on a matching host. On each execution host, run the smoke command against
the final single-target or combined source with its trusted pin. Use the runtime
that will host the worker: the default is the current Node, `--runtime` selects
another executable, and `--electron` runs a packaged Electron binary as Node.

```sh
node plugin/t3/qualification.ts smoke "$SOURCE" "$PIN" > "$TARGET-node.json"
node plugin/t3/qualification.ts smoke "$SOURCE" "$PIN" \
  --runtime "$APP_EXECUTABLE" --electron > "$TARGET-electron.json"
```

The smoke selects the variant for that runtime's OS, CPU, libc and Node-API
level. Run it from the packaging source for that release so it can check the
declared Node-API level against the addon build. It refuses an indeterminate libc.
It checks the inventory digest, both worker files against their declarations
and the addon header against the target. It then starts the shipped `engine.mjs`
with a temporary home and no global Git configuration. POSIX runs use
`PATH=/usr/bin:/bin`. Windows uses the Git executable's directory from the
runner's PATH. The smoke submits symbol and search queries to two
synthetic Git repositories concurrently over `query-v3`. The workers
share a read-only stage and use separate homes. The receipt records the
inventory, descriptor, companion pin, runtime versions and both verified source
digests. In the checkout fixture, an impact query for `total` must also find
the call from `checkout` in the same verified source. Both projects report
`firstReplyMs` from worker launch through the first complete symbol reply and
`ms` through the full batch and worker exit. The installed host test measures
activation separately. Run the smoke again for receipts that lack impact,
first-reply timing, search or isolation evidence.

Before publishing, check each advertised runtime against the receipts from trusted runners.

```sh
node plugin/t3/qualification.ts check "$SOURCE" "$PIN" --require node receipts/*.json
node plugin/t3/qualification.ts check "$SOURCE" "$PIN" --require electron receipts/*.json
```

The check fails and names each target without a passing receipt for its
inventory and descriptor from a matching runtime at or above its Node-API level.
Merging preserves inventories and descriptors, so per-target receipts remain
valid for the combined companion. Remove an unqualified variant by merging only
qualified inputs. Never edit the companion. Receipts from emulated or foreign
hosts do not qualify a target. Verify runner provenance separately. The check
uses local records and cannot establish where they came from. Omitting
`--require` checks for at least one runtime per target. These commands require
a runtime that can execute Node scripts and do not verify a self-contained
server executable. Run `TD_QUALIFY_DISTRIBUTION="$SOURCE"
TD_QUALIFY_SHA256="$PIN" pnpm exec rstest run --root plugin/t3 test/release/qualification.test.ts`
to repeat the smoke with corrupted-copy refusals.

## Stage a verified hosted release

Run **TraceDecay T3 remotes** from `master` in `ScriptedAlchemy/tracedecay`. The
assembly job requires the same attempt's macOS arm64, Linux arm64 and x64 glibc, and
Windows x64 producers, and all three **Installed T3 companion without network** jobs.
Re-run all jobs together after a failed attempt. The producers come from the
same TraceDecay commit and T3 SDK revision. Node and Electron must match T3's
declared versions. Each receipt binds its original target manifest to the exact
inventory, descriptor and native resources. Search and symbols must succeed in
two isolated projects, and the first must verify the expected caller. Linux and Windows install the selected
inventory from the local source directory and repeat the native smoke on the
result. Those producer jobs keep network access and restart nothing. Their
native checks cover the worker running under Electron. They do not launch or
render a signed Desktop app.

### Desktop runtime prerequisites

[T3 #13](https://github.com/ScriptedAlchemy/t3code/issues/13) traced a
desktop indexing failure to a missing `web-tree-sitter` dependency in
`app.asar`. The TraceDecay worker loads the verified native addon from its
staging directory. The execution host needs Git and a compatible Node or
Electron runtime with the Node-API level declared by the selected target.
The application supplies that executable explicitly. A smoke run without
Node on `PATH` still uses this executable and Git.

The [cross-OS canary](CANARY.md#check-a-client-on-another-os) checks what
a remote web client receives. The client needs no native engine.

### Workflow coverage

Each test runs on one system. The macOS job has the GPU, so it runs every test
that draws the 3D world: `tests/graphics.txt`, project travel, the village and
the workshop, by keyboard and touch. The **Linux tests** jobs run everything
else. For the owner's pull requests they run on
[the owner's machine](../../.github/tools/xyops/README.md). They measure performance only in a run started by hand with `benchmarks`
checked. Only checks of a target's own files repeat: the engine contract, the package, both runtimes and an installed host. Run a Linux
part locally with `linux-suite.sh <native|host|evidence|installed|overhead>...`,
and set `TEST_JOBS` to run several files at once. Both live in
`.github/tools/remote-canary`.

One test needs a whole T3: `realRun.test.ts` runs from `real-run.sh` in the required Linux checks of every pull
request and every push to `master`, before the suites above.

Ready PRs that change Windows-specific paths run **TraceDecay T3 remotes on
Windows**. Its [path filter](../../.github/workflows/td-remote-t3-windows.yml)
covers Windows scripts, MSVC and Bazel settings, and the companion's Windows
qualification, cancellation and installation code. The workflow also packages
and installs the companion daily on `master` at 07:23 UTC. A failure appears in
that workflow's Actions history.

Release PRs and manual **TraceDecay T3 remotes** runs keep Windows alongside
macOS and Linux. Only eligible manual runs can assemble release candidates.

The **Installed T3 companion without network** jobs cover offline installation
and restart on Linux arm64 and x64 glibc, and Windows x64. Each starts on a new runner and
has no engine build of its own. In a release run it downloads the same artifact
that assembly consumes. `.github/tools/remote-canary/offline.sh` then limits
network access, and the limit differs by target:

- On Linux the command and all its child processes run in a network namespace
  that has only loopback.
- On Windows a firewall rule blocks outbound traffic from the Node executable
  only. That covers the T3 CLI, the runtime host and the engine worker. Git and
  every other program keep their access, so a Windows pass does not show that
  the whole machine worked offline.

The script fails unless a connection to one address works before the block and
every attempt fails inside it. Only the connection before the block is retried
after a failure.

The T3 CLI, run from source, recovers an interrupted install. Each restart is a
new Node process that loads T3's feature runtime from source over the same
profile and database. The installer test shuts down the companion's publisher
before its last restart. Other tests check that projects and checkouts stay
apart. This runtime host is not the full T3 server. The jobs do not start that
server, connect a client to it or start a Desktop app. They read no published
package and upgrade no earlier release.

**T3 companion release** uses the newest attempt that still has all four packages
and refuses it unless assembly and all three offline jobs succeeded there. A run
from before those jobs existed is refused. `stage` and `verify-hosted` cannot
see Actions jobs, so check them yourself before staging a candidate by hand:

```sh
gh api "repos/ScriptedAlchemy/tracedecay/actions/runs/$RUN_ID/attempts/$ATTEMPT/jobs?per_page=100" \
  --jq '.jobs[] | select(.name | startswith("Installed T3 companion")) | [.name, .conclusion] | @tsv'
```

Expect one `success` line each for `linux-arm64-glibc`, `linux-x64-glibc` and `win32-x64`. Download
the candidate from the successful assembly job for that run and attempt. Keep
the source revision, SDK revision, runtime receipts, and assembled bytes
together for recovery. The artifact is a staging input. Keep its reviewed
companion SHA-256 in the publisher's authenticated release record.

Three checks have different authority:

- The reviewed companion SHA-256 is the only externally trusted input to
  `stage` and `verify-hosted`. It authenticates the merged companion, which
  names every inventory, and each inventory names its files.
- `stage` and `verify-hosted` then check that `provenance.json` agrees with
  those bytes. Each pinned target needs exactly one record with its inventory,
  the TraceDecay and T3 commits and the run and attempt. The record must carry
  the original single-target companion SHA-256, which the check recomputes
  from the merged variant. Node and Electron receipts must pass for that
  inventory, descriptor and pin at the recorded versions. This shows internal
  consistency. A producer that wrote false records cannot be detected here.
- Build provenance comes only from the trusted repository and workflow. Obtain
  the artifact from that Actions run and check that its run ID, attempt and
  commit match `provenance.json`. Check the recorded Node and Electron versions
  against T3 at the recorded commit.

From the same TraceDecay checkout with the compatible T3 tooling prepared,
stage the downloaded candidate in the release store. The store must already
exist and be writable only by its release publisher. Use the same store for
all attempts to stage a given release ID.

```sh
node plugin/t3/release-candidate.ts stage "$CANDIDATE" "$RELEASE_STORE" "$REVIEWED_PIN"
```

Staging writes `provenance.json` as canonical JSON, so input formatting such
as a trailing newline is normalized. On retry, staging compares the companion,
inventories, assets and canonical provenance against the bytes already stored
under that release ID. Provenance names the run and attempt. Assembling the
same targets again in another run or attempt changes the canonical provenance
and is refused for an existing release ID. Keep the existing release and
produce a new ID for changed bytes.

[Publish the release](#publish-a-release) to npm. To serve it from your own HTTPS
origin as well, put the staged `assets/` directory at a write-once versioned
path, with no redirect or mutable alias, and check that origin:

```sh
node plugin/t3/release-candidate.ts verify-hosted "$STAGED_RELEASE" "$MANIFEST_URL" "$REVIEWED_PIN"
```

This reads the manifest and every inventory and file from the HTTPS origin
and verifies the received bytes. Then use the pinned installer rehearsal
below against the exact staged candidate and the previous approved release.
On a compatible host, run `distribution.ts install` on both staged asset
trees with their independently reviewed pins before passing the resulting
directories to the rehearsal. The installer recreates the test's selected
store and preserves the original companion and selected inventory bytes.
Verify clean acquisition, failure, upgrade, offline restart and rollback in a
disposable profile. Require the installed browser journeys to pass before
approving the release. Track coverage separately for each advertised desktop
and browser environment.

After verification, record the exact manifest URL beside the reviewed SHA-256
in the host's own pin configuration. Take the SHA-256 from the release's
`t3-companion.json` below, never from the origin that serves the assets.

## Publish a release

Merging the release PR publishes the companion. Nobody records hashes or starts a
workflow. Each GitHub release whose companion is on npm has a
`t3-companion.json`, which names the release ID, the TraceDecay commit, the
companion SHA-256 and the npm integrity of each package:

```sh
gh release download v1.0.0-beta.N --repo ScriptedAlchemy/tracedecay --pattern t3-companion.json
```

The file is added last, after the packages passed the rehearsal from npm, and is
never replaced. T3's plugin catalog reads it from public releases. Releases up to
`v1.0.0-beta.152` have none. For those, and to find the release that an upgrade
starts from, `node scripts/companion-publication.mjs previous <next-tag>` rebuilds
the same record from npm and verifies who published every package.

The companion has the same version as the standalone app. Release Please sets
it, also in `releaseId` in `src/schema.ts`, so nobody edits it by hand. Release
`tracedecay-v1.0.0-beta.147` is version `1.0.0-beta.147` of these packages.
Versions 42 to 44 on npm come from an older counter.

| Host | Package |
| --- | --- |
| macOS arm64 | `@tracedecay/t3-companion-darwin-arm64` |
| Linux arm64, glibc | `@tracedecay/t3-companion-linux-arm64-glibc` |
| Linux x64, glibc | `@tracedecay/t3-companion-linux-x64-glibc` |
| Windows x64 | `@tracedecay/t3-companion-win32-x64` |

Each one holds the same `federation-artifacts.json` and `provenance.json`, and
only its own target's files. npm never lets a published version change and
records which workflow run built it. Packing the same candidate again with the
same npm gives the same bytes. If they differ, publication stops.

1. Release Please tags the merged release PR. It starts the standalone release and
   **TraceDecay T3 remotes** on that tag.
2. The remotes run builds and qualifies all four targets, runs the Linux tests and
   three offline installs, and assembles the result. It uploads Actions artifacts,
   which anyone signed in to GitHub can download. A run reuses an engine that an
   earlier run compiled from the same inputs. `provenance.json` names the commit
   that compiled it as `engineRevision`.
3. The standalone release and the remotes each start **T3 companion release** when
   they finish. It stops with a notice while the other can still finish, so the
   later one continues. It fails when no remotes run of the tagged commit
   qualified and none is running.
4. It merges the four targets, checks every Node and Electron receipt and packs the
   npm packages. It compares them with npm, then rehearses installation, upgrade
   from the previous published companion, offline restart and rollback on each
   target.
5. It publishes those same files through npm trusted publishing, which adds their
   provenance. Both are permanent.
6. It downloads the packages from npm, verifies their provenance and repeats the
   rehearsal. Then it adds `t3-companion.json` to the GitHub release.

An npm owner must [register each package name](../../docs/RELEASE-AUTOMATION.md#first-npm-publication-owner)
before its first release and connect it to GitHub OIDC in the two days before,
since an unused trusted publisher expires. Step 4 stops if a name is missing. It
cannot verify the trusted publisher.

A failed step is safe to repeat with **Re-run failed jobs** or with:

```sh
gh workflow run t3-companion-release.yml --ref master -f release_tag=vX.Y.Z-beta.N
```

It runs the tag's own scripts, so the tag has to contain
`plugin/t3/release-candidate.ts`. It publishes the packages that are missing and
skips those that already have these bytes. The first package must be visible on
npm with the exact rehearsed bytes before any other target can publish. Once npm
shows that package, a fresh workflow run resumes from its attested remotes run
and attempt. While npm still hides an accepted package, wait for it to appear or
re-run the original failed job.
The publisher refuses conflicting bytes or a superseded version and checks the
dist-tag after npm shows the uploads. Publications of one package family wait for
each other, and each waiting job reads the registry again when its turn comes. If
a publish job is cancelled or times out after npm accepted a package but before
npm shows it, the next version's job cannot see that package, so the tag can still
move back; the check after upload reports this only for a job that is still
running. If the original run's artifacts expired, ship the next version.

## Install a published release in T3

T3 installs a companion from a directory or an HTTPS address, always under the
manifest SHA-256 that you give it. Take `PIN` from `companionSha256` in the
release's `t3-companion.json`. Both forms below work with current T3.

Unpack the package for the T3 server's platform and pass the directory:

```sh
npm pack @tracedecay/t3-companion-darwin-arm64@42.0.0
tar -xzf tracedecay-t3-companion-darwin-arm64-42.0.0.tgz
t3 plugins feature enable ./package --manifest-sha256 "$PIN"
```

Or pass the address of a public mirror that serves the files of an npm package
without redirects. T3 checks every file against the pin, so the mirror cannot
change what it installs, only fail to serve it:

```sh
t3 plugins feature enable https://cdn.jsdelivr.net/npm/@tracedecay/t3-companion-darwin-arm64@42.0.0/ \
  --manifest-sha256 "$PIN"
```

T3's `T3CODE_FEATURE_COMPANION_CATALOG` takes the same address and pin, which
puts the release in its **Feature companions** settings. The address names one
platform, so a catalog belongs to one server.

T3 cannot read the registry's `.tgz` address itself. That needs one change in
its `FeaturePluginInstaller.acquireCompanion`: when an HTTPS source ends in
`.tgz`, download it within a size limit, unpack it in memory and hand its files
to the existing `acquireCompanionArtifact`. The pin already covers every byte.

## Verify a published release

From a TraceDecay checkout prepared for the matching T3 host, download the
release's `t3-companion.json` as `pin.json`.

```sh
node plugin/t3/release-candidate.ts verify-packages pin.json "$OUT/candidate"
node plugin/t3/distribution.ts install "$T3_ROOT" "$OUT/installed" "$PIN" "$OUT/candidate/assets"
```

The first command downloads all packages in the pin, checks each against its pin
before unpacking it, joins them and repeats the candidate review. To check
unpublished packages, add the folder that holds them. `$OUT/candidate/assets` is also a
directory that `t3 plugins feature stage` and T3's CLI archive builder accept.

npm records who built each package. The release workflow checks it with
`gh attestation verify`; `npm audit signatures` checks an installed copy.

Rehearse the installer against those bytes with a prepared T3 host. Open the
previous release the same way for `TD_PREVIOUS_DISTRIBUTION`. Leave both
previous variables unset when the previous pin has no package for this host.
For example, Linux arm64 starts with a clean install after beta.152.

```sh
T3_ROOT=/path/to/t3code TD_CANDIDATE_DISTRIBUTION="$OUT/candidate/assets" TD_CANDIDATE_SHA256="$PIN" \
TD_PREVIOUS_DISTRIBUTION="$OUT/previous/assets" TD_PREVIOUS_SHA256="$PREVIOUS_PIN" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/publishedCompanion.test.ts
```

The T3 CLI installs the opened files from a temporary loopback HTTPS origin,
laid out like the mirror address above.
The rehearsal covers clean installation, interrupted and corrupt downloads,
wrong pins, unsupported hosts, upgrade, offline restart and rollback. It runs
on macOS and Linux. The Windows job installs and queries the native worker
without T3.

## Select a release or roll back

For an external T3 server, keep the two distributions in separate directories.
Set `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` to the chosen distribution's
`plugin-artifacts/` directory and serve its matching `public/` files. Clear
explicit `T3CODE_FEATURE_PLUGINS`, `T3CODE_PLUGIN_ARTIFACT_STORE`, and
`T3CODE_PLUGIN_ARTIFACT_LOCK` overrides to use the package's selection and
lock. Select one release of `tracedecay/workspace` per T3 process.

Packaged T3 Desktop sets `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` to its
bundle's `plugin-artifacts/` directory when launching its local backend,
overriding any value inherited from the launch environment. To select a
different bundled release, use the Desktop build that includes that release
and its matching web assets.

Before rolling back, choose **Stop review** for each pending decision review
and **Disable summaries** in each thread where you enabled them. A provider
may already have accepted an in-flight request. Stopping it cannot guarantee
that the provider will cancel the charge.

To roll back, stop T3 and restart with the same profile. For an external server,
select the previous distribution's artifact store and matching public files.
For T3 Desktop, start the build that bundles the previous release. The profile
owns project data and delivery receipts. T3 refuses access to a project collection
if the selected release falls below the collection's persisted reader compatibility floor.

If the previous release cannot display summary history or stop pending work,
reopen the same profile with the compatible release. Check the review status
and summary history before starting another request. An interrupted request
may have reached the provider. Check the provider’s usage records before
trying again.

V9 uses project worker version 12. Build the matching addon and helper
together. Use a T3 host with verified gzip staging, repository-bound project
workers, scoped descendant reads and the delegation index. Regenerate the
selection after rebuilding. An old running host cannot verify this release.

V5 through v8 use project worker version 11. Use a T3 host with the file preview action,
validated project reads, a checkout-bound task query, provider generation,
provider selection revisions and compaction metadata. Keep the same compatible host for upgrade and rollback.

**Before upgrading to v8**, stop pending reviews and use a T3 host that
supports project derivations and the `derived-state.erase` intent. Earlier
hosts cannot process the new retraction command. Keep the compatible host
when rolling back. V8 clears matching assisted-review snapshots in the same
project as part of a new retraction. Installing v8 does not repeat earlier
retractions, and an older plugin will not clear these snapshots.

**Before upgrading to v7**, stop pending generation work and shut down T3.
Keep the existing profile authoritative. Use a host with provider dispatch accounting
and migration 153. Keep that host when selecting an earlier plugin. An
older host may refuse the newer database.

The first summary access in a thread upgrades its summary state to version 2.
Earlier plugins cannot read or publish summaries for migrated threads. Select
v7 again to restore access. Keep older writers away from untouched threads.
If an old writer has already discarded history pointers, records without
verifiable consent remain unavailable. Preserve the original store for
review. Starting a new opt-in cannot recover earlier consent.

**When upgrading to v6**, select the connected provider and model again.
V5 selections lack the revision that T3 checks before dispatch. Select again
if the account or route changes. If T3 cannot establish account identity,
a host restart or instance replacement also invalidates the selection.
HTTP generator settings stay separate.

**Before returning to v5**, stop pending reviews and disable provider summaries
in v6. Preserve the profile and inspect any interrupted work first. V5 showed a completed v6 provider summary as stale and an interrupted
attempt as empty in the downgrade test. Returning to v6 restored the
summary and the interruption notice without repeating either request.
V5 cannot show the new review confirmation. Stopping a request cannot reverse usage already incurred. Keep the
revision-aware T3 host in place when switching plugin versions.

**Before returning to v4**, stop pending provider reviews and disable provider
summaries in each opted-in thread while v5 is active. V4 cannot interpret,
cancel or disable those settings. V4 reports both reads as unavailable. If it
drains queued provider tasks, they fail without calling an HTTP generator
with the same ID. Returning to v5 restores the settings without retrying those
tasks. V5 can show the review as pending until 60 seconds after the original
request. Cancel it in v5 before requesting another review.
An opt-in left enabled resumes on future eligible runs. An interrupted
generation may still count against usage.

**Summary rollback has limits.** V3 can treat a v4 summary as stale because it
does not understand the opt-in revision. A new publication under v3 replaces
the v4 history pointers. Re-upgrading cannot restore those pointers. V4 can
read a legacy summary only through a pointer in the current domain. It cannot
use an unbound v3 publication for a session handoff. Preserve the profile
before downgrading if you need to retain that history.

The profile cache is verified on reuse. A damaged seed can be bypassed by an
intact warm cache. A damaged cached helper makes the release unavailable even
if the seed is intact. The package test covers both a cold and a warm install.

### Test an upgrade with the previous package

After building the new native release, run the following command from the
TraceDecay root. Choose the previous single-target distribution for the same
platform, its independently recorded manifest SHA-256 and a stock T3 host
that supports both releases.

```sh
T3_ROOT=/path/to/t3code TD_PREVIOUS_DISTRIBUTION=/path/to/previous-release \
  TD_PREVIOUS_SHA256="$PREVIOUS_PIN" pnpm exec rstest run --root plugin/t3 test/release/package.test.ts
```

CI archives omit the `public/` tree. Unpack one, then use
`distribution.ts install` with its pin and point `TD_PREVIOUS_DISTRIBUTION` at
the installed directory.

Companions are published on npm as `@tracedecay/t3-companion-<target>`.
On 2026-12-21 every case in the package test passed on macOS arm64, over two
runs, upgrading from a retained CI build of `tracedecay-v36` (`2ed44e4b96`, pin
`1247470409b6`) to `tracedecay-v40` and back. That artifact expires on 2027-01-02. To replace it, use a published
release that keeps these available:

- its manifest and inventory files, unchanged, for each target
- its manifest SHA-256, recorded apart from the files
- the T3 revision it was built against
- a release ID that no later build reuses

The test refuses a reused release ID. It starts three processes with a shared
temporary profile. The previous release saves a cited decision and delivers it
once. After a file edit, both the candidate and the previous release must
identify the changed citation, preserve the original receipt and refuse a
second delivery. This checks plugin compatibility on one host schema. It does
not cover moving from the fork database, which has no importer.

### Rehearse the pinned installer

The macOS integration job packages the existing native build and uses the
same SDK and addon to build a disposable prior release with a distinct
`-fixture-prior` ID. It records both manifest pins and requires the whole
package suite to run. This tests the installer lifecycle with current code.
Compatibility with a shipped release still requires its original bytes.

For the full acquisition test, supply the two original distributions and
their independently recorded pins. Use a host compatible with both. Run
from the same build environment as above.

```sh
T3_ROOT=/path/to/t3code TD_PREVIOUS_DISTRIBUTION="$PREVIOUS" TD_PREVIOUS_SHA256="$PREVIOUS_PIN" \
TD_CANDIDATE_DISTRIBUTION="$CANDIDATE" TD_CANDIDATE_SHA256="$CANDIDATE_PIN" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/package.test.ts
```

The test uses OpenSSL to generate a temporary loopback certificate trusted
only by the CLI child processes. It serves the pinned bytes over HTTPS, interrupts the T3 CLI
during addon acquisition and checks failed downloads, wrong pins, unsupported
CPU and Node-API requirements, retry, offline verification, native queries and
rollback. It uses a disposable profile and Git fixture. The other package tests
also exercise the current native build selected by `TD_BUILD_DIST`.
