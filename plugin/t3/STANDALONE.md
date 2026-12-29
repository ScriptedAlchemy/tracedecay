# Standalone CLI, MCP and language server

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

## Install a release

Each GitHub release carries this package, built once per platform. The
platform archive holds its files under `package/`, and the MCPB holds the same
files under `server/`. On npm, `@tracedecay/standalone-<os>-<cpu>` holds the same
files, and `@tracedecay/standalone` is a small launcher that depends on all four
at its exact version. npm installs the one that matches. The launcher runs it in
process, or names the missing or unsupported platform. `package-npm.mjs` makes
both from the tested tarball. On Linux and Apple silicon macOS, `install.sh` verifies
the archive and links `tracedecay` to the unpacked package; see the
[user guide](../../docs/USER-GUIDE.md#installing-tracedecay). An MCPB host
asks for the Git checkout to serve and runs
`node server/plugin/t3/standalone.mjs <checkout> --mcp` with Node 26 or newer.

## Build and install the standalone CLI

Use Node 26 or newer. Run `pnpm install --frozen-lockfile` from the workspace
root to get the pinned standalone Effect package and dashboard build tools.
Installation prepares the project code schema from the same pinned T3 revision
used by the companion. The packer bundles that schema so the installed CLI can
run offline with no T3 installation.
Build the native addon for the machine that will run the CLI. From the checkout,
pack the CLI into a fresh directory outside the repository. Run `npm pack`
inside the staged package so npm includes the bundled Effect runtime.

```sh
out=$(mktemp -d)
node plugin/t3/package-standalone.mjs "$out/package"
(cd "$out/package" && npm pack --pack-destination "$out" --ignore-scripts --offline)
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
Effect 4.2.2. The CLI and the worker share the bundled dependency. A hook without a history file
loads no Effect code. Configured hooks load a separate capture bundle that
includes only the parts of Effect they use. The installed CLI runs without
a T3 checkout or daemon. In the examples below, replace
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
the result is read again before commit. `--deadline-ms` bounds both reads.
If either read times out, the command leaves the decision sequence unchanged.
Both reads finish before the save locks the history file, so hooks and other
commands can write to it while the checkout is indexed. A save appends after
any decision already in the sequence when it reads the sequence. If another
process saves a decision for the repository after that read, the command
returns `conflict` and saves nothing.

Notes are saved as written, including any password in them.
Every worktree of one repository shares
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
Adoption opens only the history. A save commits after the second read and
identity checks. If cancellation interrupts those checks, the transaction rolls
back. After an interrupted call, read the history before retrying.

### Recall, context, feedback and retraction

`--decisions` reads or changes saved decisions in the same `--history` file.
Pass one JSON request as the argument. The JS API is
`standaloneDecisions({ root, history, request, signal })`.

```sh
decisions() {
  node plugin/t3/standalone.mjs "$CHECKOUT" --history "$HISTORY" --decisions "$1"
}
decisions '{"operation":"recall","query":"public function","limit":8}'
decisions '{"operation":"context","path":"src/lib.rs"}'
decisions '{"operation":"feedback","path":"src/lib.rs","revision":1,"verdict":"unhelpful","feedbackRevision":0}'
decisions '{"operation":"retract","path":"src/lib.rs","revision":1}'
```

`recall` ranks the repository's decisions by the words of `query`, optionally
for one `path`, and returns up to `limit` (1 to 16, default 8). It scans the
1,024 newest decisions and reports `coverage` as `partial` when older ones
exist. `context` selects the four newest decisions that this checkout saved for
`path`, the same selection the T3 host makes for `tracedecay recall <path>`, and
sets `more` when others exist. Both return `projectRevision` and decisions with:

- `source`: `matching` when this checkout's file still has the cited bytes,
  `changed` when it does not, `other-worktree` for a decision another checkout
  saved, or `unavailable` when the file cannot be read.
- `verdict` and `feedbackRevision`: the current feedback, or `null` and 0.
- `review`: whether curation recommends reviewing the decision. Only an
  `unhelpful` verdict on a matching decision can set it.

`feedback` records `helpful`, `unhelpful`, `irrelevant` or `null` for one
decision. Pass the `feedbackRevision` the last read returned. A different value
returns `conflict`. Feedback applies only to a `matching` decision. A changed
file or a decision from another checkout returns `stale`. The result carries
the new `feedbackRevision`.

`retract` replaces the decision with a tombstone and deletes its feedback in
one transaction. SQLite overwrites the erased bytes. The revision stays
reserved, so later decisions never reuse it. Retracting again returns the same
receipt. Impact, recall and context omit retracted decisions, and feedback on
them returns `conflict`. A path or revision that does not name a decision of
this repository returns `conflict`.

Feedback and retraction need an existing history. Recall and context on a
missing history return no decisions and create no file.

## Local conversations and cited summaries

To record provider events, [register a hook](../README-host-bundles.md).
Registration and a session grant are separate steps.

Use `--conversation` with a private `--history` file outside the checkout. Send one
UTF-8 JSON request on standard input, up to 262,144 bytes. The process prints one
JSON result. The JS API is `standaloneConversation({ root, history, request, signal })`.

This is a local record of public exchanges you explicitly submit. Use a separate
history per trust boundary and grant capture only for the selected provider and
session. The grant returns a consent revision and cursor. Recording requires both
values and advances the cursor in the same transaction as the exchange. Use
`capture-status` to recover the current cursor after an interrupted request.
`capture-revoke` stops further recording under that grant. Granting again issues a
new consent revision and preserves the cursor. The caller supplies user and
assistant messages and submits any later edits or redactions.
Anyone with access to the file can read its contents. A publication is a
caller-supplied summary of the whole exchange.

Messages, summaries and imports are stored as written. TraceDecay does not look
for passwords or keys, so one in a conversation is saved, recalled, exported and
sent to a summary model like any other text. Use `redact` or `erase` to remove
it. Earlier releases replaced such text with markers, for example
`[TraceDecay redacted: exact credential]`. Those records still open. The original
text was not kept and cannot be restored. Importing an older archive that still
holds it keeps the stored copy, counts that run as `masked` and imports the rest.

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
- A hook that sends a native event again with its text replaces a gap saved for
  that event. It never replaces saved text or a redaction.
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

### Transfer and erase history

Use the same physical checkout, provider and session for each step. For a
rebuild, choose a fresh private SQLite file for the destination.

1. Submit an `export` request. Keep the complete `archive` from the response.
   Pass the entire `nextAfter` object unchanged as `after` on the next request.
   Stop when `nextAfter` is null. A bare sequence number is invalid. A change
   to the source or a mismatched continuation returns `stale`. Restart the
   export from the first page.
2. Submit each page in order as
   `{"operation":"import","provider":"local","sessionId":"design","archive":…}`.
   Keep the archive and its page metadata intact. Each request must fit the
   262,144-byte limit, including the envelope. Each page commits separately.
   After interruption, retry the last page. For an ordinary archive, sending
   its first page again restarts the transfer even if that page is unchanged.
   If a later page then returns `stale`, resend the intervening pages in order.
   A conflicting live revision rejects that page. Import preserves local
   capture grants, cursors and unrelated runs.

`erase` revokes capture, retains the cursor and tombstones every run in scope,
including evidence gaps. Even after a new grant, imports suppress previously
unseen live rows and gaps because an archive cannot prove their freshness.
Use a new grant and a new run ID for fresh recordings.

The first marked page of an erased scope applies this protection during a
rebuild. Only the exact remaining pages of that transfer can restore the
retained rows. Reads, export, recording and summary publication return `stale`
while those pages are pending. To resume, import the remaining pages in order.
You can still `redact` a run by its known revision, or use `erase` to cancel the
transfer and erase the local scope. Older version 1 archives without the scope
marker carry only per-run tombstones. Keep the marker and use a reader that
understands it.

On POSIX systems, a newly created history has owner-only permissions. An
existing file with group or other permission bits is refused. Native TraceDecay
profiles, foreign SQLite schemas and unsupported journals return `incompatible`
with recovery guidance. An unreadable store returns `unavailable` with
`diagnostic.format` set to `unreadable-store`. Leave the original intact and
select a separate private history.

### Hook delivery results

A hook that fails prints one JSON `state` and saves nothing. Neither the state
nor its recovery text quotes the event.

| State | Meaning | Send the same event again? |
| --- | --- | --- |
| `incomplete-input` | The host closed the input before the event ended | Yes |
| `conflict` | Another writer held the history until the wait ended | Yes |
| `storage-failed` | The accepted event could not be written | Yes, after checking free space and file access |
| `cancelled` | The host stopped the hook | Yes. `stale` then means it had already committed |
| `stale` | The event is already recorded, or the history changed meanwhile | Check `capture-status` first |
| `retired-command` | The Rust application registered this hook. [Remove it](../../docs/USER-GUIDE.md#upgrade-from-the-rust-application) | No |
| `denied`, `invalid-input` | No consent for this session and checkout, or an event this provider does not send | No |

Hosts kill most hooks after five seconds. A hook stops waiting for other writers
4 seconds after it starts so it can still report the result. An event with a
native ID is then looked up once, without waiting for the history, until 4.3
seconds after the start. If another delivery already saved it, the hook answers
`stale`. Otherwise, or if the lookup does not finish, it answers `conflict`.

After verifying the checkout and reading consent, a hook leaves a private
SQLite journal beside the history with the suffix `.hooks`. It contains only
random IDs, grant-salted file and event identifiers, a sequence number, a process ID and a time.
No message or message digest enters the journal. The next successful hook
for the same grant checks abandoned deliveries against committed run IDs,
including redactions. Each missing event advances the cursor once and appears
as a `source-unavailable` gap with a `hook-lost:` run ID. If the same native
event is saved later under that grant, the save redacts its gap. An event
without a native ID carries its journal identifier in its run ID, so a saved
event is recognized even if the journal was busy. An event lost under
one grant and saved under a later one stays listed as a gap, because the two
grants share no identifier. `capture-status` lists up to 24 such gaps.
`handoff` includes them in its usual recent window.

Replacing a grant invalidates its old markers immediately. If cleanup is
busy, the command still returns the new enabled grant. The next hook that
leaves a marker also removes those of every withdrawn grant, for example after
a withdrawal was killed before its cleanup. Until then they show only times,
process IDs and how many deliveries were pending. Someone who kept the old
`consentRevision` could also check a guessed event ID against them. A hook
leaves no marker if its history was deleted or moved in the meantime, but an
empty `.hooks` file can remain.

Moving or replacing the file breaks the binding. Stop writers before moving a
history and move its `.hooks` database with it. Keep each SQLite rollback journal with its database.
Cleanup only checks the current path. If you leave the marker database behind,
its entries can remain indefinitely. Remove the old marker files once you
have verified that no history still uses them.

`capture-revoke`, `erase` and an import that applies an erasure also remove the
markers. They wait up to two seconds for overlapping hooks to let them commit,
then up to two more to clear the journal. The answer tells you what happened:

| Answer | Consent and runs | Markers | What to do |
| --- | --- | --- | --- |
| The usual result | Committed | Removed at the current path | Nothing |
| The usual result with `"markerCleanup": "pending"` | Committed. No hook can record under the old grant | Some may remain. They hold no message text and cannot create a gap | Retry `capture-revoke` or, if erasing without a consent ledger, repeat `erase` |
| `conflict` | Unchanged. Capture may still be enabled | Unchanged | Send the same request again. An import can also conflict with a live revision, which a retry does not fix |

Keep the `erased` count from the first result. A repeated `erase` counts only
runs it erases itself, so it normally answers `0`. If cleanup stays pending
while no hook runs, check that the `.hooks` file and any `.hooks-journal` are
private regular files. Hooks save events but leave no markers until they are.
A lone `.hooks-journal` also leaves cleanup pending. Restore the matching
marker database before retrying, or remove the orphan after confirming that
no process needs it for recovery.

An event without a native ID cannot be matched to an earlier attempt. Sending
it again always creates a new run. If the first attempt was saved, the history
holds the event twice. If it was lost or answered `conflict`, its gap can still
appear and stays after the second attempt is saved.

Only a later successful hook under the same grant turns a marker into a gap.
If the last delivery of a session is lost, `capture-status` and `handoff` do not
show it. The journal keeps the newest 256 deliveries across all sessions in the
history. On access it drops entries older than a day or dated in the future,
so a clock change can also discard a marker. A process stopped during startup
before consent can be read, an exclusive writer blocking that read, a journal
busy for more than 50 milliseconds, or a reused process ID can leave a loss
undetected. Hooks do not retry lost events.

### Session reads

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
returns `conflict`. Invalid input and damaged evidence return `invalid-input`
and `invalid-record` respectively. Input that ends early returns
`incomplete-input`. An invalid expansion cursor returns
`invalid-cursor`. Interrupting
a pending write rolls it back. After `cancelled`, check the current revision
before retrying because the commit may already have completed.

## Code queries and repository maps

When a worker cannot answer, the CLI prints the cause and retry guidance in
`diagnostic`. The worker sends the same fields to T3, for example
`{"state":"unavailable","cause":"stale","retryable":true}`. Retry a
`timeout` or `stale` read once the checkout settles. For `missing` or
`invalid-input`, check the path and selector. For `unreadable`, check Git,
permissions and encoding. Narrow the request for `limit`. Report an
`internal` failure with the operation and error category from stderr.

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"symbols","filePath":"src/nested/defs.ts"}'
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"callers","symbol":{"name":"greet","filePath":"src/nested/defs.ts"}}'
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"affected","filePath":"src/nested/defs.ts","lineRanges":[{"start":2,"end":4}]}'
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"dead-code","filePath":"src/nested/defs.ts"}'
node plugin/t3/standalone.mjs "$CHECKOUT" --source \
  '{"symbol":{"name":"greet","filePath":"src/nested/defs.ts"}}'
node plugin/t3/standalone.mjs "$CHECKOUT" --source-range \
  '{"path":"src/nested/defs.ts","startLine":1,"endLine":40}'
node plugin/t3/standalone.mjs "$CHECKOUT" --survey \
  '{"directory":"src","offset":0,"branches":false,"filesOnly":true}'
```

`CHECKOUT` must be the root of a Git working tree. A path inside a checkout, a
plain directory or a bare repository is refused with `invalid-input` and a
`diagnostic` naming the searched path, the problem, the enclosing root when there
is one and the command to rerun. The reader never searches another checkout. A
path or symbol the bound checkout cannot answer returns `unavailable` with the
checkout path, the request and a recovery step.

Each command accepts one JSON request of up to 65,536 bytes and prints one JSON
line. Use a checkout-relative path in a code query. In a map request, set
`directory` to `""` for the root. With `filesOnly: true`, a directory page includes
files in nested directories. Survey entries count changed files. The `changes`
list tracks recent renames and deletions.

Start a survey at offset 0. When the response includes a `next` object, copy both
`next.offset` and `next.continuation` into the top level of the same request as
`offset` and `continuation`. Omit `locate` on subsequent pages. Stop when `next`
is null. If the reader returns `stale`, discard the earlier pages and restart at
offset 0 without a continuation.

A page holds up to 12 entries. To get more files and folders at once, add `limit`,
up to 200. A page with long paths can hold fewer, so follow `next` in any case.
The MCP tool asks for 200 unless the request names a `limit`. A page of branches
always holds up to 12.

Each request lists the checkout again. Adding, deleting or renaming files can
shift pages at the same HEAD. For surveys that page by offset alone, compare
`directoryRevision` across ordinary directory pages and restart if it changes.
File-only, search and branch pages omit that field.

- `--project-code` operation `impact` walks incoming dependencies of one symbol,
  including imports, to `depth` 1–4 (default 3). Operation `tests` lists tests
  that reach the symbol through static call chains, with three hops by default.
  Operation `affected` groups callers and reaching tests for declarations
  overlapping the supplied line ranges. An import alone or an edge marked
  `heuristic-candidate` cannot establish test reachability.
- `--project-code` operation `dead-code` returns review hints for one file.
  Check the coverage and source digests before acting. See
  [Review unused functions](CODEGRAPH.md#review-unused-functions).
- Before a project-code answer is printed, every cited file is hashed again. A
  file saved or deleted after indexing withholds the answer as
  `{"state":"stale","changed":[...],"unverified":[...]}`.
- `--source` resolves one declaration by name, optionally narrowed by `filePath`
  and a `line` inside its span, and returns its text up to `maxBytes`
  (default 16,384). A name declared in several places returns `ambiguous` with the
  candidates. Text is returned only while the whole file still matches the
  digest the index verified. A mismatch returns `stale`.
- `--source-range` reads an inclusive line window of a tracked or untracked file
  within `maxBytes` (default 32,768) and gives `nextLine` for the next page. It
  refuses ignored files, Git internals, nested repositories and paths that
  escape the checkout, naming the `policy` that applied, and refuses binary or
  non-UTF-8 files.
- `--deadline-ms <n>` (1–600,000, default 120,000) bounds opening, indexing and
  answering together. On expiry the reader is cancelled and closed, and the
  result is `{"state":"deadline-exceeded","stage":...,"budgetMs":...,"elapsedMs":...}`.

`--list-operations` prints every operation with its input JSON Schema, and
`--help` prints usage. See [Errors](#errors) for exit codes.

Each single-command invocation opens a fresh reader. A one-shot `freshness`
request reports `index.state: "unindexed"`. To inspect changes against a prior
graph query, reuse a reader in an [Effect scope](#read-within-an-effect-scope)
or use one MCP session. The hosted project worker also retains its reader
across requests. See
[Comparing results after a save](CODEGRAPH.md#comparing-results-after-a-save).

On a large checkout an initial `status` answers `unindexed`. Ask your question
directly. Keep one MCP session open to reuse what it read. After a focused
query, `status` reports the selected graph and identifies
cached discovery hints separately. See [what the counts cover](CODEGRAPH.md#what-the-counts-cover).

Graph coverage describes a bounded sample in both environments. Survey checkout
IDs are scoped to the environment. Native generation and graph symbol IDs are
scoped to the physical checkout. Compare graph evidence across environments by
source path and span.

### Retired Rust routes

| Retired route | Use instead |
| --- | --- |
| `tracedecay_find_exact_symbol` and `tracedecay_source_body` | `--source`, or the MCP tool `tracedecay_code_source` |
| `tracedecay_impact` | `--project-code` operation `impact`, or `tracedecay_project_code` |
| `tracedecay_test_map` | `--project-code` operation `tests`, or `tracedecay_project_code` |
| `tracedecay_dead_code` | `--project-code` operation `dead-code` with `filePath`, or the same request to `tracedecay_project_code` |
| `tracedecay_pr_context` | None. Standalone pull request context was removed. Compare the branches with Git, then use `--project-code` operations `impact` and `tests` for each changed symbol. In T3, pass `linkedPullRequest` to the [impact tool](README.md) |

The old names have no aliases.

## MCP over standard input and output

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --mcp [--history file] [--deadline-ms 120000]
```

The server binds one checkout and offers four read-only tools by default,
`tracedecay_code_source`, `tracedecay_project_code`, `tracedecay_file_impact` and
`tracedecay_survey`. With `--history`, file impact includes saved decisions,
`tracedecay_decisions` offers `recall` and `context`, and
`tracedecay_history` offers `recall`, `expand` and `handoff` for a provider and
session in that checkout. The operator selects the private file at startup.
Clients cannot switch files or write history. Expansion requires a current
revision. `tools/list` returns the full input schemas for the tools configured
at server startup. Calls validate their arguments against those schemas
before running a query. Re-listing in the same session returns the same
catalog. To check for saved edits since a graph query, call
`tracedecay_project_code` with `{"operation":"freshness"}` in the same session.

`tracedecay_project_code` answers with its full result as JSON, in `structuredContent`
and as text. A model pays for every ID and digest in it. To get short text
for questions about symbols and relations, set `TRACEDECAY_MCP_ANSWERS=text` in the
server's environment. The registrations in this repository do. A request can choose
for itself with `"format":"text"` or `"format":"json"`. Any other value of the variable
means JSON.

The text has each declaration with its path, lines and kind, each relation with its
line and whether it is only a name match, the unresolved references that can matter,
the coverage and every limitation. The last line says what is not shown and how much,
and how to ask for the JSON. A text answer has no `structuredContent`. `status`,
`freshness`, `dead-code` and errors are always JSON. The CLI option `--project-code`
and the API always return JSON and have no `format`.

The server never replies to a JSON-RPC notification, including
`notifications/roots/list_changed`, unknown notifications and notifications sent
while the bound path is not a checkout. Each request gets exactly one reply. A
tool error is a result with `isError: true` whose content names the checkout,
the failed input, the reason and a recovery step. For an invalid checkout,
restart the server in the intended checkout. The server exits when standard
input closes.

## Language Server Protocol over standard input and output

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --lsp [--deadline-ms 120000]
```

Configure the editor to launch one server per Git checkout. Use UTF-8 JSON
with LSP `Content-Length` framing and zero-based UTF-16 positions. The server
offers full document synchronization, definition, references with optional
declaration, hover, document symbols and workspace symbol search. Supply a
nonempty workspace query. Definition and reference results use static
relationships in the sampled graph. A name in a comment is insufficient.

Send a full document on open and a full replacement for each change. The server
uses in-memory text for open documents, including new files. It checks path
policy before reading an editor buffer. Closing the document returns future
queries to the saved file. A changed revision or lost update can yield
`ContentModified` (−32801). After a ranged change, send the full text again.
The server retains up to 128 open documents per connection. Queries return
`ContentModified` while any documents opened beyond that limit are still open.
Restart the session after an oversized notification or one that is not valid
JSON-RPC. File reads can return `RequestFailed` (−32803) with `policy` set to
`ignored`, `outside` or `missing`.
Use `$/cancelRequest` to interrupt a query. Send `shutdown` followed by
`exit` for a successful exit. An early `exit` returns status 1.

### Server lifetime

MCP and LSP each retain a reader for one physical checkout. Each query gets
its own deadline, including time waiting to use the reader. The text of open
documents goes along with each LSP query, so the reader never keeps it for the next. Interrupting an
active read releases the reader. The next query can open another one for the
same checkout. Restart the server if the repository at that path is replaced.
The server closes the reader on exit.

After 15 minutes without a query the server closes the reader and frees its
index. The next query opens another one and indexes again, so it takes as long
as the first. Until a graph query runs, `freshness` reports `index.state:
"unindexed"` again.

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

Automation takes a separate private SQLite file. A status check needs no checkout. The
parent directory must already exist. To inspect a configuration, run

```sh
tracedecay --automation '{"operation":"status"}' \
  --automation-store "$HOME/automation.sqlite" \
  --automation-config "$HOME/automation.json" \
  --automation-output "$HOME/automation-output"
```

A status read never creates a store. A missing config file disables automation. Its JSON schema has version 1,
`settings`, `jobs`, `summaryConsent` and optional `summaryTargets`. Use
`--list-operations` for request schemas. Change `status` to `tick` for one
scheduling pass. Commands take a lease and report `busy` if another process
owns it. Add `--automation-every-ms` to repeat ticks while the process runs.
See [local generation and recovery](AUTOMATION.md) for the explicit
`--automation-provider` binding, retry policy and retired jobs.

To resume publication after a history lock or interruption, supply both the
checkout and the same private conversation history used at capture.

```sh
tracedecay "$CHECKOUT" --history "$HISTORY" --automation '{"operation":"tick"}' \
  --automation-store "$HOME/automation.sqlite" \
  --automation-config "$HOME/automation.json" \
  --automation-output "$HOME/automation-output"
```

The first bound command ties the automation store to the physical history file
and checkout. A different binding is refused before recovery. Every bound
command or recurring tick drains erasure, redaction and withdrawal signals
before processing work. Run a bound tick after erasure if the scheduler has
stopped. An unscoped operator command can inspect receipts and manage jobs
without history access. It cannot publish a checkpointed summary.

The CLI can publish a previously saved answer after checking consent, checkout
and source revision again. A backend name alone cannot start a provider.
A new attempt without a bound adapter reports `generation-unavailable` with
no charge. Read `summary-receipts` with the provider and session ID for
attempts, billing and reported usage. Pass the last sequence as `after` to
continue. Receipts omit answer text. An uncertain dispatch requires explicit
acknowledgment of the current generation before retry.

Embedders can import `standaloneAutomation` from `standalone.mjs` and pass
`{root, history, store, config, output, request, generators, signal}`.
Use a separate automation store per trust boundary. Bind the selected backend
explicitly at `generators[backend].summary`. The adapter must await
`beforeDispatch()` immediately before sending, honor the abort signal, report
cumulative usage through `reportUsage()` and return `{text, billing, sourceIds}`
with every supplied source ID.

To opt in one exchange, list its provider and session ID in `summaryConsent`.
Set a matching `summaryTargets` entry with those fields, the physical
`checkoutId` from `openStandaloneQueries`, `runId`, the saved `revision`, the
record cursor as `sourceId`, the capture grant as `captureRevision` and a
distinct 64-character lowercase hexadecimal `consentRevision` for each
summary grant. Submit `observe-source` with that cursor as `newestSourceId`.
Generation also requires enabled settings, a selected backend and explicit
`paidGeneration: "allowed"` in the configuration.

## Errors

Single-command invocations return 0 on success, 1 for a reported failure,
2 for usage errors and 70 for an internal defect. Usage errors go to stderr.
On cancellation the CLI prints `{"state":"cancelled"}` after cleanup and
reports 130 for SIGINT or 143 for SIGTERM. A second signal stops waiting
for cleanup. Once the CLI starts writing its response, a signal can end
the process even if the output reader has stopped. On Windows, Ctrl+C is
SIGINT. Ending the process from another program, including Node's
`child.kill()`, skips cleanup and prints nothing.
For Git for Windows, the CLI starts Git itself, not the launcher in `cmd` or
`bin`, so a cancelled command does not leave Git running.
MCP and LSP keep protocol frames on stdout during shutdown.

For storage and code query errors, match `_tag: 'FeatureProjectStorageError'`
and `reason` across both compositions. Standalone defines its own error class.

| Reason | Cause |
| --- | --- |
| `invalid-input` | A malformed request or path, or a checkout missing from its repository's worktree list |
| `unavailable` | A missing checkout, a closed reader, or evidence the reader cannot supply |
| `stale` | A cited or selected file changed after indexing |
| `out-of-range` | A source range starts past the end of the file |
| `binary` | A source range file is binary or not UTF-8 |
| `invalid-record` | A stored decision that fails validation or belongs to another path or revision |
| `incompatible` | Checkout-local history that has not been adopted |
| `conflict` | Another writer holds the history lock, a save or feedback used an old revision, or no such decision exists |

The CLI rejects `--remember` or `--decisions` without `--history` as a usage error. A malformed
impact path returns `invalid-input`.
