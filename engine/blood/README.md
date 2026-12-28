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

The [Node bridge](../../crates/tracedecay-engine-node/src/blood.rs) holds
an opaque, non-copyable engine record under its mutex. The
[Blood dispatcher](engine.blood) allocates storage for a candidate, lends
the provider the current generation and asks it to initialize the new payload.
The provider writes only on success. The linear candidate distinguishes an
uninitialized allocation from a ready generation. After the atomic claim,
a linear settlement identifies exactly what must be released. Blood calls
the Rust destructor only for initialized payloads and frees the allocation
through the same C allocator that created it. Addresses never leave the
native engine or serve as snapshot identities.

A sample holds navigation aside. Cancellation and failed builds leave both
live generations unchanged. Ending a sample restores navigation before
releasing the sample. Closing the last owner releases both generations before
the worker runtime and allocator pages. Rust owns the host mutex, cancellation
atomic and the canonical extraction records inside each generation.

[Source indexing](anchors.blood) allocates one zeroed layout for file ranks,
admission and symbol anchors. Each file uses eight bytes and each symbol
uses twenty. A zero file slot distinguishes an absent anchor from file zero.
A zero site slot with a valid anchor means the declaration cannot be rendered.
The provider resolves occurrence IDs and lends source bytes and chunk spans.
Blood merges spans, rejects cross-file anchors, computes sites with one file's
line offsets at a time, and builds the declaration directory from the layout.
The layout is charged to the generation and released through Blood on retirement
or failed preparation.

[Ordinal sets](attribution.blood) validate ordinals before allocating
immutable bitmaps for test attribution and bound references. The extraction provider resolves
occurrence IDs once. The bridge borrows the bits for facts and impact and
releases them through Blood when the generation retires. A limited generation
reports potential tests and lends no confirmed roots to route selection.

- [Index planning](index.blood) uses canonical scope and file comparisons to
  decide which files need extraction. The Rust index provider captures and
  seals snapshots, resolves references and stores parsed documents.
- [Query dispatch](query.blood) validates bounded selectors and filters, checks
  generation availability, resolves path endpoints in order and selects the
  traversal view. Ambiguous or missing endpoints stop the search. A withheld
  candidate or incomplete route makes the result unavailable. The synchronous
  Rust provider supplies symbol evidence, graph rows and Node result values.
- [Declaration selection](declarations.blood) sorts anchored declarations by
  path rank, line, byte offset and ordinal once when sealing. Blood retains
  16 bytes per declaration, charged to the generation. Queries filter files,
  lines and ranges in that order and count matches beyond the display limit.
  The extraction provider compares names in batches and checks cancellation.
  File impact uses all matches, even when its display rows are truncated.
- [Parsing](parser.blood) calls the grammar and Tree-sitter C APIs directly.
  Blood creates and destroys each parser, installs the grammar and included
  range, resumes admitted quanta and discards rejected trees. Rust supplies
  source bytes, fuel and clock observations, cancellation and the borrowed
  prior tree. Only an accepted tree transfers to the extraction provider.
- [Graph construction and traversal](graph.blood) allocate compressed rows
  in Blood for the duration of a query. The key scratch buffer is released
  before traversal. Grouped walks share the rows and each gets a fresh
  breadth-first queue. Rust borrows the rows for source ordering and direct
  reads, and supplies typed evidence for each edge. Blood keeps the first
  predecessor and hop count, reconstructs requested routes in seed order
  and emits only complete routes. The bridge retains followed evidence and
  result rows without duplicating the predecessor map.
- [Ranking](ranking.blood) requests MAP-C similarities from Rust in candidate
  order, then computes score components and rounded millionths.
- [Source readers](readers.blood) schedule checkout reads, name accounting
  and vocabulary translation. A Blood atomic assigns disjoint ranges after
  admission. Each admitted range finishes before the join, so a soft stop
  exposes only the completed prefix. A worker error rejects the operation.
  Rust supplies source bytes, name-site extraction, regex and result storage.

## Verification boundary

The archive action runs the native Blood tests before linking. The graph
model explores all directed three-node graphs including loops, every seed
subset and depths zero through three. Its oracle enumerates paths in order
of length, seed and neighbor. It checks the production graph constructor,
traversal and every hop of each reconstructed route.
Separate examples exercise interruption, truncation and early termination.
The declaration property compares the ordered prefix and total against
a line-by-line scan on generated cases. This is sampled evidence.

The anchor model explores 40 sequences of up to three chunks, including
repetition, and checks merged spans, sites and isolation of unassigned slots.
Source tests also cover invalid offsets, final lines and cross-file rejection.

The query model checks all 32 combinations of source and target outcomes
(missing, unique, ambiguous or withheld) and route budget sufficiency.
It exercises the production dispatcher with modeled provider replies. Node
tests cover actual name resolution, absent files and bounded route rendering.

The parser model checks the production settlement decision for every combination
of tree availability, fuel exhaustion, interruption, expiry and caller control.
It covers synthetic EOF even when the scanner returns a tree. Extraction tests
exercise real suspended parses, incremental reuse and included ranges.

The publication model explores build failure, successful preparation,
cancellation, deadline expiry, atomic claim and settlement. It assumes the
host's compare-exchange has one winner. It checks refusal precedence,
publication, and which allocation needs destruction or uninitialized storage
release. The temporal check permits stuttering and proves eventual settlement
assuming a continuously enabled worker eventually runs. Removing this fairness
assumption must produce a liveness counterexample. Separate tests cover allocation refusal and closing during a sample.
The verifier requires exhaustive exploration of these finite models.
The tests also enumerate three-file invalidation decisions and exercise
sample restoration and floating-point boundaries.

The models do not prove the Rust memory model, C pointer lifetimes,
unbounded graphs, parser correctness or scheduling fairness. The addon
conformance tests exercise these interfaces with actual Node workers.
