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
T3_ROOT="$T3_ROOT" TD_INSTALLED_TEST_STATE="$trial/state" \
  T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE="$trial/verified/plugin-artifacts" \
  node --test plugin/t3/test/installedHost.mjs
```

The test creates a disposable project, activates the installed plugin and requests symbols and impact. Keep the trial directory separate from existing profiles. A successful run qualifies this archive for that test only.

## Optional preview URL

With the pkg.pr.new GitHub App installed for this repository and the repository variable `TD_PKG_PR_NEW=true`, same-repository pull requests also upload the tested tarball and include the URL in the run summary. The package publisher is locked under `.github/tools/remote-canary`. The default artifact path works independently of that service. No beta tag, npm publication or PR comment is required.

To use the URL instead of downloading the workflow artifact, download the tarball into an empty directory. Compare its SHA-256 with the run summary before installing. Use the manifest pin from that same run. A moving PR URL may already refer to a newer archive.
