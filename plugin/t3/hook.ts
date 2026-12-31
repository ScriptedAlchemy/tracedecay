// The command hosts start for each provider event:
//   tracedecay <checkout> --hook <provider> [--history <file>] < event.json
// Hosts stop a hook after five seconds. On a busy machine most of that time
// went to loading modules a hook never uses, so standalone.ts and the npm
// launcher load this module alone for a hook, and it loads hookCapture.ts only
// when there is a history to write. test/hookModules.mjs lists the modules
// each case may load.
import { finished } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import type { CliStreams } from './src/core/exitStatus.ts';
import { hookProviders, explainsRecovery } from './src/core/hookProviders.ts';

export type HookInvocation = { readonly root: string; readonly history: string | undefined; readonly provider: string };

// The arguments of a well-formed hook invocation, or undefined. Anything else,
// including a malformed hook invocation, takes the full command path, which
// reports usage errors. Its option table gives --hook and --history the same
// types, so both parse these arguments alike.
export function hookInvocation(args: string[]): HookInvocation | undefined {
  const parse = () => parseArgs({
    args, allowPositionals: true, tokens: true,
    options: { hook: { type: 'string' }, history: { type: 'string' } },
  });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    return undefined;
  }
  const { positionals, values, tokens } = parsed, [root] = positionals;
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (values.hook === undefined || root === undefined || positionals.length !== 1 || new Set(flags).size !== flags.length ||
      values.history === '' || values.history === ':memory:') return undefined;
  return { root, history: values.history, provider: values.hook };
}

// Host plugins start a hook for every event as soon as they are installed. Until
// someone sets a history file there is nothing to record, whatever the event says.
async function unconfigured(provider: string, { stderr }: CliStreams) {
  // Read the event to its end so that the host can finish writing it. It is not
  // used, so an event that cannot be read has the same answer.
  await finished(process.stdin.resume()).catch(() => {});
  stderr.write(JSON.stringify({ state: 'denied', ...(explainsRecovery(provider) && { diagnostic: {
    recovery: 'To record events, set TRACEDECAY_HOOK_HISTORY to an absolute private file outside the checkout.',
  } }) }) + '\n');
  return 1;
}

export async function runHook({ root, history, provider }: HookInvocation, streams: CliStreams) {
  const file = history ?? process.env.TRACEDECAY_HOOK_HISTORY;
  if (!file && hookProviders.some(name => name === provider)) return unconfigured(provider, streams);
  const { runCapture } = await import('./hookCapture.ts');
  return runCapture({ root, file, provider, receipt: history !== undefined }, streams);
}

// Runs a hook invocation and sets the exit status. Returns false for any other
// command, which the caller then runs in full.
export async function runHookCommand(args: string[]) {
  const invocation = hookInvocation(args);
  if (!invocation) return false;
  const code = await runHook(invocation, { stdout: process.stdout, stderr: process.stderr });
  // As in application.ts: after a second signal, do not wait for a stuck finalizer.
  if (code >= 128) process.exit(code);
  process.exitCode = code;
  return true;
}
