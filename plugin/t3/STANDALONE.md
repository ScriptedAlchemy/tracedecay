# Standalone impact, decisions, conversations and code queries

`standalone.mjs` runs TraceDecay's impact read without T3. It composes the
shared core in `src/core/impact.ts` with a local SQLite decision history and the
native reader. The T3 host composes the same core with its own storage and
evidence services. Neither composition falls back to the other.

Run these commands from the TraceDecay checkout. Set `CHECKOUT` to the Git
worktree root you want to inspect. For saved decisions, set `HISTORY` to a
SQLite file outside that worktree.

See the [caller matrix](CALLER-MATRIX.md) for the CLI, MCP, hooks and LSP checks.

## Dependencies

Use Node with TypeScript type stripping, `node:sqlite`, and `import.meta.main`
enabled, and Git on `PATH`. The standalone npm package uses stock Effect 4.2.1.
Plugin development uses T3's Effect 4.2.0 pin with the upstream T3 MCP Events
patch. For code analysis, build the native addon at
`bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node`.

The standalone runtime needs Effect and Git. Code operations load the addon in
process. Conversation operations require no addon, daemon or provider.

## Build and install the standalone CLI

Use Node 26 or newer. Run `pnpm install --frozen-lockfile` from the workspace
root to get the pinned standalone Effect package and dashboard build tools.
Build the native addon for the machine that will run the CLI. From the checkout,
pack the CLI into a fresh directory outside the repository.

```sh
out=$(mktemp -d)
node plugin/t3/package-standalone.mjs "$out/package"
npm pack "$out/package" --pack-destination "$out" --ignore-scripts
```

To use a prebuilt addon, pass `--addon <path> --addon-sha256 <trusted-digest>`
to the packer. The packer verifies the digest before loading the addon.
On a matching machine with Node and Git, install the tarball into an empty
directory and run the local executable.

```sh
npm install --offline --ignore-scripts --prefix "$out/consumer" "$out"/tracedecay-standalone-*.tgz
"$out/consumer/node_modules/.bin/tracedecay" "$CHECKOUT" src/lib.rs
```

The package includes the CLI, worker, platform-specific addon and stock
Effect 4.2.1. Both JavaScript entry points share the bundled dependency. The installed
CLI runs without a T3 checkout or daemon. In the examples below, replace
`node plugin/t3/standalone.mjs` with the installed executable.

## Impact and decisions

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY" --remember "Keep the public function"
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs --history "$HISTORY"
```

The first command reads the file's symbols, callers and reaching tests with an
in-memory history. `--history` names the SQLite file where `--remember`
saves decisions. A decision is saved only when the source is indexed, and
the result is read again after the write. Every worktree of one repository shares
one decision sequence. The history key includes the canonical shared Git directory
and its filesystem identity. Commits and branch changes preserve that key. A new
repository at the same path starts a separate sequence. Moving the Git directory
or restoring it onto another filesystem can also change the key. Each decision reports `matching`,
`changed`, `other-worktree` or `unavailable` against the current source.
Impact returns the four newest decisions for the selected path and sets `more`
when older decisions exist. Standalone decisions have a null `threadId`. The
host records the authoring thread and can include linked pull request checks.

If another writer holds the history lock, saving or adopting a decision returns
`{"state":"conflict"}` and exits with status 1. Read the history again before
retrying. A refused write leaves the revision unchanged.

Older histories identify a checkout only by path. A read that finds these records
returns `incompatible`. Verify the records belong to this repository before
adopting them. Set `CHECKOUT` to the main checkout for the shared sequence, then
repeat for any linked checkout with an older independent sequence.

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --history "$HISTORY" --adopt-history
```

Adoption validates every record and then moves the records into the main sequence
in one SQLite transaction. The main sequence keeps its revisions, including
previously adopted entries. If both main sequences already contain decisions,
adoption refuses the merge with `conflict`. Each independently adopted linked
record keeps its original revision as `checkoutRevision`. The command prints
`{"moved":n,"projectRevision":r}`. Running it again moves zero records.

### API

```js
import { adoptHistory, standalone } from './standalone.mjs';

const controller = new AbortController();
const read = await standalone({ root, path: 'src/lib.rs', symbol: 'target', history, signal: controller.signal });
const saved = await standalone({ root, path: 'src/lib.rs', history, note: 'Keep the public function' });
const adopted = await adoptHistory({ root: linkedRoot, history });
```

Each `standalone` call closes the native reader and SQLite connection on exit.
Adoption opens only the history. Cancellation before the insert prevents a
save. Cancellation during the subsequent read leaves the committed decision intact.

## Local conversations and cited summaries

Use `--conversation` with a private `--history` file outside the checkout. Send one
UTF-8 JSON request on standard input, up to 262,144 bytes. The process prints one
JSON result. The JS API is `standaloneConversation({ root, history, request, signal })`.

This is a local record of public exchanges you explicitly submit. Use a separate
history per trust boundary and grant capture only for the selected provider and
session. The grant returns a consent revision and cursor. Recording requires both
values and advances the cursor in the same transaction as the exchange. Use
`capture-status` to recover the current cursor after an interrupted request.
`capture-revoke` stops further recording under that grant. Granting again issues a
new consent revision and preserves the cursor. The caller supplies already
sanitized user and assistant messages and submits any later edits or redactions.
Anyone with access to the file can read its contents. A publication is a
caller-supplied summary of the whole exchange.

The following example records an exchange, publishes a summary and reopens the
citation in separate processes. It uses `jq` to carry revisions between requests.

```sh
conversation() {
  node plugin/t3/standalone.mjs "$CHECKOUT" --history "$HISTORY" --conversation
}
consent=$(printf '%s\n' '{"operation":"capture-grant","provider":"local","sessionId":"design"}' | conversation)
saved=$(printf '%s\n' "$consent" | jq '{operation:"record",provider:"local",sessionId:"design",
  runId:"first",revision:null,consentRevision,cursor,
  messages:[{id:"q",role:"user",text:"What must stay stable?"},
            {id:"a",role:"assistant",text:"Keep the export name stable."}]}' | conversation)
printf '%s\n' "$saved" | jq '{operation:"publish",provider:"local",sessionId:"design",
  runId,revision,summary:"Keep the export name stable."}' | conversation
printf '%s\n' '{"operation":"recall","provider":"local","sessionId":"design","query":"stable export"}' |
  conversation | jq '.hits[0] | {operation:"expand",provider:"local",sessionId:"design",
                                 runId:.id,revision,budget:1000}' | conversation
```

Each request needs a `provider` and `sessionId`. The physical repository and
worktree are also part of the scope. Linked worktrees share file decisions but
have separate conversations. The following operations take a `runId`.

- `record` creates a run with `revision: null`. To replace the messages, pass
  the current revision. This drops the prior summary. Each request also carries
  `consentRevision` and `cursor`. Supply 1–24 unique message
  IDs with role `user` or `assistant`. Each text can have up to 24,000 UTF-16 units
  and must fit one 32,000-byte leaf including 128 bytes of framing.
- `capture-gap` records missing evidence under the same consent and cursor
  checks as `record`. Pass `runId`, `revision`, `consentRevision`, `cursor` and
  a `gap` of `source-unavailable`, `source-truncated` or `source-withheld`.
  Its `evidence-gap` receipt identifies the run, revision and reason. Planning
  and expansion surface this gap. Recall and handoff list gaps beside results.
- `plan` returns the current revision, ordered citations, publication status and
  half-open leaf ranges for the completed exchange. Use it to recover a revision.
- `publish` requires a current revision and a `summary` of up to 4,800 UTF-16 units.
  Use the new revision it returns for every subsequent read or write.
- `expand` takes a revision and a source text `budget` of 2–8,000 UTF-16 units.
  Continue with `nextOffset` and `nextTextOffset` as `offset` and `textOffset`
  on the same revision until both are null. The page also includes the summary
  when published. The budget applies to message excerpts.
- `redact` requires a current revision. It replaces the exchange and its summary
  with a tombstone that rejects replay. Write connections enable SQLite
  `secure_delete`. Copies, previously exported archives, and WAL files can retain
  earlier bytes.

`export` returns an `archive` and `nextAfter`, both scoped to the selected provider
and session. Pass `nextAfter` as `after` until it is null. Each page reflects the
database at the time of that request. `import` accepts the page's `archive` in the
same scope. It rejects conflicting live revisions atomically and preserves
tombstones. Importing an archive leaves capture grants and cursors unchanged.
`erase` revokes capture and tombstones all exchanges in the selected scope.

On POSIX systems, a newly created history has owner-only permissions. An
existing file with group or other permission bits is refused.

For session reads omit `runId`. Both operations consider the latest 24
non-redacted runs in recording order. `coverage.more` signals an older tail.
The optional `limit` is 1–5 and defaults to 5.

- `recall` ranks summaries matching every whitespace-separated term in `query`,
  ignoring case. Set `target` to `"messages"` to search the recorded exchange
  instead. Message hits carry citations only. Use `expand` to retrieve text.
  `moreMatches` reports further matches in the window.
- `handoff` offers whole published summaries with their citations newest first.
  `moreOffers` indicates additional publications in the window. The caller
  decides whether to pass the offers on.

Conversation failures print a JSON `state` and exit nonzero. An unknown run in
the selected scope returns `denied`. Missing storage or no visible runs returns
`unavailable`. Replaced or redacted evidence returns `stale`. A busy writer
returns `conflict`. Invalid input, damaged evidence and invalid paging return
`invalid-input`, `invalid-record` and `invalid-cursor` respectively. Interrupting
a pending write rolls it back. After `cancelled`, check the current revision
before retrying because the commit may already have completed.

## Code queries and repository maps

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"symbols","filePath":"src/nested/defs.ts"}'
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"callers","symbol":{"name":"greet","filePath":"src/nested/defs.ts"}}'
node plugin/t3/standalone.mjs "$CHECKOUT" --survey \
  '{"directory":"src","offset":0,"branches":false,"filesOnly":true}'
```

Each command accepts one JSON request of up to 65,536 bytes and prints one JSON
result. Use a checkout-relative path in a code query. In a map request, set
`directory` to `""` for the root. With `filesOnly: true`, a directory page includes
files in nested directories. Use `offset` to read the next page. Survey entries
count changed files. The `changes` list tracks recent renames and deletions.

Each CLI invocation starts a fresh in-memory index. A CLI `freshness` request
reports an unindexed checkout. To inspect changes against a prior graph query,
reuse one reader through the API. The hosted project worker retains its reader
across requests and can report a stale generation before the next graph read.
Graph coverage describes a bounded sample in both environments. Survey checkout
IDs are scoped to the environment. Native generation and graph symbol IDs are
scoped to the project. Compare graph evidence across environments by source
path and span.

### Read within an Effect scope

Pass your checkout root and cancellation signal to `readCheckout`.

```js
import * as Effect from 'effect/Effect';
import { openStandaloneQueries } from './standalone.mjs';

export function readCheckout(root, signal) {
  const program = Effect.scoped(Effect.gen(function* () {
    const reader = yield* openStandaloneQueries({ root });
    const callers = yield* reader.projectCode({
      operation: 'callers',
      symbol: { name: 'greet', filePath: 'src/nested/defs.ts' },
    });
    const map = yield* reader.survey({ directory: 'src', offset: 0, branches: false });
    return { callers, map };
  }));
  return Effect.runPromise(program, { signal });
}
```

Interrupting an active read closes the reader. Later queries in that scope fail
with reason `unavailable`. Open a new scope to query again.

## Automation

Automation takes a separate private SQLite file and needs no checkout. The
parent directory must already exist. To inspect a configuration, run

```sh
tracedecay --automation '{"operation":"status"}' \
  --automation-store "$HOME/automation.sqlite" \
  --automation-config "$HOME/automation.json" \
  --automation-output "$HOME/automation-output"
```

A missing config file disables automation. Its JSON schema has version 1,
`settings`, `jobs` and `summaryConsent`. Use `--list-operations` for the
request schema. Change `status` to `tick` for one scheduling pass. Commands
take a lease and report `busy` if another process owns it. No scheduler
continues after exit. The CLI has no generation backend bound. A job that
requires one records `generation-unavailable` with no charge. Embedders can
bind generators through `standaloneAutomation`. An uncertain dispatch
requires explicit acknowledgment before retry.

## Errors

Single-command invocations return 0 on success, 1 for a reported failure,
2 for usage errors and 70 for an internal defect. Usage errors go to stderr.
On cancellation the CLI reports 130 for SIGINT or 143 for SIGTERM. A second
signal stops waiting for cleanup. MCP has its own stdio shutdown protocol.

For storage and code query errors, match `_tag: 'FeatureProjectStorageError'`
and `reason` across both compositions. Standalone defines its own error class.

| Reason | Cause |
| --- | --- |
| `invalid-input` | A malformed request or path, a checkout missing from its repository's worktree list, or adoption from the main checkout |
| `unavailable` | A missing checkout, a closed reader, or evidence the reader cannot supply |
| `invalid-record` | A stored decision that fails validation or belongs to another path or revision |
| `incompatible` | Checkout-local history that has not been adopted |
| `conflict` | Another writer holds the history lock or advanced the project revision during a save |

The CLI rejects `--remember` without `--history` as a usage error. A malformed
impact path returns `invalid-input`.
