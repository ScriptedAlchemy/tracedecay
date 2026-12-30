# First build and one-file update

The benchmark builds the index, appends a newline to one source, then supplies
only that file for an update. It reports both times in milliseconds. It fails
unless the update answers like a build of the same files from nothing.

```sh
bazel build //crates/tracedecay-engine-node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node \
  node crates/tracedecay-engine-node/tests/support/index-benchmark.cjs
```

Set `INDEX_BUILD_BENCH_CORPUS` to select a different corpus.
