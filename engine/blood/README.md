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
  node --test crates/tracedecay-engine-node/tests/*.cjs
```

On Windows x64 the archive target uses Blood's library-mode LLVM IR because
0.0.25 cannot emit COFF archives directly. Clang compiles each shard with
the target flags from Blood's manifest, then llvm-lib bundles the objects
into engine.lib for the same addon. Both tools must be on PATH alongside
the MSVC toolchain and Windows SDK. Linux with LLVM can cross-build the
archive with `bazel build //engine/blood:windows_archive`. Only a Windows
build can verify the final link and run the Node tests on that platform.

## Ownership

The [Node bridge](../../crates/tracedecay-engine-node/src/blood.rs) supplies
a scoped callback and an exclusive copy of the current engine state to
[the Blood dispatcher](engine.blood). Blood selects the active generation,
chooses a free slot for builds, bounds the workers, invokes the provider
and requests an atomic completion claim. Only a successful settlement can
publish a new handle. The bridge commits the returned state and drops every
unreferenced allocation. Rust pointers never become generation identifiers.

A sample holds the navigation handle aside. Replacing a sample can therefore
require three slots during the build. After settlement, at most two survive.
Cancellation and failed builds leave both previously live handles unchanged.
The Rust bridge owns the mutex and the compare-exchange against cancellation.

- [Index planning](index.blood) uses canonical scope and file comparisons to
  decide which files need extraction. The Rust index provider captures and
  seals snapshots, resolves references and stores parsed documents.
- [Parsing](parser.blood) calls the grammar and Tree-sitter C APIs directly.
  Blood creates and destroys each parser, installs the grammar and included
  range, resumes admitted quanta and discards rejected trees. Rust supplies
  source bytes, fuel and clock observations, cancellation and the borrowed
  prior tree. Only an accepted tree transfers to the extraction provider.
- [Graph construction and traversal](graph.blood) allocate compressed rows
  in Blood for the duration of a query. The key scratch buffer is released
  before traversal. Grouped walks share the rows and each gets a fresh
  breadth-first queue. Rust borrows the rows for source ordering and direct
  reads, and supplies typed evidence for each edge. The result keeps every
  followed edge and the first predecessor.
- [Ranking](ranking.blood) requests MAP-C similarities from Rust in candidate
  order, then computes score components and rounded millionths.
- [Source readers](readers.blood) schedule and join bounded parallel tasks.
  The Rust provider claims whole file chunks and stores one batch per task.
  Blood bounds header scanning and delegates regex matching to Rust.

## Verification boundary

The archive action runs the native Blood tests before linking. The graph
model explores all directed three-node graphs including loops, every seed
subset and depths zero through three. Its oracle enumerates paths in order
of length, seed and neighbor. It checks the same graph constructor and traversal used by Node.
Separate examples exercise interruption, truncation and early termination.

The parser model checks the production settlement decision for every combination
of tree availability, fuel exhaustion, interruption, expiry and caller control.
It covers synthetic EOF even when the scanner returns a tree. Extraction tests
exercise real suspended parses, incremental reuse and included ranges.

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
