import { readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Hosts stop a hook after five seconds, and on a busy machine most of that went
// to loading modules a hook never uses. These are the only modules of the
// source tree that a hook may load, besides Node built-ins and effect. A new
// import on the hook path must be added here on purpose. hookBoundary checks the
// source, and package-standalone.ts refuses a hook bundle that holds any other.
export const captureModules = [
  'hookCapture.ts',
  'src/captureSettled.ts',
  'src/core/checkoutRoot.ts',
  'src/core/digest.ts',
  'src/core/exitStatus.ts',
  'src/core/git.ts',
  'src/core/hookProviders.ts',
  'src/core/messageText.ts',
  'src/core/providerHook.ts',
  'src/core/standaloneIdentity.ts',
  'src/core/stdinFrame.ts',
  'src/historyArchive.ts',
  'src/historyCapture.ts',
  'src/historyExport.ts',
  'src/historyFile.ts',
  'src/historyImport.ts',
  'src/hookMarkers.ts',
  'src/lcm/plan.ts',
  'src/lcm/read.ts',
  'src/lcm/standalone.ts',
  'src/lcm/standaloneConversation.ts',
  'src/standaloneHistory.ts',
];
// Without a history file a hook loads these alone, and not effect either.
export const unconfiguredHookModules = ['hook.ts', 'src/core/hookProviders.ts'];
export const hookSourceModules = [...new Set([...unconfiguredHookModules, ...captureModules])];

// A preload that writes every module URL the process resolves to TD_MODULE_LOG.
export const moduleRecorder = 'data:text/javascript;base64,' + Buffer.from(`
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const resolved = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    resolved.add(result.url);
    return result;
  },
});
process.on('exit', () => writeFileSync(process.env.TD_MODULE_LOG, JSON.stringify([...resolved])));
`).toString('base64');

// The files a recorded process loaded below `root`, relative to it with `/`
// separators, with effect's own modules collapsed to `effect`. Any file
// outside `root` is returned as its full path.
export function loadedModules(log, root) {
  const files = new Set();
  for (const url of JSON.parse(readFileSync(log, 'utf8'))) {
    if (!url.startsWith('file:')) continue;
    const path = fileURLToPath(url);
    const name = relative(root, path).split(sep).join('/');
    if (/(^|\/)node_modules\/(\.pnpm\/effect@[^/]+\/node_modules\/)?effect\//.test(name)) files.add('effect');
    else files.add(name.startsWith('../') ? path : name);
  }
  return [...files].sort();
}
