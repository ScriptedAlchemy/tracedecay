import { expect, it } from 'vitest';
import { commandKind } from './commandKind.ts';

it.each([
  ['repository test wrapper', 'scripts/require-exact-test.sh bazel test //fixture:test', 'test'],
  ['relative test wrapper', './scripts/require-exact-test.sh bazel test //fixture:test', 'test'],
  ['single-quoted shell wrapper', "/bin/zsh -lc 'scripts/require-exact-test.sh bazel test //fixture:test'", 'test'],
  ['double-quoted shell wrapper', '/bin/zsh -lc "./scripts/require-exact-test.sh bazel test //fixture:test"', 'test'],
  ['wrapped test with a quoted flag value', '/bin/zsh -lc "scripts/require-exact-test.sh bazel test //fixture:test --test_arg=\'fixture::test\'"', 'test'],
  ['wrapped test with escaped inner quotes', '/bin/zsh -lc "scripts/require-exact-test.sh bazel test //fixture:test --test_arg=\\"fixture::test\\""', 'test'],
  ['direct test runner', 'pnpm exec vitest run fixture.test.ts', 'test'],
  ['direct test subcommand in a shell wrapper', '/bin/bash -lc "pnpm test fixture.test.ts"', 'test'],
  ['direct file search', 'rg needle fixture.ts', 'file_search'],
  ['line-range read', "/bin/zsh -lc \"sed -n '1,20p' fixture.ts\"", 'file_search'],
  ['numbered read', 'nl -ba fixture.ts', 'file_search'],
  ['numbered line-range read', "/bin/zsh -lc \"nl -ba fixture.ts | sed -n '1,20p'\"", 'file_search'],
  ['different path', 'other/scripts/require-exact-test.sh bazel test //fixture:test', 'command'],
  ['different wrapper', 'scripts/require-exact-test.sh.bak bazel test //fixture:test', 'command'],
  ['different test subcommand', 'scripts/require-exact-test.sh bazel test-result', 'command'],
  ['different wrapped executable', 'scripts/require-exact-test.sh node --test fixture.ts', 'command'],
  ['command string as a literal', '"scripts/require-exact-test.sh bazel test //fixture:test"', 'command'],
  ['command string as data', 'echo scripts/require-exact-test.sh bazel test //fixture:test', 'command'],
  ['nested shell', '/bin/zsh -lc "bash -c scripts/require-exact-test.sh bazel test //fixture:test"', 'command'],
  ['shell arguments outside the script', '/bin/zsh -lc "scripts/require-exact-test.sh" bazel test "//fixture:test"', 'command'],
  ['script in a separate shell statement', '/bin/zsh -lc\n"scripts/require-exact-test.sh bazel test //fixture:test"', 'command'],
  ['nested command substitution', 'scripts/require-exact-test.sh bazel test $(printf fixture)', 'command'],
  ['file-writing sed script', "sed -n '1,20w fixture.out' fixture.ts", 'command'],
  ['redirected numbered read', 'nl -ba fixture.ts > fixture.out', 'command'],
  ['command appended to read', "sed -n '1,20p' fixture.ts; echo done", 'command'],
  ['unrelated command', 'git status --short', 'command'],
] as const)('classifies %s', (_label, input, expected) => {
  expect(commandKind(input)).toBe(expected);
});
