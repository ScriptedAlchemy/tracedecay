# First build and one-file update

The benchmark builds the index, appends a newline to one source, then builds
a successor with only that file captured. It reports elapsed microseconds,
the retained byte estimate for each generation and the number of symbol records
shared by identity. The two estimates each include shared rows.

```sh
bazel test //crates/tracedecay-code-index:index_build --test_output=all --nocache_test_results
```

Set `--test_env=INDEX_BUILD_BENCH_CORPUS=...` to select a different corpus.
