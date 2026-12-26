# Code index updates

The engine validates extraction, chunking, incremental manifests and projection
counters at the original corpus size and ten times that size. The workload
lists the source fixtures. The expected results pin the counters for each case.

Run the validation from the repository root.

```sh
bazel test //crates/tracedecay-code-index:code_index_chunks --test_output=errors
```

For a timed run on Linux with process counters, add `--test_arg=--run`. Bazel collects the report in the
[undeclared test outputs](../../docs/remote-execution.md).
