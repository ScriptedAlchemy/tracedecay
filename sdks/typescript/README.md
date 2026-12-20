# TraceDecay TypeScript SDK

`@tracedecay/sdk` provides generated TypeScript contracts and a strict client
for TraceDecay's public application API.

Only the canonical executable binding registry determines which operations the
SDK offers. The client also supports cancellation and resuming streams.

## Requirements

- Node.js 22 or newer
- A reachable TraceDecay daemon application endpoint
- An application token issued for that daemon

## Try a pull request

Open the **SDK conformance** run for the PR and copy the `npm install` command
from its summary. The URL pins the SDK to a commit.

Maintainers can enable previews by installing the
[pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) for this repository
and setting the Actions variable `TD_PKG_PR_NEW` to `true`. Set it to `false`
to stop uploads. Only non-draft PRs from this repository that trigger SDK
conformance can publish previews. The job waits for every platform installation
check and the publication policy checks. It leaves npm versions and tags alone.

## Architecture

The SDK uses Effect v4 HTTP transport and the generated TraceDecay contracts.
Standalone callers connect to a running TraceDecay daemon, which owns storage,
scheduling, and admission. Operations declared as MCP tools use the supplied
MCP adapter.

HTTP redirects are refused as `TraceDecayMalformedResponseError` with the
original status, before reading the response body. Configure the daemon's
mounted endpoint directly in `baseUrl`; operation requests, cancellation, and
event streams never follow a redirect to another route or origin. A redirect
is a protocol refusal and does not spend a stream reconnect attempt.

The SDK limits each HTTP JSON response to 64 MiB after decompression, including
responses sent without `Content-Length`. Set `maxResponseBytes` in
`createClient` to a positive safe integer to change that limit. If a response
exceeds it, the SDK cancels the body and raises `TraceDecayMalformedResponseError`.
Event streams have a separate 64 KiB frame limit. The SDK disables outgoing
trace headers on daemon requests.

## Migrating from 0.15 to 0.16

- `ClientOptions.fetch` is removed. Requests no longer pass through a
  replaceable `fetch`; test against a real loopback server instead of a fetch
  stub, and route traffic through `baseUrl`. Ambient proxy variables are not
  used, as before.
- Error classes and their `instanceof` relationships are unchanged. Messages
  are now the Rust client's messages; branch on the error class, `status`, or
  `problem`, not on message text.
- Event streams ignore the SSE `retry:` field (the daemon never sends it) and
  reconnect immediately within `maxReconnects`. Lines end with LF or CRLF;
  a lone CR, a leading byte-order mark, and malformed UTF-8 are protocol
  failures rather than decoded leniently. A body that ends inside a frame is
  a protocol failure, not a retried disconnect.
- Responses are admitted only in their canonical shape: event names outside
  the canonical set, and problem records with unknown fields or identities
  inconsistent with their kind, are `TraceDecayMalformedResponseError`.
  Unknown fields inside success payloads and canonical events still pass
  through.
- Integer values from daemon responses must fit JavaScript's safe integer
  range, including receipts, events, problems, and unknown integer fields.
  Otherwise the binding raises `TraceDecayMalformedResponseError` before
  JavaScript can round them. Unsafe values in integer request fields and
  non-finite request numbers raise `TraceDecayProtocolError` before network
  I/O. Fields declared as `f64` retain floating-point semantics and may exceed
  2^53.
- `resume.nextSequence` accepts a safe integer `number`, an unsigned decimal
  string, or a `bigint` within the `u64` range. Decimal strings and bigints
  preserve the exact resume query value. Sequence and other integer fields
  received in stream frames still have to fit JavaScript's safe integer range.

## Usage

```ts
import { createClient } from "@tracedecay/sdk";

const client = createClient({
  baseUrl: "http://127.0.0.1:4317",
  projectId: "project.example",
  token: process.env.TRACEDECAY_APPLICATION_TOKEN!,
});

const history = await client.operations.application_workflows(
  { session_id: "session.example", limit: 25 },
  {
    deadlineMicros: 1_800_000_000_000_000,
  },
);
```

Workflow history requires one selector. Choose a session ID, a run ID or a Git
filter using `branch`, `worktree` or `commit`. Pass the successful response’s
`request_id` to `streamOperation` to retrieve the completed read’s receipt.

The Rust contracts define the wire format. The generator uses them to produce
request and result types, decoders, and operation methods. Each operation
descriptor retains its deadline metadata. The client forwards invocation
deadlines to the daemon for admission. `UNAVAILABLE_OPERATIONS` lists cataloged
operations that lack a canonical schema or SDK transport. The generator does not
create callable methods for them. Malformed or unavailable contracts fail closed.

## Reading after a save

An ordinary code query can return the last verified index before the daemon
has observed a save. If the next query must include an external edit, use
the same project's MCP adapter to request a fresh index first. The adapter's
`callTool` returns the decoded tool payload (`structuredContent` for the
CLI JSON response). The status operation requires this adapter even when
code queries use HTTP.

```ts
import { createClient, type ClientOptions, type McpToolAdapter } from "@tracedecay/sdk";

export async function findAfterSave(options: ClientOptions, mcp: McpToolAdapter, name: string) {
  const client = createClient({ ...options, mcp });
  const status = await client.operations.status({
    wait_for: { state: "fresh", timeout_ms: 10_000 },
  });
  if (!("wait" in status) || status.wait?.outcome !== "reached") {
    throw new Error("The saved source could not be verified");
  }
  return client.operations.search({ query: name, limit: 10 });
}
```

Search returns ranked candidates. Check each candidate's `display.name` and
`display.path` before using its node ID. Use `ready` when the next operation
also needs a warmed graph. A plain
status request or `graph_ready` alone can describe an older generation.
A wait verifies the source as of that request. Check the returned source
or generation again if another writer can edit the checkout concurrently.

## HTTP cancellation and failures

Pass an `AbortSignal` in the operation options or in
`cancelOperation(operationId, { signal })`. Caller cancellation raises
`TraceDecayAbortError` with the original signal reason as its `cause`, including
when headers have arrived and the SDK is still reading the body. Aborting closes the in-flight request or response body.

Body I/O failures raise `TraceDecayDisconnectedError`. Completely received but
invalid JSON or application envelopes raise `TraceDecayMalformedResponseError`.
Authentication and origin refusals retain their distinct 401/403 statuses on
`TraceDecayAuthenticationError`; they are refused from the response head
without reading the body.

Unary HTTP operations are not automatically retried. A disconnected or aborted
response does not prove that an effect was rolled back or never committed.
Use `cancelOperation` to explicitly request cancellation of a running operation.

## Resuming an operation stream

An `open` event's `frontier.next_sequence` is the next sequence the server will
publish. It does not mean that the subscriber has consumed the earlier events.
The client keeps its delivered cursor unchanged on `open` and uses the
frontier's `resume_token` for reconnection. A delivered event advances the
cursor to its sequence plus one;
a `resume_gap` advances it to `gap.last_missing_sequence + 1` and explicitly
reports the lost range.

For manual resume, supply the next sequence after the last event or gap your
application consumed. Use zero if you consumed only `open`. Resuming exactly one
past a completed operation delivers its retained terminal receipt once and ends.
Automatic reconnect remains opt-in through `maxReconnects`.

## Publishing

Run `pnpm test` for the loopback suite and `pnpm run build` followed by
`npm run test:package` to exercise the packed SDK from a clean offline install.
Set `TRACEDECAY_TEST_BIN` to the absolute path of a prebuilt production
`tracedecay` executable and run `pnpm run test:installed` to exercise the
packed SDK against a daemon in an isolated profile. `TRACEDECAY_SDK_TARBALL`
selects an existing tarball for that check.

The release build verifies generated contracts, runs the unit suite, and tests
the exact tarball against the production daemon. The protected publish job
verifies the artifact digest before publishing through npm trusted publishing.
Prereleases use the `beta` dist-tag and stable releases use `latest`.

## Event-stream framing limits

The SDK enforces a 64 KiB allowance for
each raw SSE line, including its line ending, and for the UTF-8 event, ID and
data bytes retained for a frame. Data-line separators count toward the frame
allowance. A frame ID carried across an empty frame stays charged to the next
frame. Canonical accepted-operation metadata, test-result names (at most
1 KiB), progress, frontiers, gaps and terminal receipts fit within this policy.

The client reads the next body chunk only when the iterator asks for the next
event, so a slow consumer applies TCP backpressure to the daemon instead of
growing a buffer. Overflow throws `TraceDecayMalformedResponseError`, closes
the connection, and never reconnects or delivers the oversized frame. Leaving
a `for await` loop early, calling `return()` or `throw()`, or aborting its
signal releases the connection without cancelling the operation. Explicit
iterator disposal closes the transport even while `next()` is pending: that
pending read rejects with `TraceDecayAbortError`, while `return()` resolves
normally. Parsing a terminal event also closes the response immediately,
before the consumer requests another event.
