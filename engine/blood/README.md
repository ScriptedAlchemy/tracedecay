# Blood in the native engine

The Node addon links Blood 0.0.25 statically. Both the standalone CLI and T3
enter through the existing Node-API methods. Consumers need no Blood installation.
Bazel pins the compiler, standard library and verification package. The build
stages regular files in an isolated directory because Blood rejects symlinked
manifests. Build with Clang 16 or newer on Apple silicon macOS or Linux.

```sh
bazel build //engine/blood:archive
bazel build //crates/tracedecay-engine-node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node \
  node --test crates/tracedecay-engine-node/tests/conformance.cjs
```

Blood 0.0.25 cannot emit a Windows static library. The current target cannot
ship as the Windows addon. A Windows build needs a separate linking and
packaging solution before this change can land.

## Ownership

- The Rust bridge holds the generation lock, allocation reservations and
  atomic job state. Blood decides how to settle a job after the atomic claim
  and clock read. A candidate remains private until that decision succeeds.
- Blood plans which readable files require extraction using the host's
  canonical scope and file comparisons. Rust still captures and seals
  snapshots, resolves references, and owns retained parse trees.
- Blood checks grammar ABI and parseability and calls Tree-sitter's C API to
  install the grammar. Rust supplies feature-selected grammar handles and
  runs the parser with the existing fuel, progress and cancellation callbacks.
- Blood selects relation classes, walks a graph lazily and records the first
  predecessor of each node. Rust supplies source-ordered adjacency and keeps
  the evidence for every followed edge, including repeats. A callback borrows
  the cursor exclusively for one synchronous call. No pointer is retained.
- Blood controls batch admission and computes score components and rounded
  millionths. Rust owns permit release, text encoding and cosine similarity.

## Verification boundary

The archive action runs the native Blood tests before linking. The graph
model explores all directed three-node graphs including loops, every seed
subset and depths zero through three. Its oracle enumerates paths in order
of length, seed and neighbor. It checks the same traversal used by Node.
Separate examples exercise interruption, truncation and early termination.

The publication model explores build failure, successful preparation,
cancellation, deadline expiry, atomic claim and settlement. It assumes the
host's compare-exchange has one winner. It checks refusal precedence and
that only a successfully claimed, unexpired candidate can be published.
The verifier requires exhaustive exploration of these finite models.
The tests also enumerate three-file invalidation decisions and exercise
sample restoration and floating-point boundaries.

The models do not prove the Rust memory model, C pointer lifetimes,
unbounded graphs, parser correctness or scheduling fairness. The addon
conformance tests exercise these interfaces with actual Node workers.
