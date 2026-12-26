# Try a TraceDecay remote without a beta release

The **TraceDecay T3 remotes** workflow builds a macOS arm64 companion for the exact revision named in the run summary. On a pull request this is GitHub’s test merge. The archive contains the web and Node remotes and the native worker inventory. It has no installation scripts. It does not replace the TraceDecay CLI.

Download the artifact named `tracedecay-t3-darwin-arm64-<revision>` from the run. Unzip it into a new directory and compare the archive and manifest hashes with the workflow summary. Use the T3 checkout and TraceDecay revision from that same run. Prepare the dependencies in [the build guide](README.md#build-and-check-a-development-release) first.

Run from the TraceDecay root with `DOWNLOAD` set to the unzipped directory, `T3_ROOT` pointing to the pinned host and `PIN` set to the manifest SHA-256 from the run summary.

```sh
(cd "$DOWNLOAD" && shasum -a 256 -c SHA256SUMS)
trial=$(mktemp -d)
npm install --prefix "$trial" --offline --ignore-scripts --no-audit --no-fund "$DOWNLOAD"/*.tgz
node plugin/t3/build.mjs "$T3_ROOT" --prepare
node plugin/t3/distribution.mjs install "$T3_ROOT" "$trial/verified" "$PIN" \
  "$trial/node_modules/@tracedecay/t3-darwin-arm64/store"
T3_ROOT="$T3_ROOT" TD_QUALIFY_SHA256="$PIN" TD_INSTALLED_TEST_STATE="$trial/state" \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$trial/verified/plugin-artifacts" \
  pnpm exec rstest run --root plugin/t3 test/release/installedHost.test.ts
```

The test creates a disposable project, activates the installed plugin and requests symbols and impact. Keep the trial directory separate from existing profiles. A successful run qualifies this archive for that test only.

## Building with a separate feature SDK

The same workflow publishes the [portable feature SDK](DISTRIBUTION.md#portable-feature-sdk) for macOS arm64. Download the artifact named `t3-feature-sdk-darwin-arm64-<T3 revision>` or use the SDK URL in the run summary. Verify the SDK archive against its own SHA-256 in that summary. Extract it with `tar -xzf` into an empty directory to preserve the relative symlinks. Use the extracted `package` directory for the build and package commands. After building, run `node plugin/t3/build.mjs "$T3_ROOT" --prepare` before running the installed host tests. This connects the test harness to the host’s shared modules and leaves the built files unchanged.

## Rehearse the canary locally

`plugin/t3/test/release/canary.test.ts` repeats the archive's offline npm and pinned install with no Node, npm or inherited configuration on `PATH`. It then checks what the workflow does not: two concurrent projects sharing one read-only stage and verified install, refusal of the package on another OS, a loopback web-only client that receives the inventoried web files and none of the server files, refused truncated, damaged, re-pinned, mixed and interrupted installs that leave the previous release working, reclaimed staging, and an upgrade and rollback. Set `TD_CANARY_ARCHIVE` to the downloaded `.tgz`, or set `TD_CANDIDATE_DISTRIBUTION` to pack a local single-target distribution the same way. The previous release is optional. A different OS is simulated on one machine, so this does not qualify another target.

```sh
T3_ROOT="$T3_ROOT" TD_CANARY_ARCHIVE="$(ls "$DOWNLOAD"/*.tgz)" TD_CANDIDATE_SHA256="$PIN" \
  TD_PREVIOUS_DISTRIBUTION="$PREVIOUS" TD_PREVIOUS_SHA256="$PREVIOUS_PIN" \
  bash .github/tools/remote-canary/node-test.sh plugin/t3/test/release/canary.test.ts
```

## Optional preview URL

With the pkg.pr.new GitHub App installed for this repository and the repository variable `TD_PKG_PR_NEW=true`, non-draft same-repository pull requests also upload the tested tarball and include the URL in the run summary. The package publisher is locked under `.github/tools/remote-canary`. The default artifact path works independently of that service. No beta tag, npm publication or PR comment is required.

The **SDK conformance** workflow uploads previews of `@tracedecay/standalone` and the SDK under the same setting. The CLI preview runs on Linux x64 with glibc only, because that run builds no other engine.

To use the URL instead of downloading the workflow artifact, download the tarball into an empty directory. Compare its SHA-256 with the run summary before installing. Use the manifest pin from that same run. A moving PR URL may already refer to a newer archive.

## Check summary rollback

Use a separate, verified installation that still reads version 1 of the summaries collection. Set `TRACEDECAY_TEST_PRIOR_SUMMARY_STORE` to its `plugin-artifacts` directory and `PREVIOUS_PIN` to the trusted manifest SHA-256 from that build. Keep `PIN` and `trial` from the current installation above. Run both tests from the TraceDecay root.

```sh
T3_ROOT="${T3_ROOT:?Set the pinned T3 checkout}" TD_QUALIFY_SHA256="${PIN:?Set the current manifest pin}" \
  TD_PREVIOUS_SHA256="${PREVIOUS_PIN:?Set the prior reader manifest pin}" \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="${trial:?Set the current trial directory}/verified/plugin-artifacts" \
  TRACEDECAY_TEST_PRIOR_SUMMARY_STORE="${TRACEDECAY_TEST_PRIOR_SUMMARY_STORE:?Set the prior reader store}" \
  pnpm exec rstest run --root plugin/t3 --pool.maxWorkers 1 \
    --testNamePattern='installed reader downgrade|pending review can be cancelled across installed downgrade' \
    test/summaries/finalization.test.ts test/memory/modelReviewHost.test.ts
```

Check that both tests pass. The older reader opens the same temporary database in a separate process. It refuses the newer summary history and can cancel a pending decision review before dispatch. Back on the current release, the tests check citations, usage, interrupted delivery and cancellation. They use controlled provider responses and check for duplicate calls. They cannot verify a provider’s bill.
