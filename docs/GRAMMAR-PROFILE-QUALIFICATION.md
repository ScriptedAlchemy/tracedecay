# Verifying parser support

The shipped Node-API engine requests `lite`, `medium` and `full` together.
The parser feature declarations live in
[code extraction](../crates/tracedecay-code-extraction/Cargo.toml). The
[engine manifest](../crates/tracedecay-engine-node/Cargo.toml) selects the
combination used by both standalone and hosted analysis.

After changing a grammar, run the extraction and index suites and build the
actual engine.

```sh
scripts/dev bazel test //crates/tracedecay-code-extraction/... //crates/tracedecay-code-index/... --test_output=errors
scripts/dev bazel build //crates/tracedecay-engine-node:addon
```

For a release, exercise the installed application on each advertised
platform. Check a declaration, a call, a test that reaches it and a file
edit in the same checkout. Use the returned coverage to distinguish
unsupported input from a lookup with no matches. The standalone package
and T3 remote checks both load the native artifact they ship.
