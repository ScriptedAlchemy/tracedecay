import { z } from 'zod';
import type { CheckoutAddress, ProjectWork } from '../model.ts';
import type { ChangeBoard } from './changeBoard.ts';
import type { CivicView } from './civicInterior.ts';

const line = z.int().positive();
const text = z.string().min(1);
const path = text.refine(value => !/[\\:\x00-\x1f]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
const operation = z.object({
  id: text, line, endLine: line, text,
  kind: z.enum(['input', 'operation', 'branch', 'loop', 'call', 'read', 'write', 'await', 'return', 'throw', 'closure', 'unknown']),
  reference: z.enum(['local', 'captured', 'member', 'module', 'unknown']).optional(),
  externalModule: text.optional(),
  // What the operation holds or starts, when its import or syntax proves it.
  role: z.enum(['state', 'ref', 'effect', 'context', 'memo', 'custom', 'lock', 'channel', 'task', 'deferred']).optional(),
  // When a hook runs again: its listed values, on every pass, or by a list the analyzer cannot read.
  dependencies: z.union([z.array(text), z.enum(['always', 'dynamic'])]).optional(),
  target: text.optional(), binding: z.enum(['resolved', 'candidate', 'unresolved']).optional(),
});
const block = z.object({
  id: text,
  operations: z.array(operation),
  exits: z.array(z.object({ to: text, kind: z.enum(['next', 'true', 'false', 'repeat', 'resolve', 'reject', 'throw', 'return', 'unknown']) })),
});
const definition = z.object({
  id: text, name: text, owner: z.string(), kind: text, line, endLine: line,
  visibility: z.enum(['public', 'protected', 'private']).optional(), ownerExported: z.boolean().optional(),
  exported: z.boolean(), blocks: z.array(block), limitations: z.array(text),
});
const file = z.object({
  path, digest: text, status: z.enum(['analyzed', 'unsupported', 'failed', 'partial']),
  definitions: z.array(definition), limitations: z.array(text),
  // Present when only the file's details were checked.
  read: z.literal(false).optional(),
  nativeCalls: z.array(z.object({
    source: text, target: text, line: line.optional(),
    authority: z.enum(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved']),
  })).max(200).optional(),
  diagnostics: z.array(z.object({ line, message: text, source: text })),
});
export const programSchema = z.object({
  format: z.literal('bramblewick.program/1'), revision: text.nullable(), dirty: z.boolean().nullable(),
  analyzer: text, configuration: text, files: z.array(file), limitations: z.array(text),
});
export type Program = z.infer<typeof programSchema>;
export type SourceFile = z.infer<typeof file>;
export type Definition = z.infer<typeof definition>;
export type Block = z.infer<typeof block>;
export type Operation = z.infer<typeof operation>;

// A verified source directory can name rooms without supplying control flow.
export type FileView = {
  file: Pick<SourceFile, 'path' | 'digest' | 'nativeCalls'>;
  definitions: readonly (Pick<Definition, 'id' | 'name' | 'kind' | 'line'> & { owner?: string; blocks?: Block[] })[];
  /** The change pinned up in place of the rooms. */
  board?: ChangeBoard;
};
// A non-file building furnishes the same house shell from its civic plan.
export type InteriorView = RoomView | FileView | CivicView;

export type RoomView = {
  digest?: string | undefined;
  path?: string | undefined;
  definition: Definition;
  block: number;
  operation: number;
  observed?: ReadonlySet<string> | undefined;
  probes?: ReadonlySet<string> | undefined;
  distance: number;
};

export async function readProgram(blob: Blob, signal: AbortSignal): Promise<Program> {
  const whole = async () => programSchema.parse(JSON.parse(await blob.text()));
  if (blob.size < 1024 * 1024) return whole();
  const reader = blob.stream().pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  let program: Program | undefined;
  let buffer = '', closed = false, last = performance.now();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split('\n');
      buffer = lines.pop()!;
      if (!program && !lines.length) return whole();
      for (const line of lines) {
        if (!program) {
          if (!line.endsWith(',"files":[')) return whole();
          program = programSchema.parse(JSON.parse(line + ']}'));
        } else if (closed) {
          if (line.trim()) throw new Error('Unexpected text after program');
        } else if (line === ']}') {
          closed = true;
        } else {
          const first = !program.files.length;
          if (first === line.startsWith(',')) throw new Error('Invalid file separator');
          const file = JSON.parse(first ? line : line.slice(1));
          program.files.push(programSchema.shape.files.element.parse(file));
        }
        if (performance.now() - last > 18) {
          await new Promise(resolve => setTimeout(resolve, 0));
          signal.throwIfAborted();
          last = performance.now();
        }
      }
    }
    if (!program || !closed || buffer.trim()) throw new Error('Incomplete program');
    return program;
  } finally {
    await reader.cancel();
  }
}

export function directoryFor(program: Program, generation?: string) {
  const files = new Map<string, SourceFile>();
  const definitions = new Map<string, { definition: Definition; file: SourceFile }>();
  const coverage = { withOperations: 0, operations: 0, resolved: 0, candidates: 0, unresolved: 0 };
  const callers = new Map<string, { id: string; block: number; operation: number }[]>();
  for (const file of program.files) {
    if (files.has(file.path)) throw new Error('Duplicate source path.');
    files.set(file.path, file);
    for (const definition of file.definitions) {
      if (definitions.has(definition.id)) throw new Error('Duplicate symbol address.');
      definitions.set(definition.id, { definition, file });
      const blocks = new Set(definition.blocks.map(b => b.id));
      const operations = new Set<string>();
      if (blocks.size !== definition.blocks.length) throw new Error('Ambiguous block address.');
      definition.blocks.forEach((block, index) => {
        if (block.exits.some(exit => !blocks.has(exit.to))) throw new Error('Unknown block destination.');
        block.operations.forEach((op, i) => {
          if (operations.has(op.id)) throw new Error('Ambiguous operation address.');
          operations.add(op.id);
          if (op.kind !== 'call') return;
          if (!op.target || op.binding !== 'resolved') {
            if (op.target && op.binding === 'candidate') coverage.candidates++;
            else coverage.unresolved++;
            return;
          }
          coverage.resolved++;
          const sites = callers.get(op.target) ?? [];
          sites.push({ id: definition.id, block: index, operation: i });
          callers.set(op.target, sites);
        });
      });
      if (operations.size) coverage.withOperations++;
      coverage.operations += operations.size;
    }
    for (const link of file.nativeCalls ?? []) {
      const from = definitions.get(link.source), to = definitions.get(link.target);
      if (from?.file !== file || to?.file !== file ||
          (link.line !== undefined && (link.line < from.definition.line || link.line > from.definition.endLine)))
        throw new Error('Unverified native call address.');
    }
  }
  return { program, files, definitions, callers, generation, coverage };
}

const programBytes = 8 * 1024 * 1024;
const refusals = {
  stale: 'The checkout changed. Refresh the directory and try again.',
  'invalid-input': 'Check the requested file and line range.',
  limit: 'This file exceeds the size limit.',
  internal: 'TraceDecay failed while checking this file. Report the failure.',
  timeout: 'Checking this file took too long. Try again.',
  'engine-timeout': 'Checking this file took too long. Try again.',
  missing: 'This file is no longer in the checkout.',
  unreadable: 'This file could not be read. Check its permissions.',
};

async function inflateProgram(blob: Blob, signal: AbortSignal) {
  const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return new Blob(chunks).arrayBuffer();
      size += value.byteLength;
      if (size > programBytes) throw new Error('File index exceeds the size limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

/** The file no longer has the contents or revision that were asked for. */
export class ChangedPlaceError extends Error {
  override name = 'ChangedPlaceError';
}

export async function readPlace(
  read: NonNullable<ProjectWork['readPlaces']>, address: CheckoutAddress & { path: string; digest?: string },
  signal: AbortSignal,
) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let generation: string | undefined, gzip: boolean | undefined;
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await read(generation ? { ...address, generation, offset } : address, signal);
    signal.throwIfAborted();
    if (page.state === 'stale') throw new ChangedPlaceError('The checkout changed. Refresh the directory and choose the symbol again.');
    if (page.state === 'unavailable' && page.cause) throw new Error(refusals[page.cause]);
    if (page.state !== 'page' || page.checkoutId !== address.checkoutId || page.head !== address.head ||
        page.offset !== offset || (generation && (page.generation !== generation || page.gzip !== gzip)))
      throw new Error('The file could not be verified in this checkout.');
    generation = page.generation;
    gzip = page.gzip;
    const bytes = Uint8Array.from(atob(page.data), c => c.charCodeAt(0));
    offset += bytes.length;
    if (!bytes.length || bytes.length > 42000 || offset > programBytes ||
        (page.next !== null && (page.next !== offset || bytes.length !== 42000)))
      throw new Error('Incomplete file index.');
    chunks.push(bytes);
    if (page.next === null) break;
  }
  const blob = new Blob(chunks);
  const bytes = await (gzip ? inflateProgram(blob, signal) : blob.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== generation)
    throw new Error('File index changed during delivery.');
  signal.throwIfAborted();
  const program = programSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  const index = directoryFor(program, generation);
  const file = index.files.get(address.path);
  if (!file || program.revision !== address.head || (address.digest && file.digest !== address.digest))
    throw new ChangedPlaceError('The symbol has changed since the search. Search again.');
  return index;
}
