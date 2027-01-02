# Retiring Remote Brain and native profiles without losing data

The Rust CLI, daemon, Remote Brain transport and SDK client were removed in
[#5434](https://github.com/ScriptedAlchemy/tracedecay/pull/5434). The current
application starts no daemon or Remote Brain listener. The optional standalone
dashboard listens on loopback only when requested. The application refuses
native TraceDecay profiles and leaves their files unchanged. It cannot read, drain,
export or erase them. See [existing installations](../plugin/t3/OWNERSHIP.md#existing-installations).

Use the release that wrote a profile to settle that profile's data.

- **Current** commands exist at the head of `master`.
- **Historical** examples use release tag
  [`v1.0.0-beta.141`](https://github.com/ScriptedAlchemy/tracedecay/tree/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a)
  (commit `39910b1e620ac43bf0f8f60d4f6dd4b11760a72a`), the last release
  with the Rust CLI. Historical links point at that commit.

## Hosted mode replaces none of these stores

For hosted TraceDecay, pair the environments in T3. T3 owns the connection,
authorization and thread history. The [activity operation](../plugin/t3/src/peerActivity.ts)
names the destination environment and thread. The destination authorizes the
read and returns message and run counts capped at 100 each, a revision and
coverage. Partial counts are lower bounds. Transcripts and stored facts stay
on their original host. See [hosted evidence](../plugin/t3/HOSTED-EVIDENCE.md).

The paired read covers thread activity counts only. It cannot drain, replay,
transfer facts or answer exact shared-history queries. Enabling the hosted
plugin does not import or retire a native profile.

The Rust workspace contains no Remote Brain code. Its contracts, SQLite
runtime and store schemas exist only at the release tag below. The T3 plugin
starts the project worker with the engine addon. It starts no daemon, listener
or replication loop.

## Caller and data inventory at `v1.0.0-beta.141`

This inventory is historical. It covers the source tree at the tag, its
shipped hook manifests and the configuration and stores they read. It cannot
see an operator's deployed service units or profiles. Run the readiness check
on each profile.

| Path | CLI and MCP | Installed hooks | Configuration | Persisted records | Crosses machines |
| --- | --- | --- | --- | --- | --- |
| Remote Brain transport | `tracedecay remote` `enroll`, `join`, `drain`, `capture`, `query`, `transfer-frame`, `replay`, `replay-pending`, `failover` and `revoke` ([CLI](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/crates/tracedecay-cli/src/remote_command.rs)). The [SDK client](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/crates/tracedecay-sdk/src/remote_client.rs) issues the same protocol requests. | None. The Claude and Cursor manifests run only `hook-*` commands. The Codex manifest declares no hooks. No hook handler captures into a spool. | The daemon service unit, launchd plist or Windows task carries `--remote-listen`, `--remote-tls-cert` and `--remote-tls-key`. There is no profile setting. Enrollment, replay, query and capture policies live in the node store. | `remote/nodes/<node-hash>/remote.db` ([schema](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/crates/tracedecay-rusqlite-runtime/src/remote/schema.rs)), replayed observations and receipts in project session stores, and deletion tombstones in `global.db`. | Yes. It is the only TraceDecay-owned cross-machine path. An enrolled node reaches its authority over the TLS listener. |
| Remote Brain reads without the listener | `tracedecay remote status`, `ledger` and `export` ([ledger and export](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/crates/tracedecay-cli/src/remote_export.rs)). MCP `tracedecay_remote_status`. Dashboard `/api/remote/status`. | None. | None. | Reads the records above. | No. Each read uses the local daemon. |
| Shared memory | `tracedecay memory`. MCP `fact_store_*` and `fact_feedback`. Dashboard memory. Project-memory skills. | Hooks query no fact tool. When enabled, daemon admission adds memory guidance. | Project enrollment selects the project store. `memory_scope=user` selects the profile store. | Project fact stores and the profile's `user-memory.db`, with revisions, feedback and tombstones. | No. Cross-project selectors open another local registered project. |
| Session history | `tracedecay sessions`. MCP `message_search`, `lcm_*` and session reads. Dashboard sessions. | Claude and Cursor hooks deliver local events. Other host adapters import transcripts. | `user.session_history_import_enabled.v1`, `user.session_retention_enabled.v1`, `user.session_retention_days.v1` and `user.session_compaction_days.v1`. | Project session stores, `user-sessions.db`, host admission spools and ingestion progress. | No, except observations that Remote Brain replays. |
| Hosted thread activity | T3 `thread-activity` and `compare-thread-activity` operations. | None. | T3 pairing, consent and plugin settings. | None in TraceDecay. T3 keeps thread history. | Yes, through T3 paired environments only. |

Tailscale appears only in the CI build fleet. No TraceDecay command, hook or
setting at the tag starts, configures or requires it.

## Status on `master`

| Path | Current callers | Data on disk | Supported path |
| --- | --- | --- | --- |
| Remote Brain transport and its reads | None. No current command, MCP server, dashboard server or SDK serves them. | Unchanged in the profile. | Drain, replay and export with the owning release. See the procedure below. |
| Shared memory | Standalone decisions (`--remember`, `--decisions`, MCP `tracedecay_decisions`) in a private history file. T3 project records when hosted. | Native fact stores and `user-memory.db` stay unchanged. Nothing imports them. | Read, retract or erase facts with the owning release. A prior T3 fork's records use the [fork adoption procedure](../plugin/t3/ADOPTION.md). |
| Session history | Standalone `--conversation`, `--hook <provider>` and MCP `tracedecay_history` in a private history file ([host bundles](../plugin/README-host-bundles.md)). T3 thread history when hosted. | Native session stores and `user-sessions.db` stay unchanged. Nothing imports them. | Read and erase native sessions with the owning release. The [history transfer commands](../plugin/t3/STANDALONE.md#transfer-and-erase-history) cover standalone history only. |
| Hosted thread activity | T3 `thread-activity` and `compare-thread-activity`. | None in TraceDecay. | Current. |

The standalone application refuses a native profile store selected as its
history file with `incompatible`. Do not point a hook or `--history` at an old
profile. [`workerStartup.test.ts`](../plugin/t3/test/host/workerStartup.test.ts)
starts, restarts and re-enables the project worker with no daemon and without T3. A guard
refuses any listen, connect or non-Git process. The test also seeds
`global.db`, `user-memory.db`, `user-sessions.db`, a node `remote.db` and a
spooled frame in each default profile location and in `TRACEDECAY_DATA_DIR`.
Worker restarts, a standalone read and refused history selections leave every
byte, mode and modification time unchanged, so the owning release finds the
same records.

## Get the owning release

The ledger and export examples require the Rust CLI and daemon from
`v1.0.0-beta.141`.
Releases up to `v1.0.0-beta.140` have no `remote ledger`, no `remote export`
and no readiness check. Run `tracedecay remote export --help` with the
installed binary. If it fails, build `//crates/tracedecay-cli:tracedecay` at
the tag as its [AGENTS.md](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/AGENTS.md)
describes.

Install that binary outside the path the current installer manages. The
current installer switches the `tracedecay` link under `~/.local/bin`. Run the
old binary by absolute path and select each profile with `TRACEDECAY_DATA_DIR`.
Do not copy a profile. Run one daemon per profile, either the existing service
or `tracedecay daemon run --profile-root <profile>` in the foreground. An
authority that must still accept drains also needs its original
`--remote-listen`, `--remote-tls-cert` and `--remote-tls-key` flags.

## Transition procedure

All commands in this section are historical. Run each step with the profile's
own environment (`TRACEDECAY_DATA_DIR`, or the operator's normal profile).
Request files are typed `RemoteProtocolRequestV1` JSON, as in
`tracedecay remote --help`.

1. Check readiness. This step only reads state. The script is current and
   calls `<binary> remote status --json`:

       python3 scripts/remote-brain-retirement-check.py \
           --tracedecay <beta.141-binary> \
           --data-dir <node-profile> --data-dir <authority-profile> \
           --manifest before.json

   Exit 0 means every profile is `unused` or `clear`. Exit 2 (`blocked`)
   lists pending or quarantined frames, sequence gaps, incomplete replay
   coverage, required recovery or a failover in progress. Read `reasons` even
   when `steps` is empty. Exit 3 (`unknown`) means the daemon or its status read
   was unavailable, incomplete or malformed. The current `tracedecay` command
   has no `remote status`, so pointing `--tracedecay` at it also gives exit 3.
   Keep the listener in place until every profile is `unused` or `clear`.
2. On each joined node with pending frames, while its authority is reachable:

       tracedecay remote drain --endpoint https://<authority>/remote/ \
           --credential-file enroll.bin --trust-root-file root.pem \
           --request-file discovery.json --json

   Frames transfer in capture order. Each one leaves the node's spool only
   after the authority acknowledges it.
3. On the authority, replay everything it holds for that enrollment:

       tracedecay remote replay-pending --endpoint https://<authority>/remote/ \
           --credential-file enroll.bin --trust-root-file root.pem \
           --request-file replay-pending.json --json

   Each frame commits once under the published writer fence. A resend returns
   the same receipts and commits nothing.
4. Optionally confirm individual observations with `tracedecay remote query`.
5. Pause capture, replay and other writes on every profile. Keep the daemons
   running and export each profile's deletion records, node tables and
   project ledgers:

       tracedecay remote export --output remote-brain-<profile>.jsonl

   The CLI reads from the daemon and writes a v2 header, one
   `profile_deletions` record, pages of node tables and project ledgers,
   and a trailer with a summary and the SHA-256 of every preceding line.
   The profile record includes the
   [account and project deletion tombstones](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/crates/tracedecay-global-db/src/remote_deletion.rs),
   even for projects whose shards have been removed. Each tombstone keeps its
   identity, timestamp, cleanup state and any failure and retry details.
   Compare the list length with `profile_deletion_tombstones` in the summary.

   If an account deletion was recorded, export while the original daemon
   is still running. On restart it resumes account cleanup and exits before
   it can serve export requests.

   Node-store cells are copied as stored. Spool nonces and ciphertext stay
   encrypted and are written as hex. Each ledger observation carries its
   stored JSON with content-addressed bodies inlined and verified, its
   sanitization receipt, its replay event and the project's writer fences.
   The export covers projects named by a published writer, projects mounted
   as a replay target and every `--project-id` given. An existing file is
   refused, and a failed export removes its partial file. The summary must
   report zero pending and zero quarantined spool frames. Only the enrollment
   credential can replay a pending frame, and the export does not replace it.
   The CLI refuses an export if a project's highest sequence changes between
   pages. Keep writers paused through the final check.

   The JSONL file is an archive. No release restores it, and the current
   application does not read it. Keep the original profile and its
   `global.db`.
6. Keep the native profile and its project stores for any facts or sessions
   you need to retain. The Remote Brain archive cannot restore either store.
   Inspect project records with the owning release using
   `tracedecay tool <name> --project <checkout> --args '<json>'` and
   `fact_store_list`, `message_search` or `lcm_load_session`.
   For profile records, run these checks outside a project with the same
   `TRACEDECAY_DATA_DIR`. The first searches user facts. The second reports
   the status of the profile's session store.

       tracedecay tool fact_store_search --args '{"memory_scope":"user","query":"<text>"}'
       tracedecay tool lcm_status --args '{"storage_scope":"user"}'

   Retiring the listener requires no deletion. Handle any separate erasure
   request with the owning release before shutting it down. Use
   `fact_store_remove` for an individual fact. If you also intend to
   deregister a project, preview `tracedecay projects forget <project> --dry-run`.
   Include `--keep-store` in both preview and confirmation to retain the
   store directories. Without it, confirming with `--yes` deletes those
   directories along with the registry rows.
7. Repeat the readiness check for every profile. Once all profiles are
   `unused` or `clear`, stop each daemon and remove its service unit and
   hook registrations. Keep each profile, its export, the credential, the
   trust root and the original listener flags.
   Restarting the same profile with the same release and flags serves the
   same Brain, enrollments, fences and replayed observations.

## Read replayed observations without the listener

This command is historical. `tracedecay remote ledger` asks the running
daemon for a project's replayed observations over its authenticated loopback
application. It needs no listener, enrollment credential, trust root or query
policy:

    tracedecay remote ledger --project-id <project> --observation-id <id> --json
    tracedecay remote ledger --project-id <project> --after-sequence 0 --limit 200 --json

Each answer comes from one committed snapshot, and the fields match the
export. An exact read that finds nothing returns an empty `observations`
list. A project whose store this daemon has never opened answers
`project_not_mounted`. Run any project command in its checkout, such as
`tracedecay status`, then retry. The read never falls back to another store
or machine. Continue with `next_after_sequence` until it is `null`.

## Sanitization receipt conflicts

A captured observation can reuse a receipt ID with a different payload and
pass capture and drain. The committed receipt is immutable. Older daemons
repeatedly return `remote.authority_unavailable` with `retry: after_delay`
and keep the conflicting frame and its successors pending. If replay returns
`stopped_at` with a quarantined frame, record its event ID and sequence for
review. Keep the authority and its spool in place until the conflicting
record is reconciled.

## Evidence

Current evidence on `master`:

- [`workerStartup.test.ts`](../plugin/t3/test/host/workerStartup.test.ts) runs
  in the `td-remote-t3-bazel` workflow with skips treated as failures.
- [`peerActivity.test.ts`](../plugin/t3/test/host/peerActivity.test.ts) runs
  against the installed T3 store in the same workflow. It covers explicit
  destination, admission, cancellation, denial, revocation, a refused second
  hop and the absence of a local fallback. Its peer client is a fixture.
- [`peerActivityPaired.test.ts`](../plugin/t3/test/host/peerActivityPaired.test.ts)
  runs in the same workflow. It links two TraceDecay runtimes, each with its
  own store, through T3's real pairing, client authenticator, forwarding and
  socket transport. It covers revision and lower-bound coverage on each side,
  refusal before any request leaves, cancellation, revocation of a read in
  flight, re-pairing and refusal without local fallback after disconnect.
  Both endpoints run on one machine, so it does not qualify two hosts.
- No test links two machines. A harness that ran those cases between a Linux
  host and a macOS client over ssh was removed on 2027-01-02, because no CI job
  could run it. Its last revision is
  [`4b1925420f`](https://github.com/ScriptedAlchemy/tracedecay/tree/4b1925420fe135cc7a67c816df75d9992a4e4b32/plugin/t3/test/twoMachines).
  [`realRun.test.ts`](../plugin/t3/test/journeys/realRun.test.ts) runs the
  installed companion in one whole T3 server on every pull request. It makes no
  linked reads.
- [`test-remote-brain-retirement-check.py`](../scripts/test-remote-brain-retirement-check.py)
  covers the readiness verdicts and exit codes.

Historical evidence at the tag: the production-daemon journey
`remote_journey::replayed_observations_are_read_and_exported_without_the_remote_listener`
captured, drained and replayed two observations, restarted the authority
without the listener, read them with `remote ledger`, exported and verified
the trailer digest, refused a second export to the same path and re-enabled
the listener. The
[SDK journey qualification](https://github.com/ScriptedAlchemy/tracedecay/blob/39910b1e620ac43bf0f8f60d4f6dd4b11760a72a/docs/REMOTE-BRAIN-JOURNEY-QUALIFICATION.md)
records the same job at that revision.
