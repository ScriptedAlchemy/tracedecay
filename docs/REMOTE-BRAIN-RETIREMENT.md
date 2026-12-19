# Retiring the Remote Brain transport without losing data

T3 paired environments serve bounded hosted activity reads. Before disabling
standalone Remote Brain, check which callers still use it and which profiles
hold data that only it can transfer, replay, or query.

## What stays where

For hosted TraceDecay, pair the environments in T3. T3 owns the connection,
authorization and thread history. The [activity operation](../plugin/t3/src/peerActivity.ts)
names the destination environment and thread. The destination authorizes the
read and returns message and run counts capped at 100 each, a revision and
coverage. Partial counts are lower bounds. Transcripts and stored facts stay
on their original host. See [hosted evidence](../plugin/t3/HOSTED-EVIDENCE.md).

The Node engine indexes files supplied by its host. It selects all three
grammar tiers and leaves the code index's `live-source` feature off. This
keeps checkout traversal, `runtime-core` and `rusqlite-runtime` outside the
addon. The engine and daemon share memory and CPU accounting through
`tracedecay-process-resources`.

The addon also leaves the `remote-brain` feature of `tracedecay-contracts` off.
The shared tool catalog keeps local status types. The standalone CLI and
daemon retain the protocol, remote node store and encrypted spool. Verify the
addon as a separate build target because a combined workspace build can
unify dependency features.

The Remote Brain TLS listener binds only when the daemon runs with
`--remote-listen`, `--remote-tls-cert` and `--remote-tls-key`. Stopping it does
not delete anything. These records stay in the profile either way:

- brain, node and enrollment identities, with grant and enrollment revisions
- revocations, including revoked unredeemed grants
- writer fences, replay policy and query policy
- encrypted spool frames with their sequence and predecessor event ids
- replay receipts and commit sequences
- replayed observations and their sanitization receipts in the project session store
- account and project deletion tombstones in the profile's `global.db`

## Callers and data to preserve

| Caller | Configuration and data to preserve | Supported path |
| --- | --- | --- |
| Hosted thread activity | T3 paired environment, explicit destination and per-surface consent. Each host owns its thread activity and returns its own coverage. | Use T3 paired environments for cross-machine activity. |
| Standalone Remote Brain CLI and SDK | The daemon service can opt in to TLS. Remote CLI and SDK callers use an authority URL, trust root and enrollment credential. The node's encrypted spool and state live under `remote/nodes/<node-hash>/remote.db` in its TraceDecay profile. Replayed observations and transaction receipts live with the registered project authority. | Keep capture, drain and replay for joined nodes until their spools are clear, and keep revocation. The operator reads replayed observations without the listener with `tracedecay remote ledger` and exports profile deletion records, node tables and project ledgers with `tracedecay remote export`. Ordinary session search does not return replayed observations. A node that still queries its authority remotely keeps needing the listener. [Remote CLI](../crates/tracedecay-cli/src/remote_command.rs) · [Ledger and export CLI](../crates/tracedecay-cli/src/remote_export.rs) · [SDK client](../crates/tracedecay-sdk/src/remote_client.rs) · [Node schema](../crates/tracedecay-rusqlite-runtime/src/remote/schema.rs) |
| Remote Brain status | CLI `remote status`, the dashboard and `tracedecay_remote_status` inspect the mounted local profile. | Use the local status read for readiness. A clear spool covers pending work only. [Status contract](../crates/tracedecay-contracts/src/remote/status.rs) |
| Standalone shared memory | CLI and MCP fact and feedback tools, dashboard memory, project-memory hooks and skills, and profile-scoped recall for untethered sessions. Project enrollment supplies the project store. `memory_scope=user` selects the profile's `user-memory.db`. | Keep the standalone fact authority for local preferences and project facts across worktrees. Preserve fact IDs, revisions, assertions, original commands, evidence, feedback and tombstones. [Memory and configuration](USER-GUIDE.md#configuration-files) |
| Standalone transcripts and session history | `tracedecay sessions` and local MCP, dashboard and summary consumers read the registered project or `user-sessions.db`. Installed Claude, Codex and Cursor hook manifests and the other host adapters deliver local events. `user.session_history_import_enabled.v1` controls automatic historical import. Live hooks and explicit imports remain available while it is off. | Keep local history, host admission spools, provider session and source identities, ingestion progress, ordered summary references, source digests, redactions and deletion records. [Host bundles](../plugin/README-host-bundles.md) · [Claude](../plugin/hooks/hooks-claude.json) · [Codex](../plugin/hooks/hooks-codex.json) · [Cursor](../plugin/hooks/hooks-cursor.json) |
| Portable decisions and older T3 fork history | The standalone CLI opens an explicit local SQLite history. The earlier T3 fork owns facts, supersession, delivery and summaries under the original project and thread identities. | Use the [fork adoption procedure](../plugin/t3/ADOPTION.md) for its supported reviewed export and reconciliation. It preserves eligible identities and tombstones for that export. For records outside that export, retain access for recovery and erasure until the [Effect application](../plugin/t3/OWNERSHIP.md) can handle them. Legacy client compatibility is optional. |

Remote Brain capture, drain, replay and exact query can reach the enrolled
authority on another machine. The hosted paired read is a separate
cross-machine workflow. Inventories of the CLI and shipped hook bundles
describe supported callers. Review deployed hook configurations and profiles
before deciding whether any installation can retire its listener.

## Caller inventory

This inventory covers the source tree, the shipped hook manifests and the
configuration and stores they read. It cannot see an operator's deployed
service units or profiles. Run the readiness check below on each profile.

| Path | CLI and MCP | Installed hooks | Configuration | Persisted records | Crosses machines |
| --- | --- | --- | --- | --- | --- |
| Remote Brain transport | `tracedecay remote` `enroll`, `join`, `drain`, `capture`, `query`, `transfer-frame`, `replay`, `replay-pending`, `failover` and `revoke`. The [SDK client](../crates/tracedecay-sdk/src/remote_client.rs) issues the same protocol requests. | None. The Claude and Cursor manifests run only `hook-*` commands. The Codex manifest declares no hooks. No hook handler captures into a spool. | The daemon service unit, launchd plist or Windows task carries `--remote-listen`, `--remote-tls-cert` and `--remote-tls-key`. There is no profile setting. Enrollment, replay, query and capture policies live in the node store. | `remote/nodes/<node-hash>/remote.db`, replayed observations and receipts in project session stores, and deletion tombstones in `global.db`. | Yes. It is the only TraceDecay-owned cross-machine path. An enrolled node reaches its authority over the TLS listener. |
| Remote Brain reads without the listener | `tracedecay remote status`, `ledger` and `export`. MCP `tracedecay_remote_status`. Dashboard `/api/remote/status`. | None. | None. | Reads the records above. | No. Each read uses the local daemon. |
| Shared memory | `tracedecay memory`. MCP `fact_store_*` and `fact_feedback`. Dashboard memory. Project-memory skills. | Hooks query no fact tool. When enabled, daemon admission adds memory guidance. | Project enrollment selects the project store. `memory_scope=user` selects the profile store. | Project fact stores and the profile's `user-memory.db`, with revisions, feedback and tombstones. | No. Cross-project selectors open another local registered project. |
| Session history | `tracedecay sessions`. MCP `message_search`, `lcm_*` and session reads. Dashboard sessions. | Claude and Cursor hooks deliver local events. Other host adapters import transcripts. | `user.session_history_import_enabled.v1`, `user.session_retention_enabled.v1`, `user.session_retention_days.v1` and `user.session_compaction_days.v1`. | Project session stores, `user-sessions.db`, host admission spools and ingestion progress. | No, except observations that Remote Brain replays. |
| Hosted thread activity | T3 `thread-activity` and `compare-thread-activity` operations. | None. | T3 pairing, consent and plugin settings. | None in TraceDecay. T3 keeps thread history. | Yes, through T3 paired environments only. |

Tailscale appears only in the CI build fleet. No TraceDecay command, hook or
setting starts, configures or requires it. An operator can still route a
Remote Brain listener over any private network.

### Decisions

- **Hosted mode needs none of these paths.** The T3 plugin runs the project
  worker with the engine addon. The addon builds without the `remote-brain`
  feature. The plugin starts no daemon, opens no listener and starts no
  replication loop. Hosted memory and history stay in T3 collections, and
  the standalone history refuses TraceDecay profile stores as its file.
  [`hostedStartup.test.mjs`](../plugin/t3/test/hostedStartup.test.mjs) starts,
  restarts and re-enables the installed worker with no daemon. A hook refuses
  any listen, connect or non-Git process. It also confirms that the worker
  creates no profile or memory store. A second test seeds populated profiles
  (`global.db`, `user-memory.db`, `user-sessions.db`, a node `remote.db` and a
  spooled frame) in each default location and in `TRACEDECAY_DATA_DIR`. Hosted
  restarts, the standalone read and refused attempts to use those stores as
  standalone history leave every byte, mode and modification time unchanged.
- **Hosted cross-machine reads use T3.** The paired activity read replaces
  Remote Brain only for thread activity counts. It cannot drain, replay,
  transfer facts or answer exact shared-history queries.
- **Remote Brain stays for standalone.** Joined nodes can still hold pending
  frames that only the enrollment credential can replay. Keep capture,
  drain, replay, query, revocation and the opt-in listener. Use `ledger` and
  `export` to read and archive records without the listener.
- **Shared memory and session history stay local.** They never cross
  machines, so the T3 pairing does not replace them. Keep the standalone
  fact and session authorities with their identities, revisions, feedback,
  redactions and tombstones. Erasure stays available through
  `tracedecay projects forget` and the fact tools.
- **Nothing is deleted here.** No route is removed until its callers and
  data have a replacement that reads the same records.

## Transition procedure

Run each step with the profile's own environment (`TRACEDECAY_DATA_DIR`, or
the operator's normal profile). Request files are typed
`RemoteProtocolRequestV1` JSON, as in `tracedecay remote --help`.

1. Check readiness. This step only reads state:

       python3 scripts/remote-brain-retirement-check.py \
           --data-dir <node-profile> --data-dir <authority-profile> \
           --manifest before.json

   Exit 0 means every profile is `unused` or `clear`. Exit 2 (`blocked`)
   lists pending, quarantined, gapped, recovering or failing-over state and the
   step that clears it. Exit 3 (`unknown`) means the daemon or its status read
   was unavailable, incomplete or malformed. Keep the listener in place.
   A saved `--status-file` can be inspected later. Read live status again
   before deciding to disable the listener.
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
   running and export each profile's deletion records, node tables and project ledgers.

       tracedecay remote export --output remote-brain-<profile>.jsonl

   The CLI reads from the daemon and writes a v2 header, one
   `profile_deletions` record, pages of node tables and project ledgers,
   and a trailer with a summary and the SHA-256 of every preceding line.
   The profile record identifies the active profile and includes its
   [account and project deletion tombstones](../crates/tracedecay-global-db/src/remote_deletion.rs),
   even for projects whose shards have been removed. Each tombstone retains
   its identity, timestamp, cleanup state and any failure and retry details.
   An empty list means the daemon checked that profile and found no records.
   Compare its length with `profile_deletion_tombstones` in the summary.
   Version 1 archives have no record of these decisions.

   If an account deletion was recorded, export while the original daemon
   is still running. On restart it resumes account cleanup and exits before
   it can serve export requests. A project deletion alone does not stop the
   daemon from serving other projects.

   Node-store cells are copied as stored. The export encodes spool nonces
   and ciphertext as hex without decrypting frames. Each ledger observation
   carries its stored JSON with
   content-addressed bodies inlined and verified, its sanitization receipt,
   the replay event (event ID, frame digest, enrollment and revision, node,
   policy revision, capture sequence, predecessor, writer fence, capture time,
   idempotency key and command digest) and the project's writer fences. The
   export covers projects named by a published writer, projects mounted as a
   replay target and every `--project-id` given. An existing file is refused,
   and a failed export removes its partial file. The summary must report
   zero pending and zero quarantined spool frames. A pending frame can only be
   replayed with its enrollment credential, and the export does not replace
   it. Each page uses its own snapshot. The CLI refuses an export if a
   project's highest sequence changes between pages. Keep writers paused
   through the final check because node stores and projects do not share a
   single snapshot.

   Keep the original profile and its `global.db`. The JSONL file is an
   archive. There is no restore command. The running daemon still uses
   the original database to enforce deletion decisions.
6. Check every profile again. Once the spool is clear and recovery and
   erasure work without the listener, restart the existing profile without
   the three Remote Brain listener flags. Keep the export, credential, trust
   root and original listener configuration for re-enable. Restarting the same
   profile with the original flags serves the same Brain, enrollments, fences
   and replayed observations.

## Reading replayed observations without the listener

`tracedecay remote ledger` asks the running daemon for a project's replayed
observations over its authenticated loopback application. It needs no
listener, enrollment credential, trust root or query policy:

    tracedecay remote ledger --project-id <project> --observation-id <id> --json
    tracedecay remote ledger --project-id <project> --after-sequence 0 --limit 200 --json

Each answer comes from one committed snapshot of the store replay commits
into, and the fields match the export. An exact read that finds nothing
returns an empty `observations` list. The daemon mounts the project's session
store on first use. A project whose store this daemon has never opened
answers `project_not_mounted`. Run any project command in its checkout, such
as `tracedecay status`, then retry. The read never falls back to another store
or machine.

The `--json` output keeps the stored identity of every record: `sequence`,
`observation_id`, `payload_digest`, `receipt_id`, `observation_json`,
`committed_cursor_json`, `receipt_json`, `remote_event` and `writer_fences`.
`high_sequence` is the newest commit in the snapshot. `next_after_sequence`
is the value for the next `--after-sequence`. Stop when it is `null`. A full
last page can be followed by an empty page.

## Sanitization receipt conflicts

A captured observation can reuse a receipt ID with a different payload and
pass capture and drain. The committed receipt is immutable. Older daemons
repeatedly return `remote.authority_unavailable` with `retry: after_delay`
and keep the conflicting frame and its successors pending. If replay returns
`stopped_at` with a quarantined frame, record its event ID and sequence for
review. Later frames stay pending behind it. In both cases keep the authority
and its spool in place until the conflicting record is reconciled.

## Evidence

The production-daemon journey
`remote_journey::replayed_observations_are_read_and_exported_without_the_remote_listener`
captures two observations offline, one with a body large enough for the
content-addressed body table, then drains and replays them. It restarts the
authority without the listener and reads each observation exactly with
`remote ledger`, including its replay event and writer fence. It exports the
profile record, node tables and project ledgers and checks the trailer digest.
It also checks that a second export to the same path is refused. It then
re-enables the listener. A replay resend
commits nothing, and the ledger and the remote exact query agree with what
the retired daemon returned.

Separate tests submit project and account deletions with the listener
disabled. Before shutdown, each compares the sealed record with the
daemon's receipt, including the cleanup state and any retryable failure.

The loopback rehearsal used two disposable profiles with the installed
binary, per-process loopback-only sandboxes and the repository test TLS
fixtures. It covered enroll, join, offline capture, tampered-capture refusal,
restart without the listener, re-enable, ordered drain, idempotent replay,
exact query before and after the authority ran without its listener, the
poison frame, and revocation with the frame kept pending. The SDK journey in
[REMOTE-BRAIN-JOURNEY-QUALIFICATION.md](REMOTE-BRAIN-JOURNEY-QUALIFICATION.md)
remains the source-tree qualification of the same job.
