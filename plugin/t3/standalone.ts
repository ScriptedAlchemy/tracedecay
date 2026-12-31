#!/usr/bin/env node
// The `tracedecay` command and the package's module entry. Hosts start a hook
// for every provider event and stop it after five seconds, so a hook loads
// hook.ts alone. Every other command, and every import, loads application.ts.
const args = process.argv.slice(2);
const hookFlag = (argument: string) => argument === '--hook' || argument.startsWith('--hook=');
const hook = import.meta.main && args.some(hookFlag) ? await import('./hook.ts') : undefined;
const hooked = hook !== undefined && await hook.runHookCommand(args);
const application = hooked ? undefined : await import('./application.ts');

export const {
  checkoutSessions, createClient, openStandaloneQueries, runCommand, standalone, standaloneAutomation, standaloneConversation,
  standaloneDecisions,
} = application ?? {};

if (import.meta.main && application) await application.runCommand();
