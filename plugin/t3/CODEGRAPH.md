# Project code queries and CodeGraph

The [TraceDecay reader](engine.mjs) supports the comparison queries from the
T3 fork's CodeGraph worker. A resolved import establishes a dependency. Only a call
establishes a caller or a step on a route to a test.

## Comparing results after a save

Record the checkout, HEAD and edited bytes independently. Score the first
ordinary answer separately from an explicit request to check the worktree.
An ordinary daemon query can serve the last verified generation as `current`
until an unannounced edit is detected. Git metadata and hook hints can
invalidate it earlier. The default source check interval is 30 seconds.

For a read that must include a save, use the [daemon freshness
wait](CALLER-MATRIX.md) or the [TypeScript SDK example](../../sdks/typescript/README.md#reading-after-a-save).
Count the wait in end-to-end time. A timeout or unavailable result leaves
the edit unverified. For a retained plugin reader, issue `freshness`, record
the changed paths and verify the next query's generation and source digests.
A new standalone CLI process starts unindexed. Compare the returned bytes
and callers across readers, keeping their coverage and generation IDs separate.

## Review unused functions

The hosted reader adds `{"operation":"dead-code","filePath":"src/check.ts"}`
to `code-query`. Its `nodes` are review hints for private functions and
explicitly private Java methods. The reader skips annotated Java methods,
native methods and implicit serialization hooks. It
checks up to 200 ASCII identifier names in source order, excludes
known test and entry points, and withholds candidates with incoming use or
unresolved matching names. A recognized callback reference is a use. Only
invocations count as callers.

An explicit request runs one time-limited literal search over Git-visible
text, including untracked files outside the graph sample. Only names with a
single whole-word match survive. Comments and strings can suppress results.
Reflection, implicit framework entry points and edits outside the sample
can still cause mistakes. If a scan fails the query is unavailable. If the
requested file only parsed in part, coverage explains that all hints were
withheld. Other files remain queryable. When computing which tests can
reach each function exceeds the work budget, the reader still excludes
every possible test root identified by file path or annotation. The
separate test reachability query remains unavailable in that case. With
a redaction, only declarations fully within the verified prefix or suffix
can appear. Inspect coverage and source digests before acting.

The standalone `dead_code` tool defaults to functions and methods across
the indexed checkout. It excludes symbols from redacted files and skips
ambiguous C++ function declarations that share a qualified name. Data
keys and document headings are ineligible. Asking for `const` or `static`
rejects the whole request, even alongside supported kinds. The reported
count is the number on the returned page. Run `tracedecay init . --wait`
after an edit to request a sweep and wait for the current graph. Check the
freshness of each answer because the checkout can change again. Check the source
for callbacks, overrides, macro dispatch and top-level calls that may lack
an edge. Neither interface proves that removing a candidate is safe.

### Framework routes

With `include_public: true`, standalone scans still exclude recognized
framework exports. React Router framework mode uses the same route module
contract under Vite and Rsbuild. TraceDecay checks the app's route config
imports and recognizes `root` and modules under `routes/`. Examples include
the default component, `loader`, `clientLoader`, `action`, `meta`,
`ErrorBoundary` and the root's `Layout`. Next.js checks use reserved file
names under `app/` and the Pages Router convention under `pages/`. They
cover page defaults, metadata functions, route handler verbs and page data
functions. Ordinary helpers in the same files remain eligible. The hosted
reader already limits its suggestions to private declarations.

These checks only affect unused-code suggestions. They create no caller
edges and never execute route configs. A matching file name can hide an
unregistered export, including in an unrelated `pages/` directory. Custom
route paths outside `routes/`, custom extensions and generated configs
can escape recognition. Verify the route registration before removing code.

## How to read the comparison

**Preservation** means all compared fields agree. An **intentional new contract**
adds evidence or changes its scope. A **legacy defect** means the user interface
would label a dependency as a caller or a reaching test. That classification
takes precedence when a pair also contains new evidence. The last column
explains each difference using the numbered rules below.

## Evidence rules

1. **Callers.** CodeGraph treats imports as usages. The [file view](src/FileRelationships.tsx)
   labels every static incoming edge in a caller answer as a caller. The fork's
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
  call site. A span crossing a redaction or containing a larger expression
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
| JavaScript | The native catalog groups JavaScript under TypeScript. A sanitized line was absent from the outline. The next line retained its original UTF-16 call column and the digest covered the checkout bytes. |
| Python | A file with a broken trailing declaration retained its complete function and reported partial extraction. After the call is removed, the native reader keeps the named import and its reverse dependency while the target declaration exists. Removing that declaration invalidates the binding. Coverage identifies unresolved imports. |
| Go | Same-package calls can bind even when a second package declares the same name. Cross-package calls also need the module prefix. The reader prioritizes the nearest Git-visible `go.mod` for a selected Go file and checks its bytes for freshness. A qualified call has a position but no inferred single-identifier spelling. |
| Rust | The explicit `crate::defs::greet` binding selected the specified module. The fork chose the other declaration on the fixture. With 220 direct callers and a limit of 200, both the caller and search answers reached the frame budget and reported truncation. |

All these answers describe a bounded sample. Check the coverage limitations
and the digests of returned files. A call can supply a file dependency even
when the import itself has no resolved target. A missing result cannot rule
out an unsampled declaration or an unresolved dependency.

From the TraceDecay root with the addon built, run
`node --test plugin/t3/test/{codegraph,projectCode,codeQuery}.test.mjs`.
