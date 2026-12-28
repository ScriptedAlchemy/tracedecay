# Blood traversal experiment

This manual macOS arm64 target runs the production Node selector on the top-level
Rust files in the engine addon. Rust extracts and seals the generation, selects
evidence, orders adjacency and renders results. Only BFS crosses the C ABI.
The ordinary addon has no Blood dependency. To remove the experiment, delete
this directory and the traversal probe module, then inline Graph::native back
into Graph::walk and remove the conditional module declaration.

## Run once

Use Node and [Anomaly Blood v0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25).
The compiler is pre-alpha. Keep it outside the checkout and the operator profile.
From the repository root, run the following in Bash.

```bash
set -euo pipefail
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
(
  cd "$tools"
  url=https://github.com/anomalyco/blood/releases/download/v0.0.25
  file=blood-0.0.25-macos-arm64.tar.gz
  curl -fsSLO "$url/$file"
  curl -fsSL "$url/SHA256SUMS.txt" | grep "$file" | shasum -a 256 -c -
  tar xzf "$file"
)
bazel run --define=BLOOD_BIN="$tools/blood" \
  --@rules_rust//rust/settings:per_crate_rustc_flag=crates/tracedecay-engine-node/@--cfg=blood_probe \
  //experiments/blood:compare
```

The runner preloads the dylib only in the child Node process. The instrumented
addon requires those symbols and must never be packaged. The generated walk.h
in the Bazel output describes the ABI. The u64 callback and context require a
64-bit host. The C trampoline calls Rust synchronously for the same per-node
and per-edge cancellation and deadline checks as the production walk.

## Method

One differential pass per query compares ordered visited nodes, all followed
edge IDs, first predecessors and truncation against native Rust. Each mode then
runs once through Node and must return a deeply equal response. A small directed
graph over four real file ordinals exercises duplicate and empty seeds, cycles,
self-loops, competing paths, filtered membership edges, zero and bounded depth,
budget exhaustion, stop at seed and discovery, and pre-cancelled controls in
both directions. This does not test a concurrent cancellation race.

CSR offsets index triples of destination, encoded edge ID and admission bit.
Rust materializes all rows in source order for each walk. Both compact kernels
use the same zeroed output buffers. Native Rust sorts only expanded rows and
builds the final Walk directly. The compact totals include preparation, buffer
allocation, kernel and reconstruction of Walk. Node times also include graph
collection, scheduling, result rendering and diagnostic output. Indexing is
outside these times. An empty Blood call estimates fixed ABI cost including
timer noise. It excludes callbacks, which remain in the timed Blood kernel.

## Observed on macOS arm64

A single bounded run used Bazel fastbuild (addon opt-level 2 with checks)
and Blood release. All 11 supplied files indexed. The engine reported partial
static evidence with 400 edge abstentions. All 25 walks and six Node responses
matched. The file query started from 38 declarations. The affected-file query
alone made 20 walks, mostly visiting just the seed.

| Query | Current Rust ms | Compact Rust ms | Blood ms |
|---|---:|---:|---:|
| Callees of project_query | 1.852 | 1.086 | 1.276 |
| Callers of native_error | 1.508 | 1.692 | 1.454 |
| Impact of owned_string | 2.263 | 2.470 | 2.637 |
| References to invalid_input | 2.778 | 2.836 | 2.893 |
| File impact of capture.rs | 0.592 | 0.540 | 0.491 |
| Affected by capture.rs | 1.341 | 3.088 | 3.226 |
| **Total** | **10.335** | **11.712** | **11.976** |

| Sum over 25 walks, µs | Current Rust | Compact Rust | Blood |
|---|---:|---:|---:|
| Prepare compact input | — | 2219.6 | 2276.7 |
| Compact kernel | — | 16.0 | 35.1 |
| Complete walk | 101.2 | 2290.9 | 2366.3 |

## What this run can support

**Keep the current Rust walk.** Walking took 0.10 ms of the 10.3 ms spent on
these queries, about 1%. Even a free walk would barely change query time.

Parity is the other firm result. All 25 walks and six responses matched.

**This run does not compare the speed of the two languages.** The kernel times
are 16.0 µs for compact Rust and 35.1 µs for Blood, but:

- The Blood kernel calls back into Rust through `poll.c` before every node and
  edge. Compact Rust runs the same check without crossing the C ABI. Both
  checks read the clock, so neither time isolates graph work.
- `poll.c` is unnecessary. Blood can call a function pointer directly through
  an `@indirect` service operation.
- Each mode ran once, in a fixed order, without warmup. Blood's benchmark tool
  needs at least six interleaved pairs before it names a winner.
- The kernel was never run through `blood check`, `lint`, `test`, `bench` or
  `profile`, and has no tests in Blood.

The complete compact walks are also pessimistic. Each one rebuilt adjacency for
the whole graph, including 20 times on one graph for the affected-file query.
The run did not measure adjacency reused across walks. Eleven source files are
too few to represent a typical project.

| Exploratory goal | Result |
|---|---|
| Traversal 1.5× faster | Not shown. The complete compact walks were slower, and the kernel times are not comparable. |
| Memory 25% lower | Not shown. Compact arrays added 18,020–35,268 bytes per walk. Peak RSS was not measured. |
| FFI overhead below 5% | Not shown. Empty calls came to 6.7% of Blood kernel time, including timer noise and excluding callbacks. |
