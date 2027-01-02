# Try a TraceDecay remote without a beta release

The **TraceDecay T3 remotes** workflow builds a macOS arm64 companion for the exact revision named in the run summary. On a pull request this is GitHub’s test merge. The archive contains the web and Node remotes and the native worker inventory. It has no installation scripts. It does not replace the TraceDecay CLI.

Download the artifact named `tracedecay-t3-darwin-arm64-<revision>` from the run. Unzip it into a new directory and compare the archive and manifest hashes with the workflow summary. Use the T3 checkout and TraceDecay revision from that same run. Prepare the dependencies in [the build guide](README.md#build-and-check-a-development-release) first.

Run from the TraceDecay root with `DOWNLOAD` set to the unzipped directory, `T3_ROOT` pointing to the pinned host and `PIN` set to the manifest SHA-256 from the run summary.

```sh
(cd "$DOWNLOAD" && shasum -a 256 -c SHA256SUMS)
trial=$(mktemp -d)
npm install --prefix "$trial" --offline --ignore-scripts --no-audit --no-fund "$DOWNLOAD"/*.tgz
node plugin/t3/build.ts "$T3_ROOT" --prepare
node plugin/t3/distribution.ts install "$T3_ROOT" "$trial/verified" "$PIN" \
  "$trial/node_modules/@tracedecay/t3-darwin-arm64/store"
T3_ROOT="$T3_ROOT" TD_QUALIFY_SHA256="$PIN" TD_INSTALLED_TEST_STATE="$trial/state" \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$trial/verified/plugin-artifacts" \
  pnpm exec rstest run --root plugin/t3 test/release/installedHost.test.ts
```

The test creates a disposable project, activates the installed plugin and requests symbols and impact. Keep the trial directory separate from existing profiles. A successful run qualifies this archive for that test only.

## Building with a separate feature SDK

The same workflow publishes the [portable feature SDK](DISTRIBUTION.md#portable-feature-sdk) for macOS arm64. Download the artifact named `t3-feature-sdk-darwin-arm64-<T3 revision>` or use the SDK URL in the run summary. Verify the SDK archive against its own SHA-256 in that summary. Extract it with `tar -xzf` into an empty directory to preserve the relative symlinks. Use the extracted `package` directory for the build and package commands. After building, run `node plugin/t3/build.ts "$T3_ROOT" --prepare` before running the installed host tests. This connects the test harness to the host’s shared modules and leaves the built files unchanged.

## Rehearse the canary locally

The [canary test](test/release/canary.test.ts) installs the archive offline
with Node and npm absent from `PATH`. It invokes the test runtime by absolute
path. Two projects share a verified, read-only stage. The log reports archive
bytes, pinned install time and the time from worker launch to each project's
first symbol reply. The full batch also checks search and impact.

Supply the downloaded archive or use `TD_CANDIDATE_DISTRIBUTION` to pack
a single-target distribution locally. Set both previous-release variables
to test interruption, damaged or mixed files, upgrade and rollback. The macOS
job always does, with the prior release that `package-lifecycle.mjs` built.
Omit both for a first installation.

```sh
T3_ROOT="$T3_ROOT" TD_CANARY_ARCHIVE="$(ls "$DOWNLOAD"/*.tgz)" TD_CANDIDATE_SHA256="$PIN" \
  TD_PREVIOUS_DISTRIBUTION="$PREVIOUS" TD_PREVIOUS_SHA256="$PREVIOUS_PIN" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/canary.test.ts
```

### Check a client on another OS

By default a separate local process fetches the web files. For a cross-OS
run, set `TD_CANARY_WEB_CLIENT_SSH` to a trusted SSH host alias before
running the same command. The client needs Node with built-in `fetch`,
noninteractive SSH access and permission to forward a loopback port.
The test sends the client script over stdin and fails if both processes
report the same OS or if forwarding fails.

The client fetches every file in the installed public tree through the
tunnel. The test compares SHA-256 digests with the inventory and requires
404 for the server bundle, worker, addon, lock and companion manifest.
The HTTP fixture checks asset distribution only. The npm platform refusal
still uses a simulated target. Qualify native execution separately on
[each execution host](DISTRIBUTION.md#qualify-every-target).

## Optional preview URL

With the pkg.pr.new GitHub App installed for this repository and the repository variable `TD_PKG_PR_NEW=true`, non-draft same-repository pull requests also upload the tested tarball and include the URL in the run summary. The package publisher is locked under `.github/tools/remote-canary`. The default artifact path works independently of that service. No beta tag, npm publication or PR comment is required.

The **SDK conformance** workflow uploads previews of `@tracedecay/standalone` and the SDK under the same setting. The CLI preview runs on Linux x64 with glibc only, because that run builds no other engine.

To use the URL instead of downloading the workflow artifact, download the tarball into an empty directory. Compare its SHA-256 with the run summary before installing. Use the manifest pin from that same run. A moving PR URL may already refer to a newer archive.

## Check summary rollback

For the pending review test, use a separate, verified earlier installation that supports stopping a queued review. Set `TRACEDECAY_TEST_PRIOR_SUMMARY_STORE` to its `plugin-artifacts` directory and `PREVIOUS_PIN` to the trusted manifest SHA-256 from that build. Keep `PIN` and `trial` from the current installation above. Run both tests from the TraceDecay root.

```sh
T3_ROOT="${T3_ROOT:?Set the pinned T3 checkout}" TD_QUALIFY_SHA256="${PIN:?Set the current manifest pin}" \
  TD_PREVIOUS_SHA256="${PREVIOUS_PIN:?Set the prior reader manifest pin}" \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="${trial:?Set the current trial directory}/verified/plugin-artifacts" \
  TRACEDECAY_TEST_PRIOR_SUMMARY_STORE="${TRACEDECAY_TEST_PRIOR_SUMMARY_STORE:?Set the prior reader store}" \
  pnpm exec rstest run --root plugin/t3 --pool.maxWorkers 1 \
    --testNamePattern='the summary reader refuses a newer store|pending review can be cancelled across installed downgrade' \
    test/summaries/finalization.test.ts test/memory/modelReviewHost.test.ts
```

Check that both tests pass. The summary test raises the minimum reader version in a disposable database. The current release must refuse reads and settings changes, preserve the stored rows and recover the same citations when the test restores compatible metadata. Never edit a user database to lower its reader version.

The review test starts the earlier release in a separate process against the same pending review, cancels it before dispatch and reopens the current release. Both tests use controlled provider responses and check for duplicate calls. They cannot verify a provider’s bill.
