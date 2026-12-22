const testWrapper = /^(?:\.\/)?scripts\/require-exact-test\.sh[ \t]+bazel[ \t]+test(?:[ \t]+(?:[\w./:@=+,%-]|'[\w./:@=+, %-]*'|"[\w./:@=+, %-]*")+)*$/;
const lineRange = String.raw`\d+(?:,\d+)?p`;
const printLines = String.raw`sed[ \t]+-n[ \t]+(?:'${lineRange}'|"${lineRange}"|${lineRange})`;
const filePath = String.raw`[\w./][\w./-]*`;
const fileRead = new RegExp(
  String.raw`^(?:${printLines}[ \t]+${filePath}|nl[ \t]+-ba[ \t]+${filePath}(?:[ \t]*\|[ \t]*${printLines})?)$`,
);


// Agents rarely run a bare command. They change directory first, set a variable, bound the time or trim the output.
const packageManager = String.raw`(?:pnpm|npm|yarn|bun|vp)(?:[ \t]+(?:--(?:dir|filter|prefix)|-[CFw])(?:=|[ \t]+)[^\s-]\S*|[ \t]+(?:-r|-w|--silent|-s))*`;
const nodeOption = String.raw`--(?:import|require|loader|env-file|test-(?:name-pattern|reporter|reporter-destination|concurrency|timeout|shard))[ \t]+[^\s-]\S*|--\S+`;
const testRunner = new RegExp(String.raw`^(?:(?:[\w.~$/@+-]*/)?\.?bin/)?(?:${packageManager}[ \t]+(?:run[ \t]+)?test|p?npm[ \t]+t|` +
  String.raw`(?:go|bazel|deno|swift)[ \t]+test|cargo(?:[ \t]+\+\S+)?[ \t]+(?:test|nextest[ \t]+run)|` +
  String.raw`(?:npx(?:[ \t]+(?:--yes|-y|--no-install))*[ \t]+|bunx[ \t]+|uv[ \t]+run[ \t]+|${packageManager}[ \t]+(?:(?:exec|dlx)[ \t]+)?)?(?:vitest|jest|pytest|playwright[ \t]+test)|` +
  String.raw`node(?:[ \t]+(?:${nodeOption}))*[ \t]+--test|python3?[ \t]+-m[ \t]+(?:pytest|unittest))(?=[\s:]|$)`);
/** A runner asked for its version, a list or a build runs no test. */
const testless = /[ \t](?:--(?:version|help|list|listTests|list-tests|collect-only|co|fixtures|fixtures-per-test|markers|setup-plan|no-run|dry-run|init|showConfig|clearCache|nobuild)|-h)(?=[\s=]|$)|\b(?:vitest|jest)[ \t]+(?:-v|list|init|bench)(?=\s|$)|^go[ \t]+test\b.*[ \t]-(?:c|n|list)(?=[\s=]|$)|\bpytest\b.*[ \t]-V(?=\s|$)|^swift[ \t]+test[ \t]+(?:list|-l)(?=\s|$)/s;
const prefix = /^(?:(?:if|elif|while|until|do|then|else|!|\{)[ \t]+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']*)[ \t]+|(?:time|command|nohup)[ \t]+|env[ \t]+(?:-u[ \t]*\w+[ \t]+)*|timeout[ \t]+(?:-\S+[ \t]+)*[\d.]+[smh]?[ \t]+|nice[ \t]+(?:-n[ \t]*\d+[ \t]+)?)/;
const setup = /^(?:(?:cd|export|set|unset)(?:[ \t]|$)|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']*)$)/;
const lookup = /^(?:(?:rg|grep|git[ \t]+grep|find|fd|ls|cat|head|tail|nl|wc|sort|uniq|cut)(?:[ \t]|$)|sed[ \t]+-n[ \t]+(?:'[\d,$;p]+'|"[\d,$;p]+"|[\d,$p]+)(?:[ \t]|$))/;
/** Lookup programs that write, start another program or wait for more. */
const beyondLookup = /^(?:find\b.*[ \t]-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)\b|fd\b.*[ \t](?:-[A-Za-z]*[xX]|--exec)|sort\b.*[ \t](?:-o|--output)|rg\b.*[ \t]--pre\b|git[ \t]+grep\b.*[ \t](?:-O|--open-files)|uniq\b.*[ \t][^\s-]\S*[ \t]+[^\s-]|tail\b.*[ \t](?:-\w*[fF]|--follow))/s;

/** Ends the script. Without a program, `exec` only redirects. */
const leave = /^(?:(?:exit|return)(?=\s|$)|exec[ \t]+\S)/;
function withoutPrefix(command: string) {
  for (let match = prefix.exec(command); match; match = prefix.exec(command)) command = command.slice(match[0].length);
  return command;
}

/** `certain` is false where the script may skip the command, such as after `||`, in a branch or once an earlier command fails. */
type SimpleCommand = { text: string; writes: boolean; certain: boolean };
const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/;
const blockWord = /^(if|elif|then|else|fi|while|until|for|do|done|case|esac|function|\{|\})(?=\s|$)[ \t]*/;
const opening: Readonly<Record<string, string>> = { while: 'loop', until: 'loop', for: 'loop', function: '{' };
const closing: Readonly<Record<string, string>> = { fi: 'if', done: 'loop', esac: 'case', '}': '{' };

/**
 * The simple commands of a script. `whole` is false once anything in it ran out of sight, such as a
 * substitution or a heredoc fed to another program. Syntax this cannot follow ends the list.
 */
function simpleCommands(script: string): { parts: SimpleCommand[]; whole: boolean } {
  const parts: SimpleCommand[] = [], bodies: { word: string; tabs: boolean }[] = [];
  const blocks: { kind: string; skippable: boolean; each?: boolean; guard?: boolean; left?: boolean }[] = [];
  let text = '', writes = false, quote = '', whole = true, after = '', piped = false;
  // `ready` holds while only setup has run since the last point that a failure cannot skip past. `left` follows a possible exit.
  let ready = true, left = false;
  const guarded = () => after === '||' && ready;
  const skippable = () => after === '||' || (after === '&&' && !ready) || left ||
    blocks.some(block => block.skippable);
  const close = (kind: string) => {
    if (blocks.at(-1)?.kind !== kind) return;
    const block = blocks.pop()!;
    // An exit leaves only its own subshell.
    if (kind === '(') left = !!block.left;
  };
  function enter(command: string) {
    for (let match = blockWord.exec(command); match; match = blockWord.exec(command)) {
      const word = match[1]!, block = blocks.at(-1);
      command = command.slice(match[0].length);
      if (closing[word]) close(closing[word]);
      else if (word === 'then' || word === 'else' || word === 'elif') { if (block) block.skippable = true; }
      else if (word === 'do') { if (block && !block.each) block.skippable = true; }
      else blocks.push({ kind: opening[word] ?? word, each: word === 'for', guard: guarded(),
        skippable: word === 'case' || word === 'function' || skippable() });
    }
  }
  function end() {
    const command = text.trim();
    if (command) {
      enter(command);
      parts.push({ text: command, writes, certain: piped ? !!parts.at(-1)?.certain : !skippable() });
      const bare = withoutPrefix(command);
      // `cd a || exit` stops only where `cd a && …` would.
      if (leave.test(bare) && !guarded() && !blocks.some(block => block.guard)) left = true;
      if (!setup.test(bare) || command.startsWith('!')) ready = false;
    }
    text = '';
    writes = piped = false;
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
    } else if (c === '#' && (!text || /\s/.test(text.at(-1)!))) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (c === '(' || c === ')') {
      // A subshell holds commands of its own. A function or an array holds something else.
      if (c === '(' && !/^\s*(?:(?:if|elif|while|until|do|then|else|!|\{)\s+)*$/.test(text)) return { parts, whole: false };
      end();
      if (c === '(') {
        blocks.push({ kind: '(', skippable: skippable(), guard: guarded(), left });
        ready = true;
      } else close('(');
      after = '';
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
      const continued = c === '\n' && !text.trim();
      end();
      if ((c === '|' || c === '&') && next === c) {
        after = c + c;
        i++;
      } else if (c === '|') piped = true;
      else if (!continued) {
        after = '';
        ready = true;
      }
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
  for (const { text, writes, certain } of parts) {
    const command = withoutPrefix(text);
    if (certain && testRunner.test(command) && !testless.test(command)) return 'test';
    if (setup.test(command)) continue;
    if (lookup.test(command) && !writes && !beyondLookup.test(command)) looks = true;
    else other = true;
  }
  return looks && !other ? 'file_search' : undefined;
}

export function commandKind(input: string): 'test' | 'file_search' | 'command' {
  let command = input.trim();
  const shell = /^(?:\/bin\/)?(?:bash|zsh|sh)[ \t]+-l?c[ \t]+/.exec(command);
  if (shell) {
    const script = /^(?:"((?:[^"\\]|\\[^])*)"|'((?:[^']|'"'"')*)')$/.exec(command.slice(shell[0].length));
    if (!script) return 'command';
    command = (script[1]?.replace(/\\(["\\$`])/g, '$1') ?? script[2]!.replaceAll(`'"'"'`, "'")).trim();
  }
  if (testWrapper.test(command)) return 'test';
  if (fileRead.test(command)) return 'file_search';
  return scriptKind(command) ?? 'command';
}
