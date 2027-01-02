# Standalone host connections

Launch the standalone `tracedecay` executable in the intended Git checkout.
The checked-in manifests use `.` where the host starts commands at the checkout root.
If the host uses a different working directory, replace `.` with the absolute checkout path.
Keep paths with spaces in one argument.

| Connection | Command | Behavior |
| --- | --- | --- |
| MCP | `tracedecay <checkout> --mcp` | Serves `tracedecay_project_code`, `tracedecay_code_source`, `tracedecay_file_impact`, and `tracedecay_survey` over stdio. Add `--history <file>` for read-only `tracedecay_decisions` and `tracedecay_history`. |
| LSP | `tracedecay <checkout> --lsp` | Provides definitions, references, hover, and document and workspace symbols. |
| Native observation | `tracedecay <checkout> --hook <provider>` | Reads one JSON event on stdin. Requires a private history file and an active grant for the exact checkout, provider, and session. |

These commands do not run the old daemon, install plugins, edit host profiles, or migrate stored data.
The standalone CLI has no host registration manager. Use your host's own registration process.
Keep old profiles intact. Do not point a hook at an old profile or run both writers on one store.

## Shipped skills, agents and commands

The bundle carries eight [skills](skills), three read-only [agents](agents), two
[commands](commands) and one Cursor [rule](rules/tracedecay.mdc). Codex and Kimi Code
load the skills. Kimi Code also loads the commands. Claude Code and Cursor load the
skills, agents and commands. The [guidance check](../scripts/check-agent-guidance.mjs)
fails when one of them names a tool or command the application does not provide.

The checked-in MCP registrations set `TRACEDECAY_MCP_ANSWERS=text`, so code answers are short text
for a model to read. A server started without it answers with the full JSON.

The checked-in MCP registrations start without `--history`. To let agents read saved
decisions and captured conversations, add `--history` and an absolute path to a private
file outside the checkout to the server's arguments.

## Enable observations for one session

Only grant capture for a session whose delivered prompts and final responses you want to store.
They can contain private text. Anyone who can read the file can read the captured text.

1. Choose an absolute path outside the checkout in a private directory. Set
   `TRACEDECAY_HOOK_HISTORY` in the host's launch environment to that file.
2. Get the provider's session ID. For Cursor use `conversation_id`. For OpenCode use `sessionID`.
3. In the checkout root, grant capture for that provider and session. Replace the example session ID.

```sh
printf '%s\n' '{"operation":"capture-grant","provider":"codex","sessionId":"your-session-id"}' |
  tracedecay . --history "$TRACEDECAY_HOOK_HISTORY" --conversation
```

4. Submit a turn. Use `capture-status` with the same provider and session to
   [check that events arrive](#check-that-events-arrive).
   Use `recall` with `target: "messages"` to find the source IDs, then `expand` to read the cited text.
   Use `handoff` to see evidence gaps alongside published summaries.
5. Use `capture-revoke` to stop recording. Revocation leaves earlier records in place.
   See [conversation history](t3/STANDALONE.md) for redaction and erasure.

For a direct delivery with a JSON receipt, use
`tracedecay <checkout> --history <absolute-file> --hook <provider> < event.json`.
Host delivery omits `--history` and suppresses receipts so the host cannot treat them as model instructions.
Kiro receives an empty JSON object on success. Failures return a nonzero exit code
and a typed state on stderr in host mode, or stdout in receipt mode.

### Check that events arrive

A host can skip a hook without telling TraceDecay. Codex, for example, does not
run a hook you have not approved, and `codex exec` prints nothing about it.
Installing or updating a plugin can change a hook, so check again afterwards.

Run `capture-status` before and after a turn. `enabled` only means that you
granted capture. The cursor counts the events that arrived. If none ever has,
the command says so on stderr. If the cursor stays the same after a turn

- check that the host lists the TraceDecay hooks as enabled and approved
- check that the host's `PATH` finds `tracedecay` and Node.js 26 or newer. An
  older `node` earlier on the `PATH` stops the hook
- check that `TRACEDECAY_HOOK_HISTORY` in the host's environment names the file
  you granted
- look for a hook error in the host. A hook that ran and failed prints its reason

TraceDecay does not store when the last event arrived. A status check alone
cannot show that a session which recorded events earlier has stopped.

A hook that answers `retired-command` was registered by the Rust application.
[Remove it](../docs/USER-GUIDE.md#upgrade-from-the-rust-application), then
register the current one.

### Install the Pi extension

Use the `plugin/pi` directory from a TraceDecay source checkout. The standalone
CLI archive does not include it. With `tracedecay` on `PATH`, run
`pi install /path/to/tracedecay/plugin/pi`. Pi reads the extension and its skill
in place. Keep the directory and restart Pi after updating it or the CLI.

Pi registers each local path separately. Before switching checkouts, run
`pi remove /old/checkout/plugin/pi`, then install the new path and restart Pi.
If you already installed both, remove just the old path and restart Pi.
Removing a registration leaves the source files in place.

If the Rust CLI registered Pi, [remove that registration](../docs/USER-GUIDE.md#move-pi-from-the-rust-cli)
first. Its extension records nothing with the standalone CLI, and its skill replaces the
packaged one. Pi loads both without a conflict, so the current extension reports the
leftover paths at the start of each session. Pi and event delivery keep working.

### Check Pi delivery

The Pi extension skips lifecycle delivery when `TRACEDECAY_HOOK_HISTORY` is
unset. Set it before launching Pi. Use provider `pi` and the Pi session ID
for both the grant and `capture-status`. The extension gets that ID from the
session manager. A fresh session needs its own grant. To grant capture
before a session starts, choose its ID and launch Pi with `--session-id <id>`.

Check `handoff` for `session_start` and `agent_end` gaps after those events
occur. The extension sends no transcript or assistant text. A grant made
after startup covers future events only. A refused delivery returns a
diagnostic without retrying or granting consent.

## Event coverage

| Host | Provider and registration | Evidence |
| --- | --- | --- |
| [Claude Code](README-claude.md) | `claude`, [hooks](hooks/hooks-claude.json) | `Stop.last_assistant_message` with the prompt ID when present. |
| [Codex](README-codex.md) | `codex`, [hooks](hooks/hooks-codex.json) | `UserPromptSubmit.prompt` and `Stop.last_assistant_message` as separate observations. |
| [Cursor desktop](README-cursor.md) | `cursor`, [hooks](hooks/hooks-cursor.json) | Requires one workspace root. A file edit or shell callback supplies no conversation text. |
| Kiro | `kiro`, [agent hook section](hooks/hooks-kiro.json) | `userPromptSubmit.prompt`. No stop callback is registered. |
| [Kimi Code](README-kimi.md) | `kimi_code`, [plugin](.kimi-plugin/plugin.json) | `PostToolUse` and `Stop` supply no conversation text. |
| Factory Droid | `droid`, [hook groups](hooks/hooks-droid.json) | `SessionStart` and `Stop` supply no conversation text. |
| [OpenCode 2](README-opencode.md) | `opencode`, [V2 plugin](opencode/tracedecay.ts) | Tool callbacks and execution boundaries. The owning plugin supplies the directory for events without a location. |
| Pi | `pi`, [extension](pi/index.ts) | `session_start` and `agent_end` use the extension event ID. Pi discovers read-only commands with `--list-operations` and uses no MCP server. |

An event with no usable text records `source-unavailable`. Text beyond the
conversation record budget records `source-truncated` without saving a fragment.
The adapter does not open transcripts, read provider homes, or convert tool results,
patches, or compaction metadata into messages. Invalid UTF-8, malformed events, and
frames over 262,144 bytes fail before recording.

Each event creates one run. The run ID includes the event name and its native identifier when available.
Observations without a native identifier use the ledger cursor. Each delivery remains a separate
observation even if the text repeats. Those deliveries have no replay identity.
The cursor orders accepted observations and advances with each committed record.
An existing run or concurrent cursor change returns `stale`. A revoked grant or mismatched checkout returns `denied`.
The hook never grants itself consent or retries a failed write.
A hook event that never arrives cannot be detected. The ledger numbers only the events it received, so no gap is recorded.

## Other hosts

[ChatGPT](README-chatgpt.md) declares only the `graph` MCP server.
Cline, Roo Code, Kilo, Gemini, Copilot, Devin, Zed, Antigravity, and Vibe can use the
stdio command above where their host settings allow it. This bundle has no verified
native event adapter for those hosts. The Cline family label does not identify a provider.
Cursor cloud agents may register hooks differently from Cursor desktop.
No host receives the retired daemon guidance, transcript imports, or native diagnostics.

The [isolated CLI test](t3/test/providers/providerHook.test.ts) replays
[packaged host captures](../tests/fixtures/packaged_host_events) and negotiates stdio with the standalone executable.
That test does not establish live registration in any host.
The [stock host test](../scripts/test-stock-hosts.sh) has a scripted model call TraceDecay from Claude Code and OpenCode.
The [stock Pi test](../scripts/test-stock-pi.test.mjs) installs the extension in Pi itself
and records both events from a turn answered by a local model.
