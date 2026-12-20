# Who owns each workflow?

TraceDecay runs one Effect v4 application in two environments. The
[standalone entry point](standalone.mjs) resolves a physical Git checkout
and opens files selected by the operator. [The T3 server](src/server.ts)
takes scope, storage, evidence, and tasks from the host. Neither environment
starts a TraceDecay daemon. The [caller matrix](CALLER-MATRIX.md) links each
entry point to its tests.

## Application boundaries

| Workflow | Rule shared by both environments | Where state lives |
| --- | --- | --- |
| Source, callers and tests | The reader checks checkout identity and verifies the bytes behind displayed evidence. Receiver-name suggestions cannot establish reachability. | A bounded reader owns native generations. LSP document revisions live only in the editor connection. |
| Decisions | File impact, citation status, lexical matching, context selection and review use the same policies. | Standalone stores decisions by Git project in the selected private history file. T3 owns its project records and thread provenance. |
| Conversations | Retrieval expands current, cited source revisions. A gap cannot stand in for an observed message. | Standalone binds consent and messages to the physical checkout, provider and session. T3 supplies thread events and consent. |
| Generation | Recheck the selected source and permission before dispatch. Preserve uncertainty after a possible send. | Standalone holds a lease in the automation database. T3 uses its task and generation services. |
| Clients | The CLI, MCP, LSP, SDK and local dashboard route requests through the application. | The standalone dashboard opens a private loopback listener only on request. T3 supplies its own UI and transport. |

Rust builds the [Node-API addon](../../crates/tracedecay-engine-node).
Parsing, graph generations, selectors and native scoring stay behind that
boundary. The application controls sampling, cancellation, evidence checks
and resource lifetime. Each host chooses its own storage and generation
bindings. A standalone invocation cannot discover or inherit a T3 grant.

## User data, consent and erasure

Use a new private history file for each trust boundary. Linked worktrees
share project decisions when given the same file. Every citation records
the originating worktree. Conversation grants and summary targets remain
specific to one checkout. The history writer commits a revocation, redaction
or erasure and its invalidation record together. The automation writer
consumes those records at the next command or scheduler pass using the
same checkout and history. Reads never perform that cleanup.

If a scheduler is stopped, run a bound [tick](STANDALONE.md#automation)
to discard any checkpointed answer. An interrupted attempt that may have
reached the provider still needs an explicit acknowledgement. A new capture
grant cannot authorize a summary prepared against an earlier revision.
Withdrawing capture stops future collection. To remove content, redact the
exchange, erase the session or retract the decision.

### Existing installations

Finish pending deliveries and any required export, erasure, source edit
reconciliation or remote spool processing **with the owning installation**
before retiring it. Stop its services and remove old hook registrations.
The standalone application refuses native profiles and foreign databases.
It leaves their bytes, receipts, tombstones and spools in place. It cannot
read or selectively erase those records. There is no automatic import.
The standalone history transfer commands cover Effect history only.

## Retired entry points

The Rust CLI, daemon, updater, service manager, HTTP API, SDK bridge and
host installer have been removed. Register each [external host](../README-host-bundles.md)
using its own configuration. The CLI does not apply source edits, manage
agent profiles, sync Remote Brain, or expose daemon administration.
Standalone decisions replace manual knowledge notes. Automatic extraction,
reflection and scheduled skill writing have been retired. See
[automation and recovery](AUTOMATION.md) for the jobs and providers that run.
