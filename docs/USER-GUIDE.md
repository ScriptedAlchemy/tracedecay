# Using TraceDecay

TraceDecay reads a Git checkout through a local native engine. Choose the
checkout explicitly. The application works without a daemon or a T3 account.

## Installing TraceDecay

Use Node.js 26 or newer and Git. Choose a release containing the standalone
application for your platform. For an unpublished checkout, follow the
[local package instructions](../plugin/t3/STANDALONE.md#build-and-install-the-standalone-cli).

If you used `v1.0.0-beta.141` or earlier, [follow the upgrade
steps](#upgrade-from-the-rust-application) first. The new application cannot
read the old data.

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

## Upgrade from the Rust application

`v1.0.0-beta.141` is the last release of the Rust application. Later versions
are a different program with the same command name. They do not read your old
data, and nothing converts it. The old files stay where they are until you
delete them.

### What was removed

| Rust application | Now |
| --- | --- |
| `serve` and `tool <name>` | `tracedecay <checkout> --mcp`, or one command per read. See the [retired routes](../plugin/t3/STANDALONE.md#retired-rust-routes). |
| `init`, `sync`, `status`, `branch`, `daemon` | Nothing to set up or keep running. Each command reads the checkout you name. |
| Facts and `memory` | [Decisions](#save-and-recall-decisions) you save yourself, each tied to a file. |
| `sessions`, transcript imports and session search | [Conversations](../plugin/t3/STANDALONE.md#local-conversations-and-cited-summaries), recorded only for sessions you grant. |
| `install`, `reinstall`, `update-plugin`, `uninstall`, `doctor` | [Register each host](../plugin/README-host-bundles.md) with the host's own settings. |
| `gain`, `cost`, `monitor`, `analytics`, `current-counter` | Removed. Nothing reports token savings or cost. |
| `projects`, `list` | Removed. There is no project registry. |
| `storage`, `wipe` | Removed. Your data is in the files you name, so delete those. |
| `upgrade`, `update`, `channel` | npm or `install.sh`. |
| `remote` | Removed. See [retiring Remote Brain](REMOTE-BRAIN-RETIREMENT.md). |
| Source editing, managed skills and automatic fact extraction | Removed. [Automation](../plugin/t3/AUTOMATION.md) lists the jobs that remain. |

### What happens to your data

The Rust application keeps its data in `~/.tracedecay`, or in the directory
named by `TRACEDECAY_DATA_DIR`. The new application ignores that directory. If
you pass one of its SQLite databases to `--history`, the command answers
`incompatible` and leaves the file unchanged.

| Old data | After the upgrade |
| --- | --- |
| Project registry, in `global.db` | Not used. Pass the checkout to each command. |
| Savings history, in `global.db` | Not readable. Export the daily totals first if you want them. |
| Facts, in `user-memory.db` and `projects/<id>/` | Not readable and not imported. Save the ones you still need as decisions. |
| Sessions, in `user-sessions.db` and `projects/<id>/` | Not readable, and there is no bulk export. Your hosts' own transcripts are not affected. |
| Code index, in `projects/<id>/` | Not used. |
| `.git/tracedecay-project.json` in each repository | Ignored. You can delete it. |

### Resolve interrupted source edits before upgrading

If the Rust application returned `"effect_unknown": true` for an edit, keep
its daemon, checkout, journal and original response available. An interrupted
edit can leave some files changed. The new CLI cannot resolve that journal.

Use the original installation's
[`tracedecay_source_edit_reconcile` tool](https://github.com/ScriptedAlchemy/tracedecay/blob/v1.0.0-beta.141/plugin/skills/editing-safely/references/operations.md)
in the same project. Use `effect.effect_id` for `effect_id`. From
`effect.receipt`, pass `operation` as `original_operation` and reuse
`idempotency_key` and `input_digest`. Start with `disposition` set to
`inspect` and `confirm` set to `false`. Choose a fresh
`attempt_idempotency_key` distinct from the edit key for each inspection
or conclusion. Reusing an attempt key can replay an earlier observation.

Review the returned paths and compare the files with the original preview.
Only then set `confirm` to `true` and choose the matching disposition.

| File state | Disposition | State to send |
| --- | --- | --- |
| Still at the original state | `confirm_unchanged` | Omit both state fields. |
| Exactly matches the predicted edit | `confirm_committed` | Pass the original `predicted_state` as `committed_state`. |
| Partially changed | `acknowledge_partial` | Pass the inspection's `observed_state`. |

Reconciliation records the outcome without rewriting files or retrying the
edit. If the files change during review, inspect again. If you cannot verify
the outcome, keep the old installation and its data intact.

### Upgrade steps

Run steps 1 to 4 with the old `tracedecay`, before you install the new one.

1. Export what you want to keep while the old daemon is running. Run the fact
   export in each project. These files are for you to read. No version of
   TraceDecay imports them.

   ```sh
   tracedecay projects list --limit 1000 --json > projects.json
   tracedecay gain --all --range all --history --json > savings.json
   tracedecay cost all --export csv > cost.csv
   tracedecay tool fact_store_list --limit 100 --format json > facts.json
   tracedecay tool fact_store_list --memory-scope user --limit 100 --format json > user-facts.json
   ```

   If a fact page has a `next_after` value, pass it as `--after` to get the next
   page. If you used Remote Brain, follow [its own steps](REMOTE-BRAIN-RETIREMENT.md)
   before you go on.
2. Remove the host registrations with `tracedecay uninstall --yes`.
3. Remove the service with `tracedecay daemon uninstall-service`. Stop any
   daemon you started yourself.
4. Decide about the old data. The new application cannot erase it. To delete
   it, run `tracedecay wipe --all --yes`. This cannot be undone. It leaves a few
   identity and settings files, which go when you delete the directory. To keep
   the data, leave the directory alone and keep the old program somewhere off
   your `PATH`. Only that program can read it.
5. Delete the old `tracedecay` command. If `install.sh` installed it, delete
   `tracedecay` and `tracedecay_sdk_node.node` from `~/.local/bin`.
6. [Install the new version](#installing-tracedecay). Run
   `tracedecay --list-operations` to check that the new command is the one on
   your `PATH`.
7. [Register your hosts](../plugin/README-host-bundles.md) again. To record a
   session, choose a new history file and grant capture. Old consent does not
   carry over.
8. After a turn, [check that events arrive](../plugin/README-host-bundles.md#check-that-events-arrive).

If you skipped step 2, your hosts still call commands that no longer exist. An
old hook answers `retired-command`, records nothing and tells you to remove it.
An old MCP registration that runs `tracedecay serve` fails to start. Delete both
from the host's settings. An upgrade from an earlier beta can also leave
`managing-work` and `managing-workflows` in `~/.codex/plugins/tracedecay/skills`.
Nothing uses them, so delete them.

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
