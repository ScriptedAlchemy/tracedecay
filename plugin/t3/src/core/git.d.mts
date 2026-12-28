import type * as Effect from 'effect/Effect';

export function windowsGit(): string;
export function macosGit(developerDirectory?: string): string;

type ProcessError = Error & { code?: number | string; stdout?: string; stderr?: string };

export function captureProcess(executable: string, args: ReadonlyArray<string>, options: {
  cwd: string; env?: Record<string, string | undefined>; input?: string | Buffer; timeoutMs: number; maxBuffer: number;
  requireUtf8?: boolean | undefined;
}): Effect.Effect<string, ProcessError>;

export function git(cwd: string, args: ReadonlyArray<string>, options?: {
  patterns?: ReadonlyArray<string>; timeoutMs?: number; maxBuffer?: number; requireUtf8?: boolean;
}): Effect.Effect<string, ProcessError>;

export function worktreeList(cwd: string): Effect.Effect<string, ProcessError>;

export function gitLines(stdout: string): string[];

// Runs Git without system or global configuration, optional locks or the
// filesystem monitor. Resolves with stdout; rejects on failure or abort.
export function runGit(cwd: string, args: ReadonlyArray<string>, options?: {
  signal?: AbortSignal; patterns?: ReadonlyArray<string>; timeoutMs?: number;
}): Promise<string>;
