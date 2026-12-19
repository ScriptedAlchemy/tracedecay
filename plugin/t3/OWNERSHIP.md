# Which implementation owns each workflow?

TraceDecay is moving to one Effect v4 application. The T3 host and the
standalone entry point compose the same Effect services. Rust remains only for
native computation and storage that the Effect application cannot do itself.

This direction breaks existing consumers of the Rust daemon, CLI, MCP server,
LSP bridge, hooks, HTTP API and SDKs. Existing standalone users switch to the
[Effect v4 standalone entry point](STANDALONE.md), which covers the
[workflows listed below](#what-runs-today). A Rust path is not kept for
API compatibility or for output parity with its replacement. User data,
consent and erasure are kept. See
[user data, consent and erasure](#user-data-consent-and-erasure).

Most of this direction is not implemented. The table below separates what
runs today from the target and names the missing behavior.

## Target

- **One application.** Shared Effect services hold the policy for each
  workflow. The [hosted adapter](src/impactHost.ts) supplies T3 scope, storage
  and evidence. The [standalone entry point](standalone.mjs) supplies Git and
  local SQLite. Neither composition falls back to the other.
- **Native code with a reason.** The [Node-API engine](../../crates/tracedecay-engine-node)
  loads in process. It links `code-index`, which brings `code-extraction` and
  `graph-db`, and also `memory-ranking`, `privacy`, `process-resources` and
  `domain`. Rust owns parsing, generation storage, selectors and scoring
  there. A new native component needs a measured reason that the Effect
  application cannot meet with its own computation or `node:sqlite` storage.
- **No parallel legacy product.** The Rust daemon, CLI, MCP server, LSP
  bridge, hooks and dashboard API do not keep serving a workflow once the
  Effect application owns it.
- **No wrappers.** The Effect application does not call the daemon HTTP API or
  `sdk-node`. No Rust command forwards to the Effect application. Old routes,
  flags and tool names get no aliases or deprecation paths.

## What runs today

The T3 host serves the plugin workflows through Effect services and the
in-process engine. T3 owns transport, pairing, authorization, consent and
thread history. For [linked activity](src/peerActivity.ts),
`FeatureInvocation.readPeer` returns counts for up to 100 messages and 100
runs at a thread revision. Coverage tells the caller when either count is
partial. The [hosted client](src/client.tsx) imports the shared Squad view from
the TraceDecay workspace.

The Effect standalone entry point runs without T3 packages or a daemon. It
supports the following workflows.

- impact, with decisions saved in a local SQLite history
- local conversations that the caller explicitly submits, with cited summaries
- project code queries, node-depth impact, test reachability, source lookup,
  bounded source ranges and repository maps through the native engine
- an MCP server over standard input and output for those code reads
- one scheduling pass for jobs and summaries through `--automation`, with no
  generation provider bound in the CLI

Every other standalone workflow runs only in Rust. The Effect standalone entry
point has no hooks, LSP bridge, dashboard, shared
fact store, profile configuration, provider capture or Remote
Brain client. It does not read records in an existing Rust profile. The
[standalone dashboard](../../docs/dashboard.md) uses the daemon's HTTP listener.

## Workflows

Crate names below omit the `tracedecay-` prefix. A matching operation name
does not mean that a workflow has moved.

| Workflow | Today | Target | Not implemented |
| --- | --- | --- | --- |
| Impact and saved decisions | [Effect services](src/core/impact.ts) compose code analysis and decision history. The hosted adapter uses host scope and storage. The standalone entry point uses Git and a local SQLite history. The Rust impact and test-map routes are deleted. | Both compositions keep the Effect services. | Nothing for these reads. |
| Source reads, symbols, graph traversal and ranking | [Project code](src/core/projectCode.ts) and the [worker](engine.mjs) call the Node-API engine. The standalone daemon also serves them through `code-index-runtime`, `graph-query` and index scheduling. | The engine serves both compositions. The daemon scheduler and its CLI and MCP readers are deleted. Daemon-only crates such as `code-index-runtime` and `graph-query` are deleted once no engine operation needs them. | Each standalone CLI invocation builds a fresh in-memory index. A retained standalone index across processes, with one active indexer per checkout, does not exist. |
| Admission, evidence and capture | T3 owns thread and run identity, evidence access, worker lifetime, consent and delivery. Standalone `agent-hosts`, `hooks`, `capture`, `host-admission` and `session-runtime` receive provider observations through installed [hook manifests](HOSTED-EVIDENCE.md). | Not decided. Standalone capture either moves to the Effect application or is dropped. Hook payload compatibility is not required either way. A replacement never reconstructs a missing provider event from timing. | The Effect application has no provider hooks. Explicit conversation capture requires a session grant and cursor. |
| Memory, receipts and history | T3 owns hosted collections. [Adoption](ADOPTION.md) exposes reviewed facts and summary lineage separately from recall. The standalone entry point binds the [summary reader](src/lcm/standalone.ts) to a revision of the local conversation history. Rust `session-memory`, `global-db`, `sessions` and `lcm` own profile facts, sessions, summaries and tombstones. | Effect services own memory and history in both compositions. Existing profile records stay on disk and stay readable, exportable or erasable as described below. | The Effect application has no shared fact store and cannot read, export or erase Rust profile records. |
| Generation and automation | The remote plans eligible work and uses host execution for opted-in generation. Scout and recall need no model. Standalone `--automation` inspects jobs and runs individual Effect scheduling passes. Native automation still runs provider workflows. | Effect services schedule the jobs that remain. | The standalone CLI has no bound generator or persistent scheduler. Extraction, reflection, skill review and rollups still need migration. |
| RPC, MCP and UI | The host authorizes RPC and MCP requests. The plugin exposes [code queries](src/codeQuery.ts). The [adopted history panel](src/AdoptedPanel.tsx) reads reviewed decisions and summaries through [scoped operations](src/adoption/readDefinition.ts). The [standalone MCP server](STANDALONE.md#mcp-over-standard-input-and-output) serves code reads. Rust `cli`, `mcp`, `mcp-catalog`, `tool-catalog`, `lsp` and `dashboard-api` serve the other standalone clients. See the [caller matrix](CALLER-MATRIX.md). | Standalone clients use Effect entry points. Rust routes are deleted with their workflow. | No Effect LSP bridge or standalone dashboard exists, and the Effect MCP server covers only code reads. |
| Process and transport | The hosted worker loads `engine-node` directly. `daemon-control`, `daemon-service`, `daemon-protocol`, `sdk`, `sdk-node` and profile configuration support standalone clients, including [CLI indexing](../../crates/tracedecay-cli/src/commands/index.rs) and [storage maintenance](../../crates/tracedecay-cli/src/commands/storage.rs). | Shared Effect services own I/O, deadlines, configuration, retries and backpressure. The daemon, its protocol and the SDKs are deleted. | The standalone entry point has no profile configuration and no storage maintenance. |
| Linked activity and Remote Brain | T3 serves bounded linked thread activity. Standalone capture, drain, replay and exact observation queries use Remote Brain. | T3 paired environments serve cross-machine activity. Remote Brain capture, drain, replay and query are deleted after joined spools are drained. Its stored records follow the data rules below. | The Effect application cannot read replayed observations. Without the listener, `tracedecay remote ledger` reads them and `tracedecay remote export` exports them. |

## User data, consent and erasure

Breaking a caller is allowed. Losing a user's data is not.

- **Data stays in place.** Deleting a Rust path must not delete, rewrite or
  copy profile data. An Effect workflow that replaces a Rust path must read
  the old store or refuse it with a typed state that names the store. It must
  not treat an unreadable store as empty. No Effect workflow does this yet.
- **A way out remains.** Keep at least one Rust command that reads or exports
  a store until the Effect application can read it. For Remote Brain data,
  follow the [profile procedure](../../docs/REMOTE-BRAIN-RETIREMENT.md) to
  drain spools and export ledgers. A clear spool does not prove that a
  replacement can read the observations.
- **Consent is not assumed.** Rust profile configuration holds consent
  settings such as `user.session_history_import_enabled.v1` and
  `work.expertise_consent.v1`. The Effect application does not read them. An
  Effect workflow that needs consent must treat a setting it cannot read as
  not granted. The standalone conversation command stores only exchanges that
  the caller submits.
- **Erasure is honored.** Profile stores hold fact tombstones, session
  redactions, and account and project deletion tombstones in `global.db`.
  `tracedecay projects forget` retires a project's registry rows and deletes
  its profile store directories. Keep the Rust erasure path for a store until
  the Effect application can erase the same store. An Effect read must not return a record that a tombstone or
  redaction removed. The standalone conversation `redact` operation removes
  the exchange logically. It does not erase SQLite pages or other copies.

## Before deleting a Rust path

1. Name the workflow and its Effect replacement, or state that the workflow is
   dropped. List every durable store that the path writes.
2. Confirm that each store meets the rules in
   [user data, consent and erasure](#user-data-consent-and-erasure).
3. Test the Effect replacement on its own contract. Cover failure, denial,
   staleness, cancellation and cleanup. Verify standalone startup with T3
   unavailable and hosted startup with no daemon.
   [`hostedStartup.test.mjs`](test/hostedStartup.test.mjs) covers both for
   the project worker and the standalone impact read.
4. Delete the handler, its routes, flags, schedules, tests, crates and unused
   dependencies in the same change. Update the documents that describe the
   path.

These are not deletion gates:

- old response shapes, CLI flags, MCP route names, hook payloads or the HTTP
  SDK contract
- output parity between the Rust path and its replacement
- external callers that still depend on the Rust path
