# Inspect a checkout with TraceDecay

Use Node.js 26 or later. Install the SDK and the standalone application in the same project.

```sh
npm install @tracedecay/standalone@beta @tracedecay/sdk
```

For release archives, use artifacts from the same release.

```sh
npm install ./tracedecay-standalone.tgz ./tracedecay-sdk.tgz
```

Pass the Git checkout root and a private history file outside the checkout.
Omit `history` for read-only code queries. The client runs the installed Effect
application in your process. It needs no daemon, HTTP endpoint, T3 host, or profile.

```ts
import { createClient } from "@tracedecay/sdk";

const client = await createClient({ root: "/work/repo", history: "/work/decisions.sqlite" });
const symbol = { filePath: "src/parser.ts", name: "parse" };
const source = await client.source({ symbol });
if (source.state !== "source") throw new Error(source.state);
console.log(source.path, source.startLine, source.text);

const graph = await client.projectCode({ operation: "impact", symbol, depth: 2 });
console.log(graph.coverage, graph.nodes);

const result = await client.fileImpact({ path: source.path, symbol: symbol.name });
const { analysis } = result;
if (analysis.state !== "ready") throw new Error(analysis.state);
if (analysis.digest !== source.digest) throw new Error("Read the file again");
console.log(analysis.callers, analysis.tests, result.decisions);

const saved = await client.remember({
  path: analysis.path,
  digest: analysis.digest,
  worktree: analysis.worktree,
  projectRevision: result.projectRevision,
  note: "Keep errors local to the parser.",
});
console.log(saved.decisions[0]);
```

Graph edges are static candidates. Inspect coverage before drawing conclusions.
Use `fileImpact` to read direct callers, reaching tests, and recent decisions for a path.
Use `projectCode` for deeper walks. Source lookup reports ambiguous, missing, stale,
and unavailable selections without returning source text.

Each method accepts an optional `AbortSignal` as its second argument. Set
`deadlineMs` on the client to bound each request. A stale citation or a concurrent
write rejects the save with `reason` set to `stale` or `conflict`. Read the file
and decisions again before retrying. After interruption, check the latest revision
before repeating a write.

The former daemon SDK, `@tracedecay/sdk/client`, HTTP and event streams, and
occurrence-ID methods are retired. The package exports only `createClient` and
the generated standalone types.

## Reading after a save

After you save a file, rerun the query on the same client.

```ts
const updated = await client.projectCode({ operation: "impact", symbol, depth: 2 });
console.log(updated.coverage, updated.sourceDigests, updated.nodes);
```

Each call queries the saved checkout with a fresh reader. Inspect
`sourceDigests` for the files the result cites. If a cited file changes during
the read, the call can reject with `reason: "stale"`. Run the query again once
the file is stable.

A separate `projectCode({ operation: "freshness" })` call reports
`index.state: "unindexed"`. To compare saved edits with a retained generation,
use [the same MCP session or T3 reader](../../plugin/t3/CODEGRAPH.md#comparing-results-after-a-save).

## Open the local dashboard

Install the matching optional `@tracedecay/dashboard` archive beside the
application. Start the dashboard in the foreground.

```sh
npm install ./tracedecay-dashboard.tgz
./node_modules/.bin/tracedecay /work/repo --dashboard --history /work/decisions.sqlite
```

Open the private URL printed by the command. Keep the entire URL private.
Enter a checkout-relative file and a symbol, then choose **Inspect**.
Use **Save decision** to cite the displayed file. Omit `--history` to disable
decision access. Press Ctrl+C in the terminal to stop the loopback server.
The standalone dashboard exposes source, impact, and decisions. It does
not serve daemon administration or other daemon routes.
