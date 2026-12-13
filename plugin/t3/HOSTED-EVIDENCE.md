# Where TraceDecay gets evidence in T3

Use T3's records for work that runs in T3. Keep standalone capture for work
done in other clients. Enabling the hosted plugin does not import those
clients' histories or retire their stores.

## Find the source of an observation

Start with the environment, project and thread. Use the checkout identity
for file and decision reads. Within the thread, match the recorded run,
item and execution owner at the same revision. A fork, resumed session or
provider transfer needs a recorded link. Similar names, branch labels and
timestamps cannot establish one. If a link is missing, leave the relationship
unknown.

The [standalone runtime](../../crates/tracedecay-contracts/src/retrieval/hook_runtime_surface.rs)
accepts the following requests. This table describes the closest hosted
behavior and the data that still needs the standalone adapter.

| Standalone request | Hosted behavior | What stays separate |
| --- | --- | --- |
| `HookV2Admit` | The [project worker](src/server.ts) follows membership and thread changes. It rereads [execution evidence](src/evidence.ts) to publish the roster. | The native envelope, provider sequence, local admission and spool remain with the external client. |
| `HookV2DeliveryReceipt` | T3 records the outcome of [context delivery](src/context.ts) for the turn. An accepted or uncertain send suppresses an exact retry. | A T3 receipt does not acknowledge delivery of external guidance. |
| `HookV2FeedbackNoticeDelivery` | The decision panel records an explicit verdict against a cited revision. | No T3 equivalent acknowledges a standalone feedback notification. A verdict is a separate action. |
| `IngestTranscript` | T3 owns messages, runs and turn items. Summary tasks read ordered sources after completion. | External transcript ingestion and search stay in the session store. The hosted worker does not scan provider homes. |
| `CodexCompact`, `ClaudeCompact`, `CursorCompact` | A recorded compaction item can supply status and time. Missing or ambiguous evidence leaves the indicator blank. | Native pressure signals, compacted text and token accounting cannot be recovered from this indicator. |
| `HermesReceipt`, `HookV2ProfileAdmit` | No projectless admission path. Hosted reads require an authorized T3 scope. | Retain the profile's receipt ledger and user memory. |
| `ResetCounter` | No hosted reset operation. | The standalone project owns the local counter. |

### Interpreting native hook events

The [native support matrix](../../crates/tracedecay-hooks/src/lib.rs) distinguishes
direct observations, derived receipts and unsupported events by client.
Check it before comparing two clients.

| Event family | What to check in T3 |
| --- | --- |
| `SessionBoundary` | Inspect the thread, run and provider thread for recorded lifecycle and lineage. A completed run can trigger an opted-in summary. It does not prove the provider session ended. |
| `PromptBoundary` | A direct user message can request Scout or recall at turn start or steer. T3 revalidates the selected sources before delivery. There is no automatic injection on every prompt. |
| `ToolLifecycle` | Match the turn item with its node, subagent and run. Open a pending request in its owning thread. Only T3 can approve it. Tool labels alone do not establish ownership or completion. |
| `SavedEdit` | [Scout](src/scout.ts) checks file-change items. Impact and caller queries use saved bytes from the authorized checkout. A tool name cannot prove a write. |
| `TestLifecycle` | Inspect recorded tool activity for observed execution. A candidate returned by the code engine only describes static relationships. It cannot establish a test result. |

Use the explicit PR link for forge observations. Preserve each part's
observation time, missing fields and truncation. Verify both Git revisions
independently before attributing a patch or check to a particular change.
A branch name or a green check alone says nothing about unsaved edits.

## Keep external data reachable

Paired thread activity returns counts, revision and coverage. It cannot drain
a Remote Brain spool, replay an observation, transfer a fact or answer an
exact shared-history query. Keep the enrolled node and its writer available
for those workflows. A successful paired read is insufficient evidence for
deleting or disabling a standalone store.

Keep project and profile facts, feedback, tombstones, session sources and
summary references with their current writer until a reviewed export and
reopen test covers them. The [fork adoption procedure](ADOPTION.md) only
covers the records it explicitly lists. For independent local queries, see
[standalone operation](STANDALONE.md).
