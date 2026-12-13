const testWrapper = /^(?:\.\/)?scripts\/require-exact-test\.sh[ \t]+bazel[ \t]+test(?:[ \t]+(?:[\w./:@=+,%-]|'[\w./:@=+, %-]*'|"[\w./:@=+, %-]*")+)*$/;
const lineRange = String.raw`\d+(?:,\d+)?p`;
const printLines = String.raw`sed[ \t]+-n[ \t]+(?:'${lineRange}'|"${lineRange}"|${lineRange})`;
const filePath = String.raw`[\w./][\w./-]*`;
const fileRead = new RegExp(
  String.raw`^(?:${printLines}[ \t]+${filePath}|nl[ \t]+-ba[ \t]+${filePath}(?:[ \t]*\|[ \t]*${printLines})?)$`,
);

export function commandKind(input: string): 'test' | 'file_search' | 'command' {
  const raw = input.trim();
  const shell = /^(?:\/bin\/)?(?:bash|zsh|sh)\s+-lc\s+/.exec(raw);
  const body = raw.slice(shell?.[0].length ?? 0);
  const quote = body[0];
  let command = shell && (quote === '"' || quote === "'") && body.endsWith(quote)
    ? body.slice(1, -1).trim()
    : body;
  if (
    /^(?:(?:npm|pnpm|yarn|bun|vp|cargo|go|bazel|deno) (?:run )?test|(?:npx |pnpm exec )?(?:vitest|jest|pytest)|node --test|python3? -m pytest)(?:\s|$)/.test(
      command,
    )
  )
    return 'test';
  if (/^(?:rg|grep|find|git grep|fd)\s/.test(command)) return 'file_search';
  if (shell) {
    if (/[^\S \t]/.test(shell[0])) return 'command';
    const script = /^(?:"((?:[^"\\]|\\")*)"|'([^']*)')$/.exec(body);
    if (!script) return 'command';
    command = (script[1]?.replaceAll('\\"', '"') ?? script[2] ?? '').trim();
  }
  if (testWrapper.test(command)) return 'test';
  if (fileRead.test(command)) return 'file_search';
  return 'command';
}
