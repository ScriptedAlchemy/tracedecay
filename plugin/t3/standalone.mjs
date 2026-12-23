#!/usr/bin/env node
// The `tracedecay` command and the package's module entry. Hosts start a hook
// for every provider event and stop it after five seconds, so a hook loads
// hook.mjs alone. Every other command, and every import, loads application.mjs.
const args = process.argv.slice(2);
const hookFlag = argument => argument === '--hook' || argument.startsWith('--hook=');
const hook = import.meta.main && args.some(hookFlag) ? await import(/* webpackIgnore: true */ './hook.mjs') : undefined;
const hooked = hook !== undefined && await hook.runHookCommand(args);
const application = hooked ? undefined : await import(/* webpackIgnore: true */ './application.mjs');

export const {
  adoptHistory, checkoutSessions, createClient, openStandaloneQueries, runCommand, standalone, standaloneAutomation, standaloneConversation,
  standaloneDecisions,
} = application ?? {};

if (import.meta.main && !hooked) await runCommand();
