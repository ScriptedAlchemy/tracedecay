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

The Blood kernel including callbacks took 2.2 times the compact Rust kernel
time. Both compact kernels in isolation beat the 1.5× target against the
current whole walk, which includes sorting and result construction. Neither
achieved it for equivalent work. Empty calls summed to 2.34 µs, about 6.7%
of Blood kernel time. Timer resolution, empty buffers and callback costs
prevent a precise FFI estimate or a claim of less than 5% overhead.

Both compact variants added 18,020–35,268 bytes per walk for logical array
payloads including scratch, excluding allocator overhead, sort temporaries,
the original Graph and final Walk. There is no evidence of a 25% memory
reduction. This run did not isolate peak RSS or measure a persistent CSR.
Warmup, fixed order, logging and scheduler noise can dominate individual
observations. These are exploratory samples on a small subset of source,
not estimates of production latency.

**Keep the current Rust walk.** Preparing adjacency for every node dominated
the experiment. If larger workloads justify more work, first measure whether
Rust can reuse ordered rows across walks with identical admission criteria,
including the memory cost of retaining them.
