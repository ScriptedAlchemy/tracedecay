# Distributing the T3 feature release

`package.mjs` turns one native build into an offline T3 distribution. It also writes a
pinned companion manifest that lets a T3 execution host install the matching addon
from a URL.

## Layout

```
<distribution>/
  federation-artifacts.json      server-only companion, pinned by SHA-256
  public/federation/installed/<inventory>/web/...      browser remote only
  plugin-artifacts/
    installed/<inventory>/inventory.json
    installed/<inventory>/files/{node,web,resources/...}
    lock.json, selection.json    single-target distributions only
```

`public/` holds the web remote and the license and attribution files. Each
inventory pins `web/LICENSE`, `web/NOTICE` and `web/LICENSE-APACHE-2.0` in
the installed store so both the offline distribution and browser copy include them.
The Node remote, the worker helper and the
compressed addon stay under `plugin-artifacts/`. The companion sits outside
`public/`, so the browser never receives it.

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
The pin is the SHA-256 of its exact bytes. Each variant's release hashes to the
`descriptorSha256` that T3's lock expects. Each inventory hashes to its directory
name.

The target identity comes from the addon bytes, not from the machine that packages
them. `distribution.mjs` reads the Mach-O or ELF header for the platform and CPU. For
Linux it reads the C library from the addon's `DT_NEEDED` and interpreter entries.
Packaging fails if the addon disagrees with its declared worker resources, or if the
C library is missing or ambiguous. `minNapi` is the highest `napiN` feature of the
`napi` crate in `crates/tracedecay-engine-node/Cargo.toml`. The current value is 8.

A companion holds one release. Every variant must have the same plugin ID, release
ID and descriptor, apart from its installed web entry and its worker resources. Two
variants cannot share a target.

## Commands

Build the native release on each target first (`node plugin/t3/build.mjs <t3-root> --engine`).

```sh
# One target. Prints the lock, the target and the companion pin.
node plugin/t3/package.mjs <t3-root> <new-directory>

# Combine per-target distributions of the same release into one.
node plugin/t3/distribution.mjs merge <t3-root> <new-directory> <distribution>...
```

Both commands refuse an existing output directory. The merge copies each variant
through T3's `ArtifactFiles` seed install, which checks every inventory and file
again. A failed merge removes the directory it created. A merged distribution has no
`lock.json` or `selection.json`, because it selects no single target.

On the T3 side, the execution host installs one variant:

```sh
node scripts/install-plugin-artifacts.ts --manifest <https-url> --sha256 <pin> --output <new-directory>
```

That consumer is maintained in T3. The JS-only release and the local offline
installer (the `public/` and `plugin-artifacts/` output above) still work without
the companion.

## Supported targets and limits

| Target | Producer | Built and tested here |
| --- | --- | --- |
| darwin arm64 | yes | yes, real addon and worker |
| darwin x64 | yes | header detection only |
| linux arm64/x64, glibc or musl | yes | synthetic addon for detection and merge |
| win32, 32-bit, universal Mach-O | no | rejected |

- One file is at most 64 MiB and one inventory at most 512 MiB (T3 limits). The
  compressed addon is about 17 MiB.
- The uncompressed addon is at most 192 MiB.

## Recovery

- If the pin check fails, the manifest bytes differ from what was published. Fetch
  the pin again from its trusted source. Do not edit the manifest.
- If packaging or a merge fails, nothing is published, so run it again into a new
  directory.
- A host that cannot match exactly one variant reports the target as unsupported.
  Install the JS-only release, or package that target on a matching machine.

## Versioning

`build.mjs` writes `dist/release.json` beside the bundle it compiled. The file holds
the canonical descriptor for the build's resources, before installation fills in the
artifact entries. `package.mjs` recomputes that descriptor from `src/` and refuses to
package when the two differ or the file is missing. A bundle that implements worker
version 10 can therefore never ship under a version 11 descriptor. Rebuild and package
from the same sources.

The current build is `tracedecay-v7`. It keeps the plugin ID
`tracedecay/workspace` used by `tracedecay-v6`. Before shipping a different
build, set a new `identity.releaseId` in `src/schema.ts` and rebuild every
target under that ID. The native resource directory also derives from the
release ID. Keep each published release and its pin immutable.

## Select a release or roll back

Keep the two distributions in separate directories. Set
`T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` to the chosen distribution's
`plugin-artifacts/` directory and serve its matching `public/` files. Clear
explicit `T3CODE_FEATURE_PLUGINS`, `T3CODE_PLUGIN_ARTIFACT_STORE`, and
`T3CODE_PLUGIN_ARTIFACT_LOCK` overrides to use the package's selection and
lock. Select one release of `tracedecay/workspace` per T3 process.

To roll back, stop T3, select the previous distribution's artifact store and
public files, and restart with the same T3 profile. The profile owns project
data and delivery receipts. T3 refuses access to a project collection if the
selected release falls below the collection's persisted reader compatibility
floor.

V5, v6 and v7 use project worker version 11. Use a T3 host with the file preview action,
validated project reads, a checkout-bound task query, provider generation,
provider selection revisions and compaction metadata. Keep the same compatible host for upgrade and rollback.

**Before upgrading to v7**, stop pending generation work and back up the
profile with T3 shut down. Use a host with provider dispatch accounting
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
platform and a stock T3 host that supports both releases.

```sh
T3_ROOT=/path/to/t3code TD_PREVIOUS_DISTRIBUTION=/path/to/previous-release \
  node --test plugin/t3/test/package.test.mjs
```

The test refuses a reused release ID. It starts three processes with a shared
temporary profile. The previous release saves a cited decision and delivers it
once. After a file edit, both the candidate and the previous release must
identify the changed citation, preserve the original receipt and refuse a
second delivery. This checks plugin compatibility on one host schema. Moving
from the fork database requires a separate [adoption check](ADOPTION.md).
