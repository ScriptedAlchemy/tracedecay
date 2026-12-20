# Using TraceDecay

TraceDecay reads a Git checkout through a local native engine. Choose the
checkout explicitly. The application works without a daemon or a T3 account.

## Installing TraceDecay

Use Node.js 26 or newer and Git. Choose a release containing the standalone
application for your platform. For an unpublished checkout, follow the
[local package instructions](../plugin/t3/STANDALONE.md#build-and-install-the-standalone-cli).

**Upgrading from the Rust CLI** requires preparation. Complete any exports,
selective erasure, outstanding remote deliveries and pending source edits
with the old installation. Stop its service and remove old host registrations
before removing that CLI. The new application leaves old profiles intact
and cannot manage them. See [data ownership](../plugin/t3/OWNERSHIP.md#existing-installations).

On Linux and Apple silicon macOS, use the installer from the matching
release. Run it with the signed-in GitHub CLI available to check the
build-provenance attestation. The installer verifies and loads the engine,
then switches the executable link under `~/.local/bin` to the new package
under `~/.local/lib/tracedecay`. It refuses to replace a command it does
not own. Set `TRACEDECAY_INSTALL_DIR` and `TRACEDECAY_PACKAGE_DIR` to choose
other locations. Stop running CLI, MCP and LSP sessions before updating.
Rerun the installer to update, then restart the sessions. The installer removes
the previously linked package once the new command is active.

For a manual install, download the archive and checksums from the same
[release](https://github.com/ScriptedAlchemy/tracedecay/releases). Verify
the archive against the release checksum and run the following command.
For beta releases use `release-beta.yml` in the signer path.

```sh
gh attestation verify "$ARCHIVE" --repo ScriptedAlchemy/tracedecay \
  --signer-workflow ScriptedAlchemy/tracedecay/.github/workflows/release.yml
```

Extract the archive. On Windows use the x86_64 zip. Run
`node package/plugin/t3/standalone.mjs --list-operations` to inspect the
installed command set.

## Inspect a change

Run these commands at the root of a Git checkout. Replace the file and
symbol with one from your checkout.

```sh
tracedecay . src/parser.ts parse
tracedecay . --source '{"symbol":{"filePath":"src/parser.ts","name":"parse"}}'
tracedecay . --project-code '{"operation":"tests","symbol":{"filePath":"src/parser.ts","name":"parse"}}'
```

Check coverage and freshness. A partial sample may omit callers. A reaching
test is a static candidate. Run the test itself to verify behavior.
For longer-lived queries, use [MCP or LSP](../plugin/t3/STANDALONE.md#mcp-over-standard-input-and-output).
Register [external hosts](../plugin/README-host-bundles.md) manually.
You can also install the [dashboard](dashboard.md) or [SDK](../sdks/typescript/README.md).

## Save and recall decisions

Choose a private file outside the checkout. Its parent directory must exist.

```sh
tracedecay . src/parser.ts parse --history "$HOME/review.sqlite" --remember "Keep empty input valid."
tracedecay . --history "$HOME/review.sqlite" --decisions '{"operation":"recall","query":"empty input"}'
```

Review the citation status before using a note. See [decision feedback and
retraction](../plugin/t3/STANDALONE.md#recall-context-feedback-and-retraction)
and [conversation capture](../plugin/t3/STANDALONE.md#local-conversations-and-cited-summaries).
Granting capture permits private text to be recorded. Generation needs
separate [automation consent](../plugin/t3/AUTOMATION.md). The standalone
scheduler runs only while its process is active.
