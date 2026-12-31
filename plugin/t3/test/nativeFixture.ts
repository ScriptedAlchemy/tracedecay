import { createRequire } from 'node:module';
import type { CodeEngine } from '../src/core/codeEngines.ts';
import type { Analysis } from '../src/core/impact.ts';
import type { ProjectCodeQueryResult } from '../src/core/projectCode.ts';

type Sample = { path: string; source: string; pathRank?: number };
type IndexReceipt = Awaited<ReturnType<CodeEngine['index']>> & { generation: number };
type Impact = Extract<typeof Analysis.Type, { state: 'ready' }>;

export interface NativeEngine extends CodeEngine {
  index(...args: Parameters<CodeEngine['index']>): Promise<IndexReceipt>;
  facts(resolveImports?: boolean): Promise<unknown>;
  places(path?: string, containing?: string): Promise<unknown>;
  selectProjectCodeV1(operation: string, limit: number, depth: number, path?: string, name?: string, filter?: {
    line?: number;
    member?: boolean;
    ranges?: { start: number; end: number }[];
    to?: { path?: string; name: string; line?: number };
  }): Promise<unknown>;
  program(files: Sample[], entry?: string, names?: boolean): Promise<string[]>;
  shapes(files: Sample[]): Promise<string[]>;
  impact(path: string): Promise<Pick<Impact, 'symbols'> & { generation: number }>;
}

const require = createRequire(import.meta.url);

export function loadNativeEngine(addon: string) {
  const binding: { CodeEngine: new (projectId: string, worktreeId: string) => NativeEngine } = require(addon);
  return binding.CodeEngine;
}

export type ProjectCodeAnswer = typeof ProjectCodeQueryResult.Type;
