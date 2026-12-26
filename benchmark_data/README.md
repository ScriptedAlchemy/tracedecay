# Engine benchmark inputs

| Workload | Input | Consumer |
| --- | --- | --- |
| [Index updates](query-code-index/README.md) | `workload-v1.json` defines the cases and scales. `expected-v1.json` pins their counters. | [code_index_chunks.rs](../crates/tracedecay-code-index/benches/code_index_chunks.rs) |
| [First build and one-file update](index-bench/README.md) | `index-bench/corpus/` contains 260 generated files in five languages. | [index_build.rs](../crates/tracedecay-code-index/benches/index_build.rs) |

[Bazel](BUILD.bazel) supplies both workloads as test data. Run the index update benchmark
on Linux because it resets peak memory through `/proc/self/clear_refs`.
