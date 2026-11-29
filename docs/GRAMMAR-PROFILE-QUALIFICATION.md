# Grammar profile qualification

Issue [#4229](https://github.com/ScriptedAlchemy/tracedecay/issues/4229)
requires the default and optional grammar profiles to have observed cost and
retained quality evidence. The current source already selects Lite + Medium
for the shipped CLI and keeps Full available through an explicit Bazel target.
This qualification closes the build-coverage gap: Full is tagged manual, so
a successful ordinary `//...` build does not demonstrate that its production
binary builds.

## Exact artifacts and behavior

| Profile | Distribution target | Registered languages and document formats |
| --- | --- | ---: |
| Medium, the shipped default | `//crates/tracedecay-cli:tracedecay` | 25 |
| Full, explicit source build | `//crates/tracedecay-cli:tracedecay-full` | 52 |

The authoritative lists and installation/update behavior are in
[Supported Languages](USER-GUIDE.md#supported-languages). JavaScript and
TypeScript share one registry entry. Markdown, JSON, and TOML are retained
in Lite, including the package and compiler configuration evidence used by
Rust and TypeScript resolution. Markdown uses its dedicated grammar; TOML
still needs the large native bundle. Selecting Medium does not assert that
the bundle is entirely absent or that every native parser avoids compilation.

The qualification runs the existing production-behavior suites without
cached test results and rejects missing or zero-test success:

| Target | Evidence retained |
| --- | --- |
| `//crates/tracedecay-code-index:code_index_suite` | Exact 25-entry default registry, omitted optional-language dispatch, core code/document indexing, Rust and TypeScript import/resolution behavior, retained generations |
| `//crates/tracedecay-code-index:unit_test` | Exact 52-entry Full registry, optional extension admission, Lite TOML package identity, canonical descriptor validation |
| `//crates/tracedecay-code-extraction:main` | Existing real extraction fixtures, including COBOL, Fortran, BASIC dialects, Quint, Lean, core code, Markdown, JSON, and TOML |

The index suites preserve truthful unsupported-language coverage. A registered
parser alone does not establish cross-file name or type resolution; language
capabilities continue to come from the existing descriptor and extraction
owners. The fixture suites qualify their asserted behaviors, not every
semantic construct of every registered language.

## Reproduce and inspect evidence

The hosted qualification runs on Linux. Its results do not establish Windows
or macOS measurements. Local Windows runs resolve Bazel's `.exe` artifact names;
any result still records the actual host on which it was collected.

From a clean tracked checkout with Bazel configured:

```bash
python3 scripts/test-qualify-grammar-profiles.py
python3 scripts/qualify-grammar-profiles.py --output /tmp/grammar-profiles
```

The runner builds both exact targets with `--config=dist --config=ci`,
including the current strip, codegen, and thin-LTO policy, on the same host
and revision. It records:

- Source commit and tree, Bazel version, host, target, explicit flags, and CI URL.
- First invocation and immediate unchanged rebuild elapsed time, plus observed
  Bazel build metrics.
- Actual artifact byte length and SHA-256, then an exact same-revision size
  difference. A missing or empty binary cannot qualify.
- Seven paired `--version` launches per profile, alternating profile order,
  with every sample, median, range, and identical version output required.
- Actual nonzero Rust test counts for each current suite and their Bazel results.

The first invocation may use restored action and repository caches, and Full
may reuse shared actions from the preceding Medium build. It is labeled
**initial cache-observed**, never clean. The warm measurement is the immediate
unchanged repeat. These timings characterize this build route and cache state;
their difference is not an independent clean-compilation comparison.

The process-launch samples run after the binaries have been built and hashed,
with an uncontrolled warm operating-system cache. They measure `--version`,
not daemon startup, indexing latency, resident memory, or end-user task quality.
The tests use the repository's CI configuration; the two measured executables
use the same distribution configuration.

The `Grammar profile qualification` job in the existing CI workflow runs for
ready PRs that change grammar sources, crate feature manifests/generated build
graphs, the root or dashboard build definitions, Bazel policy, or this runner. Its scope decision comes from the reviewed
base revision's existing `ci-change-scope.py`. An older base without the new
scope output runs qualification, and incomplete path evidence also runs it.
A manual CI dispatch can request it with `run_grammars=true`.

The job prints the compact table and complete JSON between
`GRAMMAR_PROFILE_RESULT_BEGIN` and `GRAMMAR_PROFILE_RESULT_END` in its normal
logs. It also publishes the Markdown job summary and a
`grammar-profiles-<run-id>-<attempt>` evidence artifact. Build/test failures
retain a failed partial record and cannot report a completed qualification.
No expanded Bazel command-line or credential fields are copied from the build
event stream into that record.

## Default decision and demand evidence

Retain the current Lite + Medium default and a supported, explicitly selected
Full build. The default keeps the repository's concrete Rust/TOML,
TypeScript/JSON, and Markdown jobs, including cross-file module evidence and
documentation indexing. The other existing Medium languages retain their
fixture and registry coverage rather than taking another unsupported
removal decision. Full retains the existing extra-language fixtures and
the native scanner fix prompted by
[#1104](https://github.com/ScriptedAlchemy/tracedecay/issues/1104).

This is repository workload and maintained-behavior evidence. No customer
adoption telemetry or language-popularity estimate was collected; the absence
of public requests is not evidence of absent demand. The cost comparison
quantifies the current optional surface while its fixtures remain executable
and its source-build installation and update limitations remain documented.
It does not justify deleting an extra grammar or advertising parser presence
as complete semantics.

Only a report with `status: passed`, its exact source identity, and its
associated CI run supplies numeric evidence. Historical measurements of a
24-language profile that omitted TOML do not describe the current
25-language default and are not reused as a claimed reduction here.
