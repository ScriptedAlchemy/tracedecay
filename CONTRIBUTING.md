# Contributing to tracedecay

This guide covers local setup, tests, and contribution requirements.

## Getting started

Use Git, Node.js 26 or newer, and the pnpm version specified by
`packageManager` in `package.json`. Run commands at the repository root.
Follow the [workspace instructions](AGENTS.md) for local verification.

```sh
pnpm install
bazel build //crates/tracedecay-engine-node:addon
bazel test //crates/tracedecay-code-index:unit_test --test_output=errors
```

Bazel manages the Rust toolchain and dependencies from `rust-toolchain.toml`,
the workspace manifests, and `Cargo.lock`. It is the workspace build, test,
check, run, benchmark, and code-generation authority locally and in CI.

To add, remove, or bump a Rust dependency, edit the manifests and refresh the
lockfile and generated Bazel targets:

```bash
bazel fetch --repo_env=CARGO_BAZEL_REPIN=workspace --repo=@c
bazel run //scripts:gen_builds
```

For a targeted dependency update, use `CARGO_BAZEL_REPIN=<crate>` instead.
Review and commit `Cargo.lock` and any generated target changes together.
Use `bazel run //scripts:gen_builds -- --check` to compare generated targets
without writing. The generator uses Bazel-declared Cargo and rustc matching
`rust-toolchain.toml`. Git and network credentials remain host prerequisites.

`.cargo/acquisition.toml` configures Git acquisition for the generator
and crate_universe. The generator passes it through Cargo's `--config`, which
takes precedence over environment configuration. crate_universe copies it
into its isolated splice, where environment configuration can override it.
The splice receives only this acquisition file. The generator also discovers
the checkout's `.cargo/config.toml` normally. Ordinary validation leaves
`CARGO_BAZEL_REPIN` and `REPIN` unset. Investigate unexpected lockfile changes
before repinning.

## Owners and checks

The standalone CLI and T3 remote share Effect services in `plugin/t3/src`.
Keep host transport, storage and generation bindings at their entry points.
Use [the caller matrix](plugin/t3/CALLER-MATRIX.md) to choose tests. Isolate
checkout, home directory, history and sessions in disposable fixtures.

The Node-API engine in `crates/tracedecay-engine-node` selects the shipped
grammar features from `tracedecay-code-index` and `tracedecay-code-extraction`.
Use the [grammar guide](docs/GRAMMAR-PROFILE-QUALIFICATION.md) when changing
a parser. Verify Rust changes with the owning test target and the workspace
format and Clippy checks.

```sh
bazel build //:rustfmt_check
bazel build --config=clippy //crates/tracedecay-engine-node/...
```

## Adding a new language extractor

1. Pin the grammar in `engine/grammars/sources.bzl` and add its key to `engine/grammars/grammars.bzl`. See the [grammar notes](engine/grammars/README.md).
2. Write the visitor in `engine/blood/item_{lang}.blood`. It takes one top-level node and sends what it finds with `item_send` or the helpers in `item_extraction.blood` and `item_visitor.blood`.
3. Give it a dialect number in `item_document` or `visit_item`, and a row with the next ordinal in `parser_language` (`engine/blood/language_registry.blood`). Add the ordinal to `ENABLED_LANGUAGES` in `crates/tracedecay-code-extraction/src/lib.rs`.
4. Add a test module under `crates/tracedecay-code-extraction/tests/main/` and register it in that directory's `main.rs`; follow nearby source and fixture patterns.
5. Raise the language's `extractor` number in `parser_language` whenever a later change gives the same source other rows.

When sharing steps between visitors, preserve child ordering, named versus anonymous
node handling, and direct-child versus descendant semantics. Compare against
`engine/blood/item_visitor.blood` and keep language-specific behavior local; cover
the consuming visitor before and after consolidation.

## SDK and dashboard

Change the shared schema first. Regenerate the consumer types and check them
before testing the installed packages together.

```sh
pnpm --dir dashboard run contracts:generate
pnpm --dir dashboard run contracts:check
pnpm --dir sdks/typescript run build
bazel build //dashboard:npm_package
```

## Commit messages

Follow conventional commit style:

```
fix: handle UTF-16 encoded files in sync
feat: add Dart annotation extraction
refactor: simplify reference resolver lookup
```

Keep the first line under 72 characters. Add a body explaining *why* if the change isn't obvious.

Install the local `commit-msg` hook once per checkout:

```bash
scripts/install-git-hooks.sh
```

CI validates commit messages with commitlint (`commitlint.config.cjs`):

```bash
git show --no-patch --format=%B HEAD | pnpm run --silent lint:commit --
```

Run the same command locally (per commit) before pushing to lint every
non-merge commit in a branch range. Merge commits are skipped to match CI
behavior.

## Pull requests

Every PR runs CI when you open, reopen or push to it, and when it leaves draft.
A push cancels the PR's earlier runs. Drafts skip the Linux Bazel suites. The
path filters in each workflow still apply.

- Target `master` for bug fixes and stable features.
- Confirm the target branch with the maintainer for release-channel work; do not
  infer it from an archived plan or PR number.
- Keep PRs focused. One logical change per PR.
- Include test coverage for new behavior.
- Do not hand-edit `CHANGELOG.md`; release automation generates it from
  conventional commit messages.

## Reporting issues

Open an issue at https://github.com/ScriptedAlchemy/tracedecay/issues with:

- installed package version
- OS and architecture
- Steps to reproduce
- Expected vs. actual behavior

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Be respectful and constructive.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
