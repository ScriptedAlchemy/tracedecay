# Contributing to tracedecay

This guide covers local setup, tests, and contribution requirements.

## Getting started

Use Git, Node.js 26 or newer, and the pnpm version specified by
`packageManager` in `package.json`. Run commands at the repository root.
Follow the [workspace instructions](AGENTS.md) for local verification.

```sh
pnpm install
bazel build //engine/node:addon
bazel test //engine/blood:containment_test --test_output=errors
```

Bazel builds, tests and packages the workspace, locally and in CI.

## Owners and checks

The standalone CLI and T3 remote share Effect services in `plugin/t3/src`.
Keep host transport, storage and generation bindings at their entry points.
Use [the caller matrix](plugin/t3/CALLER-MATRIX.md) to choose tests. Isolate
checkout, home directory, history and sessions in disposable fixtures.

The Node-API addon in `engine/node` links every parser that
`engine/grammars` pins.
Use the [grammar guide](docs/GRAMMAR-PROFILE-QUALIFICATION.md) when changing
a parser.

## Adding a new language extractor

1. Pin the grammar in `engine/grammars/sources.bzl` and add its key to `engine/grammars/grammars.bzl`. See the [grammar notes](engine/grammars/README.md).
2. Write the visitor in `engine/blood/item_{lang}.blood`. It takes one top-level node and sends what it finds with `item_send` or the helpers in `item_extraction.blood` and `item_visitor.blood`.
3. Give it a dialect number in `item_document` or `visit_item`, and a row with the next ordinal in `parser_language` (`engine/blood/language_registry.blood`).
4. Add `engine/blood/extraction/tests/{lang}.cjs`, where at least one test compares every row of a small source with `everything()`. Run it with `bazel test //engine/blood:extraction_test`.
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
