# Project code queries and CodeGraph

The [TraceDecay reader](engine.mjs) supports the comparison queries from the
T3 fork's CodeGraph worker. A resolved import establishes a dependency. Only a call
establishes a caller or a step on a route to a test.

## What the counts cover

On a fresh reader, `status` builds the graph when the sources fit the context
sample. For a larger checkout it indexes declaration names in batches instead.
In that case `coverage.filesIndexed` counts files parsed for names, `stats.nodes`
counts distinct names per file and `stats.edges` is zero. The coverage note
identifies that scope. A file over 1 MiB is reported as a failed input. The name
index admits up to 32,768 files and 128 MiB of source per checkout. Coverage
reports when either bound cuts the scan short.

A focused query can run first. When matching files would exceed the graph
budget, the reader checks their declarations before ranking them. A comment
that looks like a definition can no longer displace a parsed exact match.
The reader reuses unchanged name lists across queries, then verifies the
selected graph against the checkout before serving any symbol or relation.
After a focused query, `status` describes that graph and reports the number of
files with cached name hints separately. The two counts overlap.

## Comparing results after a save

Record the checkout, HEAD, and edited bytes independently. Time the first
query after the save separately from any explicit freshness check.

- **T3 and MCP.** After a graph query and a save, send `{"operation":"freshness"}`
  to T3's `code-query` for the same repository or to `tracedecay_project_code`
  in the same MCP session. Freshness compares HEAD and the sampled files with
  the retained generation. When the last query used Git to find matches,
  freshness repeats that search so a new caller can enter the sample.
  `index.changedPaths` includes files that enter or leave the sample, even
  when their bytes did not change. Record the paths and rerun the graph query
  to read the saved code. If the reader has lost its generation, freshness
  reports `index.state: "unindexed"`.
- **Standalone CLI and TypeScript SDK.** Rerun the graph query after saving.
  Each CLI invocation or SDK method call opens its own reader. A separate
  `freshness` call reports `index.state: "unindexed"`. See the
  [standalone commands](STANDALONE.md#code-queries-and-repository-maps) and
  [TypeScript SDK example](../../sdks/typescript/README.md#reading-after-a-save).

Record the new answer's generation and compare its verified source digests
with the saved bytes. A timeout or unavailable result leaves the edit
unverified. When comparing readers, match paths and source spans and record
each reader's coverage.

### Measure the readers side by side

[surfaceOverhead.test.mjs](test/surfaceOverhead.test.mjs) compares the
installed T3 reader, one standalone MCP session, and a fresh standalone CLI
process per request. Each CLI process rebuilds its generation. The test uses
a disposable clone and two linked worktrees. A second host process reads an
offline edit after restart.

Set `T3_ROOT`, `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE`, and
`TD_QUALIFY_SHA256` for the installed host. Set `TD_STANDALONE_TARBALL` to
the packed npm archive. The test checks both native binaries against their
pins and each other. After preparing the host imports, run this command
from the repository root in the same guest.

```sh
TD_SURFACE_REPORT="$PWD/readers.jsonl" node --test plugin/t3/test/surfaceOverhead.test.mjs
```

- `TD_SURFACE_REPOSITORY` selects a local Git repository. The default is the
  TypeScript extraction fixture. Set `TD_SURFACE_TARGET` to a JSON object with
  `path`, `symbol`, `testPath`, and `other`. Choose a function that the test
  file calls directly. Use another source file for `other`. Set
  `expectSampleChange` to true when switching files must change the generation.
- `TD_SURFACE_TRIALS` defaults to five saves, five checkout rotations, ten
  unchanged reads, and five repeats after the first restart read per reader.
- `TD_SURFACE_RECEIPTS` defaults to 1,000 unrelated messages. Set it to zero
  for the short history control. The journal records sends without a provider.

Each phase appends one JSON line. Readers take turns in rotating order after
each save at unchanged HEAD. Every reader runs the same freshness and symbols
queries. Their order alternates by trial. `sinceSave` includes the byte check
and earlier turns. `sinceTurn` starts after `queueMs`. Only a graph that cites
the verified bytes and contains the new declaration counts as correct.
Separate source reads follow all turns. Repeated reads check the retained
generation and answer. A missing stale observation is null. Summaries report
the median, range, and nearest-rank p95 of observed values.

Each answer also gets a verdict from the bytes on disk. `right` cites the saved
digest and contains the new declaration. `stale` names the edited file as
changed. `unknown` makes no claim. `wrong` presents old content as current, and
fails the run. `firstAnswers` counts the first verdict after each save.

Each timing carries the machine's one-minute `load`. Compare it with `cpus`
before quoting a latency. Only an idle machine gives a release measurement.

The delivery test holds a simulated provider for 0, 250 and 2,000 ms.
`beforeProviderMs` and `afterReplyMs` are the host's and plugin's share.
`providerMs` is the wait. No provider is contacted.

Use `boundaries` to separate checkout setup, host imports, activation,
npm installation, and cold queries. The driver hosts T3. Its live process
tree excludes MCP. On macOS the counters cover memory, CPU time, processes and
threads. File reads, writes and descriptors are null there. Linux adds reaped
children's I/O to their parent. Use the deltas around individual hosted calls. Totals across phases include
Git, npm, other readers, and the driver. A changed process tree can lose CPU
samples. The shared checkout, queue, and different process lifetimes prevent
a causal comparison of transport costs.

### Compare with T3's built-in reader

[surfaceOverheadBuiltin.mjs](test/surfaceOverheadBuiltin.mjs) runs the code
reader built into T3 main beside the installed TraceDecay reader. Both read one
disposable clone. T3's reader runs in its own process from a T3 main checkout,
because the pinned host has other module versions. Install that checkout and
build its server bundle first.

```sh
T3_MAIN_ROOT=/tmp/t3-main T3_MAIN_BIN=/tmp/t3-main/apps/server/dist/bin.mjs \
TD_SURFACE_REPOSITORY=/tmp/repo TD_SURFACE_TARGET='{"path":"src/file.ts","symbol":"name"}' \
TD_SURFACE_REPORT="$PWD/builtin.jsonl" node --test plugin/t3/test/surfaceOverheadBuiltin.mjs
```

Set the installed host variables as above. Set `TD_SURFACE_TRIALS` to 1 for a
short check. Each reader gets its own save. The test asks for the file's symbols
until an answer cites the saved bytes and names the new declaration. `first` is
the first answer and its verdict. `correctMs` is the time to the correct one. The
run fails if either reader never gets there, or if TraceDecay presents old
content as current.

T3 indexes the whole checkout in the background and answers at once from its
last generation. TraceDecay waits for the selected graph or declaration index.
Compare the coverage scope and `filesIndexed` before comparing times.
T3's service is called directly, without its RPC layer. TraceDecay's times
include T3's plugin runtime and authorization.

### Measure a reader under load

[readerLoad.mjs](test/readerLoad.mjs) runs the portable worker against a large
repository. It reports startup, unchanged reads, bursts of saves, and queries
queued behind indexing. A second worker reads a linked worktree during the
backlog. Point it at a clean, disposable clone, because it edits source files.
It restores them when it finishes.

```sh
TD_LOAD_REPOSITORY=/tmp/rust \
TD_LOAD_TARGET='{"path":"compiler/rustc_span/src/source_map.rs","symbol":"span_to_snippet"}' \
node plugin/t3/test/readerLoad.mjs
```

Set `TRACEDECAY_ENGINE_ADDON` to the built addon. `TD_LOAD_ROUNDS` defaults to
ten. `TD_LOAD_SAMPLE` names a directory that receives the files the reader
indexed. Pass that directory to the `partitioned_codec` benchmark as
`PARTITIONED_CODEC_BENCH_CORPUS` to time segment decoding on the same bytes.

The run fails if an unchanged read indexes, if one save starts more than one
indexing job, or if queued replies cite different generations. Timings are
reported without a limit. Queue latency includes the wait for earlier frames.

### Rotate three installed checkouts

[installedReaderRotation.test.mjs](test/installedReaderRotation.test.mjs) reads
three worktrees through T3 and the installed worker, which retains two. It runs
in the packaged macOS check. Each checkout has 60 TypeScript files. Saves keep
the file size and modification time, and HEAD does not move.

| Read | Files parsed | Source opens |
| --- | --- | --- |
| First read, or a return after eviction | 60 | 120 |
| Unchanged bytes, same or different query | 0 | 60 |
| One saved file in a retained checkout | 1 | 61 |

The test asserts these counts. It also requires a rebuild after eviction to
return the same nodes, edges and digests as the last incremental answer. The
job log has a `reader timings` line for each kind of read. Timings have no limit
and describe this small fixture on a shared runner, not a large repository.

## Review unused functions

Set `CHECKOUT` to the Git worktree root. Run `dead-code` for one
checkout-relative file.

```sh
tracedecay "$CHECKOUT" --project-code '{"operation":"dead-code","filePath":"src/check.ts"}'
```

Use the same request with T3's `code-query`, the standalone MCP tool
`tracedecay_project_code`, or the SDK's `client.projectCode`. In T3, use
`code-repositories` to get the optional `repository` ID for a registered
folder. The optional `limit` is 1–200 and defaults to 50. The response may
return fewer hints to fit its size limit. Read the hints in `nodes` and check
`coverage.resultLimitReached` for truncation.

The reader checks up to 200 ASCII identifier names in source order from
private functions and explicitly private Java methods. It excludes known
tests, entry points, and declarations with incoming uses or unresolved
matching names. It skips annotated Java methods, native methods, and
implicit serialization hooks. A recognized callback reference counts as a use.
Only invocations count as callers.

An explicit request runs one time-limited literal search over Git-visible
text, including untracked files outside the graph sample. Only names with a
single whole-word match survive. Comments and strings can suppress results.
Reflection, implicit framework entry points, and edits outside the sample
can still cause mistakes. If a scan fails, the query is unavailable. If the
requested file only parsed in part, coverage explains that all hints were
withheld. Other files remain queryable. When computing which tests can
reach each function exceeds the work budget, the reader still excludes
every possible test root identified by file path or annotation. The
separate test reachability query remains unavailable in that case. Inspect coverage and source digests before acting.

After an edit, rerun `dead-code` for the file. Before removing a candidate,
check the source for callbacks, overrides, macro dispatch, and top-level calls
that the graph may have missed.

## How to read the comparison

**Preservation** means all compared fields agree. An **intentional new contract**
adds evidence or changes its scope. A **legacy defect** means the user interface
would label a dependency as a caller or a reaching test. That classification
takes precedence when a pair also contains new evidence. The last column
explains each difference using the numbered rules below.

## Evidence rules

1. **Callers.** CodeGraph treats imports as usages. The fork's file view
   labels every static incoming edge in a caller answer as a caller. Its
   review panel uses the same label for the `affected` caller group. TraceDecay
   follows only `calls` edges for these answers. Imports remain visible in
   `references`, `impact`, and the edges of `affected`.
2. **Reaching tests.** The `tests` and `affected` groups require a chain of static
   call candidates within the requested depth, three hops by default. CodeGraph
   can reach a test file through imports alone. A static chain indicates a
   possible route and says nothing about runtime coverage.
3. **Affected declarations.** Each group lists the direct callers of the
   declaration and the tests that can reach it. TraceDecay includes every edge
   on the supporting test chain. CodeGraph includes only the direct caller edge
   in this example. Both answers retain the direct import edge.
4. **Unresolved calls.** For `callers`, `callees`, `references`, `impact`, and
   `tests`, TraceDecay reports unresolved calls in the declarations it returns.
   CodeGraph limits this evidence to the selected file. In this example,
   `unknown()` appears at line 2, column 56 whenever the answer includes
   `invoke`. Lines start at one and UTF-16 columns start at zero. The unresolved
   call adds no edge or candidate target.
5. **Missing routes.** When both endpoints match but the search finds no route
   within the depth limit (six hops by default), `pathSearch.found` is false.
   The route has no nodes or edges. TraceDecay still cites both selected files
   and their verified digests. CodeGraph omits those citations.

## Preserved evidence

- Resolved calls report the spelling of a single identifier at the verified
  call site. A span containing a larger expression
  supplies no inferred name. File imports report the module specifier, and
  binding imports report the imported name.

- `references` includes a `contains` edge from the file to the declaration.
  File membership has no token position. The import edge points to the binding.
- `impact` follows incoming dependencies, including named bindings and resolved
  file imports, to a default depth of three. Both survive call removal.
  Containment and annotations do not propagate impact.
- `dependencies` includes the related file node, its declarations, and one node
  per top-level import statement. The statement span covers all its bindings.
- Ambiguous selections cite the candidates and abstain from choosing one.
  File nodes cannot become symbol candidates.
- A freshness query identifies the edited path as stale before the next
  generation answers.

## TypeScript comparison

Both implementations index one synthetic Git checkout. It has `src/defs.ts`
(`greet` on lines 1 to 3, `separate` on line 4), `src/alt.ts` (a second
`greet`), `src/use.ts`, `src/reach.test.ts` and an unsupported `src/unsupported.clj`.
`src/use.ts` imports `greet`. On line 2 it declares `invoke`, which calls `greet()`
and the unresolved `unknown()` after a non-BMP character. That character checks
UTF-16 columns. `src/reach.test.ts` imports `invoke` and calls it from `reaches`.
Fourteen queries run on the committed checkout (`before`). Then `greet();` in
`src/use.ts` is replaced with the same number of bytes of non-call text, without
committing. A freshness check runs (`after:stale`), and the fourteen queries run
again on the next generation (`after`). That makes 29 compared pairs. The
`affected` query covers line 2 of `src/defs.ts`. The `path` query runs from
`reaches` to `greet`.

| Pair | Differing fields | Pair class | Field classes and rule |
| --- | --- | --- | --- |
| before:search | none | preservation | |
| before:symbols | none | preservation | |
| before:references | unresolved | intentional new contract | unresolved: new contract (4) |
| before:callers | declarations, edges, unresolved | legacy defect | declarations, edges: defect, file `use.ts` returned as a caller through its import (1). unresolved: new contract (4) |
| before:ambiguous | none | preservation | |
| before:callees | none | preservation | |
| before:imports | none | preservation | |
| before:imported-by | none | preservation | |
| before:impact | unresolved | intentional new contract | unresolved: new contract (4) |
| before:tests | unresolved | intentional new contract | unresolved: new contract (4) |
| before:affected | edges, groups | legacy defect | groups: defect, file `use.ts` grouped as a caller (1). edges: new contract, chain edge `reaches` to `invoke` supporting the reported test (3) |
| before:path | none | preservation | |
| before:status | none | preservation | |
| before:freshness | none | preservation | |
| after:stale | none | preservation | |
| after:search | none | preservation | |
| after:symbols | none | preservation | |
| after:references | none | preservation | |
| after:callers | declarations, files, edges, digests | legacy defect | all: defect, file `use.ts` still returned as a caller after the call is gone. Its file and digest follow from that claim (1) |
| after:ambiguous | none | preservation | |
| after:callees | none | preservation | |
| after:imports | none | preservation | |
| after:imported-by | none | preservation | |
| after:impact | none | preservation | |
| after:tests | declarations, files, edges, digests, groups | legacy defect | all: defect, `reach.test.ts` reported as a reaching test through the file import chain `reach.test.ts` to `use.ts` to `greet` (2) |
| after:affected | declarations, files, digests, groups | legacy defect | groups: defect, file `use.ts` as caller (1) and `reach.test.ts` as reaching test (2). declarations, files, digests: the `reach.test.ts` node and citation that support the defective test claim (2). Both sides return the import edge (3) |
| after:path | files, digests | intentional new contract | files, digests: both endpoint files cited on a failed path (5) |
| after:status | none | preservation | |
| after:freshness | none | preservation | |

The table contains 20 preservation pairs, 4 intentional-new-contract pairs and 5
legacy-defect pairs. Two of the latter also include new evidence.

## Scope and verification

The comparison checks the checkout, index state, HEAD, generation, changed paths,
coverage state, result limit, and file count. It also checks selections,
declaration spans, file paths, search matches, edges and their grades, positions
and candidate targets, unresolved call positions, verified digests, groups,
and `pathSearch.found`. Edges identify endpoints by path and name.

A match leaves other fields untested, including IDs, signatures, node kinds,
scores, unresolved candidates, timestamps, search counters, and limitation text.
The table covers the TypeScript fixture at default limits. It makes no
performance claim.

The [reader regression](test/codegraph.test.mjs) exercises both generations in
a disposable checkout with an unborn HEAD. It uses the native addon and runs
independently of the fork. The original comparison also ran the fork's
`apps/server/src/project/knowledge/codeIntelligenceWorker.ts` on a committed fixture.

## Other languages and bounded answers

The same call-removal exercise also ran against the fork with JavaScript,
Python, Go and Rust files. Each fixture has two declarations with the same
name, an unsupported file, a non-BMP character before the call and an
unresolved call on the same line. TraceDecay returned a static call and a
two-hop test route before the edit in all five languages. The call and route
disappeared after the edit. A one-row selector limit preserved ambiguity even
when only one candidate fit. A two-node test limit withheld the three-node
route. An empty group under that limit cannot rule out reaching tests.

| Fixture | How to interpret the evidence |
| --- | --- |
| JavaScript | The native catalog groups JavaScript under TypeScript. Calls retained their UTF-16 columns and the digest covered the checkout bytes. |
| Python | A file with a broken trailing declaration retained its complete function and reported partial extraction. After the call is removed, the native reader keeps the named import and its reverse dependency while the target declaration exists. Removing that declaration invalidates the binding. Coverage identifies unresolved imports. |
| Go | Same-package calls can bind even when a second package declares the same name. Cross-package calls also need the module prefix. The reader prioritizes the nearest Git-visible `go.mod` for a selected Go file and checks its bytes for freshness. A qualified call has a position but no inferred single-identifier spelling. |
| Rust | The explicit `crate::defs::greet` binding selected the specified module. The fork chose the other declaration on the fixture. With 220 direct callers and a limit of 200, both the caller and search answers reached the frame budget and reported truncation. |

All these answers describe a bounded sample. Check the coverage limitations
and the digests of returned files. A call can supply a file dependency even
when the import itself has no resolved target. A missing result cannot rule
out an unsampled declaration or an unresolved dependency.

From the TraceDecay root with the addon built, run
`node --test plugin/t3/test/{codegraph,projectCode,codeQuery}.test.mjs`.
