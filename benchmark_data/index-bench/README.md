# Generation encoding and decoding

The engine builds a generation from the corpus, encodes it, then decodes
and reopens it. Run the benchmark on Linux from the repository root.

```sh
bazel test //crates/tracedecay-code-index:partitioned_codec --test_output=errors
```

To check that the generator still produces the committed bytes, run the
same comparison as CI in a temporary directory.

```sh
out=$(mktemp -d)
python3 scripts/generate-index-bench-corpus.py --out "$out/corpus"
diff -ru benchmark_data/index-bench/corpus "$out/corpus"
```
