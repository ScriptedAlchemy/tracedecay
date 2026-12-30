# Engine benchmark inputs

[Bazel](BUILD.bazel) supplies 260 generated files in five languages to the
[first build and one-file update benchmark](index-bench/README.md).
The [benchmark](../crates/tracedecay-code-index/benches/index_build.rs)
measures cold indexing and checks symbol reuse after an edit.
