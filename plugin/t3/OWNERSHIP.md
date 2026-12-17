# Which implementation owns each workflow?

Use the [standalone entry point](STANDALONE.md) and the hosted remote to exercise
the same operation against separate stores. The portable path must run without
T3 packages. Starting the hosted remote must require no TraceDecay daemon,
provider discovery, profile database or hook installation.

T3 owns transport, pairing, authorization and thread history. For
[linked activity](src/peerActivity.ts), `FeatureInvocation.readPeer` returns
counts for up to 100 messages and 100 runs at a thread revision. Coverage tells
the caller when either count is partial. The [hosted engine](../../crates/tracedecay-engine-node)
already builds without the SDK or the Remote Brain protocol. Standalone
deployments still use the SDK remote client and the daemon’s opt-in TLS
listener for durable capture, replay and exact queries.

The [hosted client](src/client.tsx) imports the shared Squad view from the
TraceDecay workspace. T3 supplies the plugin API and the scoped Effect services.
The [standalone dashboard](../../docs/dashboard.md) uses the daemon's HTTP
listener. Only standalone CLI, MCP and Hermes dashboard users install
`@tracedecay/dashboard` in the serving profile.

## Shared behavior and remaining Rust callers

Crate names below omit the `tracedecay-` prefix. A row describes the current
boundary and the evidence needed to move it. A matching operation name alone
does not establish a migration.

| Workflow | Current owner and callers | Disposition |
| --- | --- | --- |
| Impact and saved decisions | [Effect services](src/core/impact.ts) compose code analysis and decision history. The hosted [adapter](src/impactHost.ts) uses host scope and storage. The [local entry point](standalone.mjs) uses Git and a local SQLite history. | Keep one application policy in Effect. Match freshness, denial, unavailable, cancellation and cleanup across both adapters before moving additional CLI readers. |
| Source reads, symbols, graph traversal and ranking | [Project code](src/core/projectCode.ts) and the [worker](engine.mjs) call the retained [Node-API engine](../../crates/tracedecay-engine-node). Rust owns parsing, generation storage, selectors and scoring through `code-extraction`, `code-index` and `memory-ranking`. | Keep the native algorithms. Test the [query contracts](CODEGRAPH.md), a single active indexer, edits, bounded work and cancellation. The standalone daemon still uses graph storage, graph queries and index scheduling. Remove a scheduler only after its last writer moves. |
| Admission, evidence and context | T3 owns thread and run identity, evidence access, worker lifetime, consent and delivery. The remote derives bounded views. Standalone `agent-hosts`, `hooks`, `capture`, `host-admission` and `session-runtime` still receive provider observations. | Keep standalone capture. For each [hook consumer](HOSTED-EVIDENCE.md), prove equivalent evidence or expose the gap. Never reconstruct a missing provider event from timing. |
| Memory, receipts and history | T3 owns hosted collections. [Adoption](ADOPTION.md) exposes reviewed facts and summary lineage separately from recall. The [standalone CLI](STANDALONE.md#local-conversations-and-cited-summaries) stores file decisions and explicitly submitted public exchanges. It binds the [summary reader](src/lcm/standalone.ts) to a revision of the local conversation history. External edits and redactions require a caller update. Rust `session-memory`, `global-db`, `sessions`, `store` and `lcm` still own profile records, legacy command replay and history. | Keep the original store available for reconciliation. Prove aliases, receipts, competing revisions, tombstones, rebuild and rollback under one writer before a cutover. Qualify plugin rollback and host schema downgrade independently. |
| Generation and automation | The remote plans eligible work and uses host execution for opted-in generation. Scout and recall need no model. Standalone `automation`, `automation-runtime` and application services still serve jobs and provider workflows. | Move extraction, reflection, skill review, rollups and user schedules individually. Verify retry, cancellation, usage, late consent changes and restart before deleting the old job and its dependencies. A plan is not a scheduled job. |
| RPC, MCP and UI | The host authorizes RPC and MCP requests. The plugin exposes [code queries](src/codeQuery.ts) and the [adopted history panel](src/AdoptedPanel.tsx) reads reviewed decisions and summaries through [scoped operations](src/adoption/readDefinition.ts). Rust `cli`, `mcp`, `lsp`, `dashboard-api` and `application` still serve standalone clients. | Keep adopted records read-only. They lack fields required by the original fact and summary responses. Verify each external caller’s scope, result and error behavior before retiring its host route. |
| Process and transport | The published `sdk-node` uses the daemon API. The hosted worker loads `engine-node` directly. `daemon-control`, `daemon-service`, `daemon-protocol`, `sdk` and profile configuration still support standalone clients, including [CLI indexing](../../crates/tracedecay-cli/src/commands/index.rs) and [storage maintenance](../../crates/tracedecay-cli/src/commands/storage.rs). | Keep the HTTP client contract while callers depend on it. Move ordinary I/O, deadlines, configuration, retries and backpressure to shared Effect services workflow by workflow. Preserve the native storage and parsing boundary. |
| Linked activity and Remote Brain | T3 serves bounded linked thread activity. Standalone capture, drain, replay and exact observation queries still use Remote Brain. | Follow the [profile procedure](../../docs/REMOTE-BRAIN-RETIREMENT.md). A clear spool does not prove that a replacement can read the observations. Preserve the original profile and its recovery path. |

## Before removing a path

1. Name the last caller, the replacement entry point, the authoritative writer
   and all durable data unique to the old path.
2. Run the same request through both paths on disposable copies. Compare
   identities, scope, coverage, edits, failures and cancellation. Repeat after
   restart and projection rebuild. Record any deliberate contract change.
3. Prove that disabling the new path stops pending work and that rollback
   preserves erasures, consent and the single writer. Verify standalone startup
   with T3 unavailable and hosted startup with no daemon.
4. Delete the superseded handler, schedule and unused dependencies together.
   Re-run the caller tests against installed artifacts and record the exact host,
   remote and native target. Leave the path in place if unique data or callers
   remain.
