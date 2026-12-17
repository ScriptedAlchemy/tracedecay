# TraceDecay Rust SDK

Local and remote clients for typed TraceDecay application operations,
cancellation, paging, and resumable SSE streams.

## Prerequisites

The client connects to a running daemon and addresses a project that daemon
already serves. Set both up before the first call, in this order:

```bash
tracedecay daemon install-service   # or: tracedecay daemon start
tracedecay init /path/to/project
```

The daemon comes first. `tracedecay init` is brokered through the
daemon-owned code-index scheduler, so with no daemon reachable it refuses
before writing anything:

```
Error: project route error (code_index_scheduler_unavailable): project initialization requires the daemon-owned code-index scheduler; start the daemon and retry
```

```rust
use serde_json::json;
use tracedecay_sdk::client::{Client, ConnectionMode, OperationRequestOptions};
use tracedecay_sdk::operations::{ApplicationWorkflows, TypedOperation};

let client = Client::builder(ConnectionMode::local(
    "http://127.0.0.1:4317",
    "project.example",
    "daemon-token",
))
.build()?;
let request: <ApplicationWorkflows as TypedOperation>::Request =
    serde_json::from_value(json!({"limit": 25}))?;
let history = client.execute_with_options::<ApplicationWorkflows>(
    &request,
    OperationRequestOptions {
        deadline_micros: Some(1_800_000_000_000_000),
        ..OperationRequestOptions::default()
    },
)?;
# Ok::<(), tracedecay_sdk::client::ClientError>(())
```

The local lifecycle client is the default build. The mounted Remote Brain authority client is opt-in with `features = ["remote-brain"]`, which keeps hosts such as the Node binding from carrying authority-only protocol code.

Every generated callable comes from a canonical executable binding, including
its request/result schemas, route, effect, idempotency, cancellation, and
deadline contract. `operations::UNAVAILABLE_OPERATIONS` is generated from the
same registry for cataloged operations that still lack a canonical schema or
SDK transport; those entries do not acquire callable methods.

`TypedResponse<T>::result` is `Option<T>`. A legal timeout, cancellation, or
effect receipt can carry no payload; inspect `envelope.outcome.value.execution`
before treating a response as completed. Callers migrating from the required
`result: T` field must handle `None` as a receipt-only outcome, rather than
substituting an empty result or reporting malformed data.

## Resuming an operation stream

An `open` event's `frontier.next_sequence` reports how far the server has
published. It is not the subscriber's delivered position. The client refreshes
the frontier's resume token while holding its delivered cursor until an event
or explicit gap is consumed. A gap advances to `last_missing_sequence + 1` and
reports the missing range instead of silently skipping it.

For manual resume, set `StreamResume.next_sequence` to one past the last event
or gap your application consumed, or zero if it consumed only `open`. Resuming
exactly one past completion delivers the retained terminal receipt once and
ends. Automatic reconnect remains opt-in through `StreamOptions.max_reconnects`.
