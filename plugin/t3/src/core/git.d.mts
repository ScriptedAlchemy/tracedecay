import type * as Effect from 'effect/Effect';

export function windowsGit(): string;

export function captureProcess(executable: string, args: ReadonlyArray<string>, options: {
  cwd: string; env: Record<string, string | undefined>; input?: string; timeoutMs: number; maxBuffer: number;
}): Effect.Effect<string, unknown>;

// Runs Git without system or global configuration, optional locks or the
// filesystem monitor. Resolves with stdout; rejects on failure or abort.
export function runGit(cwd: string, args: ReadonlyArray<string>, options?: {
  signal?: AbortSignal; patterns?: ReadonlyArray<string>; timeoutMs?: number;
}): Promise<string>;
