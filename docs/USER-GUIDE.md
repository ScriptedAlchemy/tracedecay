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

Install with npm. It is the same command on macOS with Apple silicon, Linux on
x64 or arm64 with glibc, and Windows on x64.

```sh
npm install --global @tracedecay/standalone@beta
npx @tracedecay/standalone@beta --help   # run it once without installing
```

`@beta` is the newest prerelease. Leave it out after the first stable release.
npm downloads one engine for your machine and runs no install scripts. Repeat
the command to update, then restart running CLI, MCP and LSP sessions. In a
project, do not install with `--omit=optional`, which leaves out the engine.
To check who built the packages, install them in a project and run
`npm audit signatures`.

Without npm, on Linux and Apple silicon macOS, use `install.sh` from the
matching release. Run it with the signed-in GitHub CLI available to check the
build-provenance attestation. The installer verifies and loads the engine,
then switches the executable link under `~/.local/bin` to the new package
under `~/.local/lib/tracedecay`. It refuses to replace a command it does
not own. Set `TRACEDECAY_INSTALL_DIR` and `TRACEDECAY_PACKAGE_DIR` to choose
other locations. Stop running CLI, MCP and LSP sessions before updating.
Rerun the installer to update, then restart the sessions. The installer removes
the previously linked package once the new command is active.

Keep one of the two. They install separate copies, and the first directory on
`PATH` decides which one runs. `which -a tracedecay` lists both. Neither replaces
the other's command: npm stops with `EEXIST`, and `install.sh` tells you to
update or uninstall the npm copy. Your saved history files work with either. To
switch to npm, remove the `~/.local/bin/tracedecay` link and
`~/.local/lib/tracedecay`, then install with npm.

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

### Move Pi from the Rust CLI

The Rust CLI installed its own Pi extension. It calls a hook command that the
standalone application does not have, so it records nothing after the upgrade.
Before removing the Rust CLI, run its `tracedecay uninstall --agent pi`. If that
CLI is already gone, delete `extensions/tracedecay` and `skills/tracedecay-cli`
from `~/.pi/agent`, and from the directory named by `PI_CODING_AGENT_DIR` if you
set one. While Pi still loads either one, the current extension reports its path
at the start of each session. Then
[install the current extension](../plugin/README-host-bundles.md#install-the-pi-extension)
from a source checkout and grant capture for each session you want to record.
The standalone archive contains the CLI. Keep the extension checkout available
to Pi. Before switching checkouts, run `pi remove /old/checkout/plugin/pi`,
install the new directory and restart Pi.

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

The dashboard saves where its buildings stand in a private file for your
account, without `--history`. It holds positions and digests, no source text or
decisions. Use `--dashboard-map off` to save none, or delete the file while no
dashboard is open. See [where buildings are saved](dashboard.md#where-buildings-are-saved)
for its location on each platform.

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
