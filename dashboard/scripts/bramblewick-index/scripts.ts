import { createHash } from 'node:crypto';
import type { Program, SourceFile } from '../../src/workspaces/agents/squad/village/program.ts';
import { sourceGap } from './repository.ts';

/** A file to read, or why it was not read. */
export type ScriptEntry = {
  readonly path: string; readonly text?: string | undefined; readonly digest?: string | undefined;
  readonly status?: SourceFile['status'] | undefined; readonly limitation?: string | undefined;
};
/** What the rooms of scripts ask of the native engine. */
export type ScriptEngine = {
  program(files: { path: string; source: string }[], entry?: string, names?: boolean): Promise<string[]>;
};

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * What the engine finds in JavaScript and TypeScript files that it reads
 * together. A file that it is not asked about stays in the list with the reason.
 */
export async function scriptProgram(engine: ScriptEngine, entries: readonly ScriptEntry[],
  { engineRevision, revision = null, dirty = null, limitations = [], entryPath, names }: {
    readonly engineRevision: string; readonly revision?: string | null | undefined; readonly dirty?: boolean | null | undefined;
    readonly limitations?: readonly string[] | undefined;
    /** Read only this file and its relative imports. */
    readonly entryPath?: string | undefined;
    /** Leave the blocks out of the definitions. */
    readonly names?: boolean | undefined;
  }): Promise<Program> {
  const files: SourceFile[] = [], sources: { path: string; source: string }[] = [];
  for (const { path, text, digest: known, status, limitation: given } of entries) {
    const limitation = given ?? sourceGap(path) ?? (typeof text === 'string' ? undefined : 'Source text is unavailable.');
    if (!limitation) sources.push({ path, source: text! });
    else if (!entryPath || path === entryPath) files.push({ path, digest: typeof text === 'string' ? digest(text) : known ?? digest(''),
      status: status ?? 'unsupported', definitions: [], limitations: [limitation], diagnostics: [] });
  }
  if (!entryPath || sources.some(({ path }) => path === entryPath)) {
    for (const file of await engine.program(sources, entryPath, names)) files.push(JSON.parse(file));
  }
  return {
    format: 'bramblewick.program/1', revision, dirty, analyzer: 'TraceDecay ' + engineRevision,
    configuration: 'JavaScript and TypeScript syntax with names bound across the files that were read together. ' +
      'Relative imports resolve as in Node. Repository configuration, packages, ambient libraries, and plugins are excluded.',
    files: files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path)),
    limitations: [
      'Syntax, symbol bindings, and possible control-flow paths only. Runtime values, execution, traces, and coverage are absent.',
      'Calls and constructors with a local exception handler or finalizer have possible throw paths. Other implicit exceptions, callback invocation, side effects, and runtime overrides are unknown.',
      'A hook or state holder is recognized by the module it is imported from. A custom hook must also resolve to a body that reaches one. Holders behind other packages stay ordinary external calls.',
      'Operation IDs include the definition, kind, source text, binding and occurrence. Identical sites can change ordinal when added or removed.',
      'Definition IDs use lexical ownership, names, and source paths. An ordinal distinguishes declarations with the same anchor.',
      ...limitations,
    ],
  };
}
