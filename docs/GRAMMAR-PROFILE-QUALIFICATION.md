# Verifying parser support

The shipped Node-API engine links [every grammar](../engine/grammars/BUILD.bazel),
for standalone and hosted analysis alike.

After changing a grammar, run the extraction suite, build the actual engine and
run its tests.

```sh
bazel test //crates/tracedecay-code-extraction/... --test_output=errors
bazel build //crates/tracedecay-engine-node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node \
  node --test crates/tracedecay-engine-node/tests/*.cjs
```

For a release, exercise the installed application on each advertised
platform. Check a declaration, a call, a test that reaches it and a file
edit in the same checkout. Use the returned coverage to distinguish
unsupported input from a lookup with no matches. The standalone package
and T3 remote checks both load the native artifact they ship.
