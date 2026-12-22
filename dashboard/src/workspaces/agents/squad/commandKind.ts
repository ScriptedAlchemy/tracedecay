const testWrapper = /^(?:\.\/)?scripts\/require-exact-test\.sh[ \t]+bazel[ \t]+test(?:[ \t]+(?:[\w./:@=+,%-]|'[\w./:@=+, %-]*'|"[\w./:@=+, %-]*")+)*$/;
const lineRange = String.raw`\d+(?:,\d+)?p`;
const printLines = String.raw`sed[ \t]+-n[ \t]+(?:'${lineRange}'|"${lineRange}"|${lineRange})`;
const filePath = String.raw`[\w./][\w./-]*`;
const fileRead = new RegExp(
  String.raw`^(?:${printLines}[ \t]+${filePath}|nl[ \t]+-ba[ \t]+${filePath}(?:[ \t]*\|[ \t]*${printLines})?)$`,
);


// Agents rarely run a bare command. They change directory first, set a variable, bound the time or trim the output.
const packageManager = String.raw`(?:pnpm|npm|yarn|bun|vp)(?:[ \t]+(?:--(?:dir|filter|prefix)|-[CFw])(?:=|[ \t]+)[^\s-]\S*|[ \t]+(?:-r|-w|--silent|-s))*`;
const testRunner = new RegExp(String.raw`^(?:${packageManager}[ \t]+(?:run[ \t]+)?test|(?:cargo|go|bazel|deno)[ \t]+test|` +
  String.raw`(?:npx[ \t]+|${packageManager}[ \t]+(?:exec|dlx)[ \t]+)?(?:vitest|jest|pytest|playwright[ \t]+test)|` +
  String.raw`node(?:[ \t]+--\S+)*[ \t]+--test|python3?[ \t]+-m[ \t]+pytest)(?=[\s:]|$)`);
const prefix = /^(?:(?:do|then|else|!|\{)[ \t]+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']*)[ \t]+|(?:time|command)[ \t]+|env[ \t]+(?=\w+=)|timeout[ \t]+(?:-\S+[ \t]+)*[\d.]+[smh]?[ \t]+|nice[ \t]+(?:-n[ \t]*\d+[ \t]+)?)/;
const setup = /^(?:(?:cd|export|set|unset|sleep)(?:[ \t]|$)|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']*)$)/;
const lookup = /^(?:(?:rg|grep|git[ \t]+grep|find|fd|ls|cat|head|tail|nl|wc|sort|uniq|cut)(?:[ \t]|$)|sed[ \t]+-n[ \t]+(?:'[\d,$;p]+'|"[\d,$;p]+"|[\d,$p]+)(?:[ \t]|$))/;
const lookupWrites = /^(?:find\b.*[ \t]-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)\b|fd\b.*[ \t](?:-x|-X|--exec\S*)|sort\b.*[ \t](?:-o|--output)|rg\b.*[ \t]--pre\b)/s;

type SimpleCommand = { text: string; writes: boolean };
const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/;

/**
 * The simple commands of a script. `whole` is false once anything in it ran out of sight, such as a
 * substitution or a heredoc fed to another program. Syntax this cannot follow ends the list.
 */
function simpleCommands(script: string): { parts: SimpleCommand[]; whole: boolean } {
  const parts: SimpleCommand[] = [], bodies: { word: string; tabs: boolean }[] = [];
  let text = '', writes = false, quote = '', whole = true;
  function end() {
    if (text.trim()) parts.push({ text: text.trim(), writes });
    text = '';
    writes = false;
  }
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!, next = script[i + 1] ?? '';
    if (quote !== "'" && (c === '`' || (c === '$' && next === '('))) {
      let depth = 0, close = i + 1;
      if (c === '`') close = script.indexOf('`', close);
      else for (; close < script.length; close++) {
        if (script[close] === '(') depth++;
        else if (script[close] === ')' && --depth === 0) break;
      }
      if (close < 0 || close >= script.length) return { parts, whole: false };
      whole = false;
      text += '$';
      i = close;
    } else if (c === '\\' && quote !== "'") {
      text += next === '\n' && !quote ? ' ' : c + next;
      i++;
    } else if (quote) {
      if (c === quote) quote = '';
      text += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      text += c;
    } else if (c === '#' && !text.trim()) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (c === '(' || c === ')') {
      // A subshell holds commands of its own. A function or an array holds something else.
      if (c === '(' && text.trim()) return { parts, whole: false };
      end();
    } else if (c === '<' && next === '<' && script[i + 2] !== '<') {
      const opening = heredoc.exec(script.slice(i));
      if (!opening) return { parts, whole: false };
      bodies.push({ word: opening[2] ?? opening[3] ?? opening[4]!, tabs: opening[1] === '-' });
      whole = false;
      i += opening[0].length - 1;
    } else if (c === '<' && next === '(') return { parts, whole: false };
    else if (c === '>' || (c === '&' && next === '>')) {
      const target = /^&?>{1,2}\|?[ \t]*(&\d|&-|[^\s;|&()]+)/.exec(script.slice(i));
      if (!target) return { parts, whole: false };
      if (!/^&|^\/dev\/null$/.test(target[1]!)) writes = true;
      text = text.replace(/(^|\s)\d$/, '$1');
      i += target[0].length - 1;
    } else if (c === ';' || c === '\n' || c === '|' || c === '&') {
      end();
      if ((c === '|' || c === '&') && next === c) i++;
      // The bodies of this line's heredocs are data, whatever they say.
      if (c === '\n') for (const { word, tabs } of bodies.splice(0)) {
        for (;;) {
          const stop = script.indexOf('\n', i + 1), line = script.slice(i + 1, stop < 0 ? undefined : stop);
          if (stop < 0) return { parts, whole: false };
          i = stop;
          if ((tabs ? line.replace(/^\t+/, '') : line) === word) break;
        }
      }
    } else text += c;
  }
  if (quote || bodies.length) return { parts, whole: false };
  end();
  return { parts, whole };
}

function scriptKind(script: string) {
  const { parts, whole } = simpleCommands(script);
  let looks = false, other = !whole;
  for (const { text, writes } of parts) {
    let command = text;
    for (let match = prefix.exec(command); match; match = prefix.exec(command)) command = command.slice(match[0].length);
    if (testRunner.test(command)) return 'test';
    if (setup.test(command)) continue;
    if (lookup.test(command) && !writes && !lookupWrites.test(command)) looks = true;
    else other = true;
  }
  return looks && !other ? 'file_search' : undefined;
}

export function commandKind(input: string): 'test' | 'file_search' | 'command' {
  const raw = input.trim();
  const shell = /^(?:\/bin\/)?(?:bash|zsh|sh)\s+-lc\s+/.exec(raw);
  const body = raw.slice(shell?.[0].length ?? 0);
  const quote = body[0];
  let command = shell && (quote === '"' || quote === "'") && body.endsWith(quote)
    ? body.slice(1, -1).trim()
    : body;
  if (shell) {
    if (/[^\S \t]/.test(shell[0])) return 'command';
    const script = /^(?:"((?:[^"\\]|\\")*)"|'([^']*)')$/.exec(body);
    if (!script) return 'command';
    command = (script[1]?.replaceAll('\\"', '"') ?? script[2] ?? '').trim();
  }
  if (testWrapper.test(command)) return 'test';
  if (fileRead.test(command)) return 'file_search';
  return scriptKind(command) ?? 'command';
}
