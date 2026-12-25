// The hosts whose events a hook accepts. hook.mjs reads this before it loads
// anything else, so this module imports nothing.
export const hookProviders = ['claude', 'codex', 'cursor', 'kiro', 'kimi_code', 'droid', 'pi', 'opencode'] as const;
export type HookProvider = typeof hookProviders[number];

// Refusals to these hosts carry recovery instructions beside the state.
export const explainsRecovery = (provider: string) => provider === 'codex' || provider === 'pi';
