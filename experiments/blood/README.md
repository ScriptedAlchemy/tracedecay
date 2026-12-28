# Checking shortest routes with Blood

TraceDecay reports a route from the first predecessor of each discovered
node. A later edge must never overwrite it, even in a cycle or when two
seeds reach the same declaration. This manual macOS arm64 experiment uses
Blood to check that rule and compares the same kernel with Rust through
the Node addon. Rust still owns extraction, sealing, evidence, adjacency
order and rendering. The default addon has no Blood dependency.

## What was verified

[The model](walk_tests.blood) uses Blood's [verify package](https://github.com/anomalyco/blood/tree/v0.0.25/pkg/verify).
One transition admits an edge or adds a seed. Exploration starts with no
edges or seeds. It must exhaust all 512 directed edge masks (including
self-loops) crossed with all eight seed sets on three nodes.

For each state and depth 0 through 3 the test runs the actual [BFS](lib.blood)
with capacity for all nodes and no stop. Its independent oracle enumerates
paths of length zero, one and two. No shortest simple path in this space can
be longer. It checks every encoded predecessor, seed, unreachable node and
the discovery count. The vertices, seeds and neighbors have ascending order.
All 4,096 states passed, covering 16,384 walks. This finite result leaves
larger graphs, arbitrary permutations, parallel edges, budgets, early stops
and the C boundary outside the proof.

A separate Control layer cancels after the first discovery and checks the
partial output before the second edge. The live layer uses Blood's
`@indirect` operation to call Rust synchronously at each node and edge.
The export wires it under `std.Unsafe`. Both layers use the same controlled
walk. The C shim is gone. The model uses the underlying pure kernel.

Blood's slice contracts caught an invalid caller during development. The
empty-call measurement used full adjacency with zero-length scratch arrays.
It now passes matching scratch capacity and no seeds. The model helper has
zero heap-allocation and buffer-copy budgets. The compiler's proof report
classified 24 sites as proved and 12 as runtime checked in the analyzed
code. It skipped one non-closed function and lacked a checked body for
five of eight definitions. These counts concern individual operations,
independently of the shortest-route property.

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
in the Bazel output describes the ABI.

The build fetches the locked test dependency into a disposable home, runs
Blood check, lint, native release tests, a 64-node cycle microbenchmark and
`profile --prove`, then builds the library. The dependency fetch needs network access.
The separate Blood microbenchmark ran at its default level 3 without
Node or host checks. It reported a median of 297 ns per cycle traversal and
2.1 MiB peak RSS for the benchmark process.

## Application comparison

The runner indexed 47 Rust files from the engine addon and code-index crate.
The engine reported partial static coverage with 1,435 edge abstentions.
Seven queries covered callees in both crates, callers, impact, references,
multi-source file impact and affected declarations. The first pass compared
26 walks with native Rust, including ordered nodes, all followed edge IDs,
first predecessors and truncation. Separate directed cases exercised duplicate
and empty seeds, cycles, both directions, filtering, limits, stop at seed and
at discovery, and a pre-cancelled host. All timed Node responses also matched.

Each query used all six orders of the three integrated implementations after
the differential pass. Two additional measurements alternated compact Rust
and Blood without host checkpoints to separate graph work from clock reads
and callbacks. These still include the Blood export boundary. The table gives
the median of six block totals, each summing one observation per query.
Both kernels used optimization level 2 and overflow checks. Times are in ms.

| Implementation | Preparation | Kernel with checks | Complete walk | Node query total |
|---|---:|---:|---:|---:|
| Current Rust | included | included | 0.095 | 35.48 |
| Compact Rust | 3.959 | 0.017 | 4.018 | 39.67 |
| Blood | 3.880 | 0.040 | 3.959 | 40.23 |

The compact layout stores destination, encoded predecessor and admission
bit for each edge. Both variants sort all adjacency once per graph and
policy. Insertion invalidates it. The affected-file query reused the layout
19 times across 20 walks. Native Rust sorts only the rows it visits.
Compact totals include buffer allocation and reconstruction of the Rust
walk. Node timings include collection, scheduling, rendering and measurement
output. They exclude initial indexing. Columns are independent medians.

Without host checkpoints the compact kernel totals were 7.29 µs in Rust and
30.50 µs in Blood. Empty exports summed to 2.21 µs in the differential pass.
Timing resolution and the different sampling windows make that an estimate
of fixed call cost only. The experiment cannot establish under 5% FFI overhead.
Both compact layouts added 79,668 to 144,516 bytes of logical buffers per
walk, including reused rows. This excludes sort temporaries and allocator
overhead. No 25% peak memory saving or 1.5× complete walk speedup was shown.

**Keep the production Rust walk.** This sample favors lazy adjacency. The
useful Blood result was an executable specification and a reproducible
cancellation test. Those exposed more behavior than the first translation
did, but writing the host integration and model took extra work. This
experiment cannot establish a general language productivity ranking.

To remove the experiment, delete this directory and the traversal probe,
remove the conditional layout and invalidation in traversal.rs, and inline
Graph::native back into Graph::walk.
