# Engine benchmark inputs

| Workload | Input | Consumer |
| --- | --- | --- |
| [Index updates](query-code-index/README.md) | `workload-v1.json` defines the cases and scales. `expected-v1.json` pins their counters. | [code_index_chunks.rs](../crates/tracedecay-code-index/benches/code_index_chunks.rs) |
| [Generation encoding and decoding](index-bench/README.md) | `index-bench/corpus/` contains 260 generated files in five languages. | [partitioned_codec.rs](../crates/tracedecay-code-index/benches/partitioned_codec.rs) |

[Bazel](BUILD.bazel) supplies both workloads as test data. Run the benchmarks
on Linux because they reset peak memory through `/proc/self/clear_refs`.
