# Standalone automation

A tick checks due jobs and then processes queued summaries. The CLI runs one tick by default. Add `--automation-every-ms` to keep the scheduler in the foreground. Only one process holds the store lease. Other commands return `busy` while reads remain available.

## Local generation

The CLI accepts a running llama.cpp server on `127.0.0.1`. Use a server you trust to keep prompts local. Set its model alias explicitly. The CLI never starts a program, loads credentials, follows redirects, or selects a model from your environment.

The example uses a server on port 8080 with the alias `writer`. The value of `--automation-provider` must match `settings.backend` exactly. Keep the operator configuration and private databases outside the checkout and output directory.

```json
{
  "version": 1,
  "settings": {
    "enabled": true,
    "backend": "llama.cpp:8080:writer",
    "paidGeneration": "allowed"
  },
  "jobs": [{
    "id": "daily",
    "enabled": true,
    "paid": true,
    "schedule": { "kind": "interval", "everyMs": 86400000 },
    "output": "daily.md",
    "prompt": "Write a short checklist for reviewing a code change."
  }],
  "summaryConsent": []
}
```

```sh
tracedecay --automation '{"operation":"tick"}' \
  --automation-store "$STATE/jobs.sqlite" \
  --automation-config "$STATE/jobs.json" \
  --automation-output "$STATE/reports" \
  --automation-provider llama.cpp:8080:writer \
  --automation-every-ms 30000
```

The provider requires the paid-generation grant even for local inference. A file job must also set `paid` to true. Only the inline prompt goes to the model. The limit is 32,000 UTF-8 bytes. A completed local generation reports `billing: "none"`. The ledger records token counts only when the server supplies them.

For summaries, supply the checkout and `--history` on the same command. Follow the [capture and summary consent instructions](STANDALONE.md#automation) for each exchange. Capture alone does not authorize generation. Before dispatch, the worker checks the checkout, consent, and exact source revision. The answer must cite every supplied source ID exactly once. Publication checks the binding again. A saved answer can resume publication without another generation.

## How both apps write summaries

Standalone keeps local generation so a checkout with private history can use
llama.cpp without a T3 installation or provider account. Both apps start with
summaries off. Enabling one has no effect on the other. Recording a session
does not authorize a model call.

Both use the [summary policy](src/automation/summaryPolicy.ts) after the host
has checked consent and read the current evidence.

| Step | Shared rule | T3 project | Standalone history |
| --- | --- | --- | --- |
| Choose evidence | Keep messages in order within a byte budget. | Keep the start and final answer of a completed turn, then the newest intervening messages that fit in 8,000 bytes. Record omitted ranges. | Keep the entire authorized exchange. Skip it if the prompt exceeds 32,000 bytes because history cannot represent partial coverage. |
| Build the prompt | Encode the messages as JSON and treat their content as data. | Number the messages and describe omissions. | Include the stored source IDs. |
| Check the answer | Require nonblank, well-formed text and citations to the supplied evidence. | Each statement cites one or more message numbers. An out-of-range number invalidates the answer. | The answer must cite every ID exactly once. |
| Decide on retry | Never automatically resend an unresolved dispatch. Retry known transient failures within the scheduler's allowance. | A startup timeout can retry with the same text. A provider deadline can retry once with fewer bytes. | Retry a known retryable failure with backoff. A saved answer awaiting publication needs no new generation. |

T3 owns project tasks, provider admission, usage limits and project records.
The CLI owns the foreground scheduler, SQLite leases, usage receipts and
local model connection. Both recheck authority at dispatch. See the
[T3 settings and recovery guide](README.md#conversation-summaries).

## How a tick shares the summary queue

Each tick applies the history invalidations present when the pass starts. Later writes remain queued for the next pass. Only the current lease holder can apply invalidations and advance the history cursor. A new revocation or edit still blocks dispatch and publication through the live consent and revision checks.

The CLI claims up to eight due summaries per tick. Each source provider gets one turn per round. The queue records the last session each provider claimed in the same transaction as the claims. Short ticks and restarts resume the rotation. A retry joins the rotation when its deadline passes.

Two source providers can prepare evidence at once. Each provider processes its claims in order. The configured generation backend handles one request at a time, and the history store has one publisher. Capture continues through the individual host hooks.

## Timing and recovery

The first pass runs immediately. The scheduler waits for the requested interval after each pass. Job intervals must be at least one minute. Missed intervals coalesce into one run. An edit before dispatch cancels the old definition. An edit during generation prevents delivery. The next pass reads the new configuration. A terminal failure requires explicit recovery. A successful recovery restarts the interval. The report is replaced atomically under the store lease, so a superseded process cannot overwrite the retry's report.

Set `settings.enabled` to false to stop new dispatches. SIGINT or SIGTERM cancels the active request and releases the lease after settlement. The deadline applies to the entire one-shot command or to each provider request in the foreground scheduler.

Read `job` or `summary` and `summary-receipts` to inspect outcomes. A missing binding or refused connection reports `generation-unavailable` without a charge. If the server may have accepted a request, the attempt remains `indeterminate` or `uncertain` across restarts and edits. Stop the scheduler before issuing a command. Use `run-job` with the latest `expectedRunId` or `retry-summary` with `expectedGeneration`. Only set `acknowledgeUncertainBilling` if you accept a possible second charge. A failed paid delivery also requires an explicit retry.

The [summary dispatch model](test/model/README.md) covers competing leases, withdrawal and interrupted publication.

## Retired background jobs

| Job | Behavior |
| --- | --- |
| Fact extraction and reflection | Retired as automatic jobs. A capture grant does not authorize model-written facts or changes to memory. |
| Decision curation | Automatic model edits are retired. T3 ranks candidates without a model and offers explicit, cited review through its own generation service. |
| Cross-exchange rollups | Standalone grants cover one exchange. T3 project summaries cover one completed turn at a time. |
| Managed skill proposals | Retired as a scheduled write. File delivery does not authorize edits to agent profiles. |

Scout remains model-free. Hosted generation uses the T3 task service and never reads the standalone provider flag.
