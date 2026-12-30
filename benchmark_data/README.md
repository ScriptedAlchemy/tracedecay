# Engine benchmark inputs

The [first build and one-file update benchmark](index-bench/README.md) reads
260 generated files in five languages. The
[benchmark](../crates/tracedecay-engine-node/tests/support/index-benchmark.cjs)
measures cold indexing and checks that an update equals a full build.
