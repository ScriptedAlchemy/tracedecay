import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import type { SourceLookupResult } from './codeSource.ts';
import { deadlineState } from './deadline.ts';
import type { EvidenceCheck } from './evidenceFreshness.ts';
import { codePath } from './path.ts';
import type { ProjectCodeQueryResult } from './projectCode.ts';
import { maxRangeBytes } from './sourceRange.ts';
import type { SourceRange } from './sourceRange.ts';
import { standaloneCommand } from './standaloneServerInfo.ts';

// Editor requests use the standalone queries with UTF-16 positions and one
// immutable editor snapshot for both native evidence and source text.

export const LspErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  ServerNotInitialized: -32002,
  RequestFailed: -32803,
  ContentModified: -32801,
  RequestCancelled: -32800,
} as const;

export class LspResponseError extends Data.TaggedError('LspResponseError')<{
  code: number;
  message: string;
  data?: unknown;
}> {}

type Answer = typeof ProjectCodeQueryResult.Type;
type CodeSymbol = Answer['nodes'][number];
type Edge = Answer['edges'][number];
type StaleAnswer = Extract<EvidenceCheck, { state: 'stale' }>;

// The standalone reader methods: projectCode with its evidence check, symbol
// source lookup and the read-policy-checked line window.
export type LspQueries = {
  readonly projectCode: (input: unknown) => Effect.Effect<Answer | StaleAnswer, unknown>;
  readonly source: (input: unknown) => Effect.Effect<typeof SourceLookupResult.Type, unknown>;
  readonly sourceRange: (input: unknown) => Effect.Effect<SourceRange, unknown>;
};

// Borrows the reader for this editor snapshot inside the request's deadline.
export type WithQueries = <A, E>(
  stage: string,
  use: (queries: LspQueries) => Effect.Effect<A, E>,
  scope: EditorQueryScope,
) => Effect.Effect<A, unknown>;

// The checkout's canonical root and the spellings an editor may use for it.
// Answers use `outputBase`, the spelling the client named at initialize.
export type CheckoutPaths = { readonly root: string; readonly bases: readonly string[]; readonly outputBase: string };
type LspCheckout = CheckoutPaths & { readonly checkoutId: string };

type OpenRevision = { readonly uri: string; readonly version: number };
type CurrentDocument = OpenRevision & {
  readonly state: 'current'; readonly size: number; readonly text: string; readonly digest: string;
};
export type OpenDocument = CurrentDocument | (OpenRevision & { readonly state: 'unsynchronized' });
export type DocumentView = {
  readonly documents: ReadonlyMap<string, OpenDocument>;
  // A lost notification may have changed any buffer, including an open one.
  readonly desynchronized: boolean;
};
export type EditorQueryScope = {
  readonly checkoutId: string;
  readonly documents: ReadonlyMap<string, CurrentDocument>;
};

const maxCandidates = 8;
const maxHoverBytes = 8192;
const queryLimit = 200;
const validPath = Schema.is(codePath);

const failed = (message: string, data?: unknown) =>
  new LspResponseError({ code: LspErrorCode.RequestFailed, message, data });
const modified = (data: Record<string, unknown>) =>
  new LspResponseError({ code: LspErrorCode.ContentModified, message: 'Content modified', data });

export function documentPath(checkout: CheckoutPaths, uri: string): string | null {
  let absolute: string;
  try {
    absolute = fileURLToPath(uri);
  } catch {
    return null;
  }
  for (const base of checkout.bases) {
    if (!absolute.startsWith(base + sep)) continue;
    const relative = absolute.slice(base.length + 1).split(sep).join('/');
    return validPath(relative) ? relative : null;
  }
  return null;
}

export const documentUri = (checkout: CheckoutPaths, path: string) =>
  pathToFileURL(join(checkout.outputBase, ...path.split('/'))).href;

const identifierPart = /[\p{ID_Continue}$\u200c\u200d]/u;
const isIdentifier = (character: string | undefined) => character !== undefined && identifierPart.test(character);
const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

function characterBefore(text: string, index: number) {
  if (index >= 2 && isLow(text.charCodeAt(index - 1)) && isHigh(text.charCodeAt(index - 2))) return text.slice(index - 2, index);
  return index >= 1 ? text[index - 1] : undefined;
}

function characterAt(text: string, index: number) {
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

const editorText = (line: number, text: string) => line === 1 ? text.replace(/^\uFEFF/, '') : text;

// The identifier touching a UTF-16 offset in one line, or null. An offset past
// the line end means the end of the line, as LSP specifies.
export function wordAt(lineText: string, character: number, truncated: boolean) {
  const text = lineText.replace(/\r?\n$/, '');
  let offset = Math.min(character, text.length);
  if (offset > 0 && offset < text.length && isLow(text.charCodeAt(offset)) && isHigh(text.charCodeAt(offset - 1))) offset -= 1;
  let start = offset;
  for (let before = characterBefore(text, start); isIdentifier(before); before = characterBefore(text, start)) start -= before!.length;
  let end = offset;
  for (let at = characterAt(text, end); isIdentifier(at); at = characterAt(text, end)) end += at!.length;
  const word = text.slice(start, end);
  // A page cut inside the identifier cannot name it.
  if (!word || /^\p{Nd}/u.test(word) || word.length > 512 || (truncated && end === text.length)) return null;
  return { word, start, end, text };
}

// The column of a declaration's own name on its first line.
function nameColumn(lineText: string, from: number, name: string) {
  for (let index = lineText.indexOf(name, from); index !== -1; index = lineText.indexOf(name, index + 1)) {
    if (!isIdentifier(characterBefore(lineText, index)) && !isIdentifier(characterAt(lineText, index + name.length))) return index;
  }
  return -1;
}

const symbolKinds: Record<string, number> = {
  file: 1, module: 2, namespace: 3, package: 4, go_package: 4, scala_package: 4, kotlin_package: 4, library: 4,
  class: 5, inner_class: 5, case_class: 5, data_class: 5, sealed_class: 5, record: 5,
  method: 6, abstract_method: 6, struct_method: 6, property: 7, csharp_property: 7,
  field: 8, val: 8, var: 8, constructor: 9, enum: 10, interface: 11, interface_type: 11, trait: 11, mixin: 11,
  function: 12, arrow_function: 12, procedure: 12, macro: 12, const: 14, static: 14, preprocessor_def: 14,
  enum_variant: 22, struct: 23, union: 23, event: 24, object: 19, kotlin_object: 19, companion_object: 19,
  generic_param: 26, template: 26, type_alias: 26, typedef: 26,
};
const variableKind = 13;
// Rows that record a use rather than declare a name.
const usages = new Set(['file', 'use', 'include', 'export', 'annotation_usage', 'macro_invocation', 'decorator']);

const declarationRange = (symbol: CodeSymbol) => ({
  start: { line: symbol.startLine - 1, character: symbol.startColumn },
  end: { line: symbol.endLine - 1, character: symbol.endColumn },
});

type Location = { path: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };

const uinteger = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }));
const textDocument = Schema.Struct({ uri: Schema.String.check(Schema.isBetweenLength(1, 8192)) });
const PositionParams = Schema.Struct({
  textDocument, position: Schema.Struct({ line: uinteger, character: uinteger }),
});
const ReferenceParams = Schema.Struct({
  ...PositionParams.fields, context: Schema.Struct({ includeDeclaration: Schema.Boolean }),
});
const DocumentParams = Schema.Struct({ textDocument });
const WorkspaceSymbolParams = Schema.Struct({ query: Schema.String });

const decodeParams = <S extends Schema.Decoder<unknown>>(schema: S, params: unknown) =>
  Schema.decodeUnknownEffect(schema)(params).pipe(Effect.mapError(error => new LspResponseError({
    code: LspErrorCode.InvalidParams, message: 'Invalid params', data: { detail: error.message },
  })));

const record = (value: unknown) =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;

export const lspRecovery = `Start the server in the intended checkout: ${standaloneCommand} <checkout> --lsp`;

// Typed storage and policy refusals keep their reason. Anything else is
// reported without internal detail.
export function responseError(error: unknown, checkoutPath: string) {
  if (error instanceof LspResponseError) return { code: error.code, message: error.message, ...(error.data !== undefined && { data: error.data }) };
  const deadline = deadlineState(error);
  if (deadline) return { code: LspErrorCode.RequestFailed, message: 'Deadline exceeded', data: { ...deadline, checkoutPath } };
  const tagged = record(error);
  if (tagged?._tag === 'FeatureProjectStorageError' && typeof tagged.reason === 'string') {
    const { reason, policy, diagnostic } = tagged;
    return {
      code: LspErrorCode.RequestFailed, message: `Request failed: ${reason}`,
      data: {
        reason, checkoutPath, ...(policy !== undefined && { policy }), ...(record(diagnostic) && { diagnostic }),
        recovery: lspRecovery,
      },
    };
  }
  return { code: LspErrorCode.InternalError, message: 'Internal error', data: { reason: 'internal-error' } };
}

export function makeLspFeatures({ checkout, withQueries }: { checkout: LspCheckout; withQueries: WithQueries }) {
  const requirePath = (uri: string) => {
    const path = documentPath(checkout, uri);
    return path === null
      ? Effect.fail(failed('The document is outside the checkout', {
        reason: 'invalid-input', policy: 'outside', uri, checkoutPath: checkout.root,
      }))
      : Effect.succeed(path);
  };

  const query = <A, E>(stage: string, view: DocumentView, use: (queries: LspQueries) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      if (view.desynchronized) return yield* modified({ state: 'unsynchronized' });
      const documents = new Map<string, CurrentDocument>();
      for (const [path, document] of view.documents) {
        if (document.state === 'unsynchronized') return yield* modified({ state: 'unsynchronized', uri: document.uri });
        documents.set(path, document);
      }
      return yield* withQueries(stage, use, { checkoutId: checkout.checkoutId, documents });
    });

  // Every cited path must carry one verified digest across the answers used
  // and the lines read for the request.
  const requireLocations = (view: DocumentView, answers: readonly Answer[], paths: Iterable<string>,
    observed: ReadonlyMap<string, string> = new Map()) => Effect.gen(function* () {
    const digests = new Map(observed);
    for (const answer of answers) {
      for (const row of answer.sourceDigests) {
        if (!row.verified) continue;
        const prior = digests.get(row.path);
        if (prior !== undefined && prior !== row.digest) return yield* modified({ state: 'stale', changed: [row.path] });
        digests.set(row.path, row.digest);
      }
    }
    for (const path of new Set(paths)) {
      const document = view.documents.get(path);
      if (document?.state === 'current' && document.digest !== digests.get(path)) {
        return yield* modified({ state: 'stale', changed: [path] });
      }
    }
  });

  const projectCode = (queries: LspQueries, input: Record<string, unknown>) => Effect.flatMap(queries.projectCode(input),
    answer => 'state' in answer
      ? Effect.fail(modified({ state: 'stale', changed: answer.changed, unverified: answer.unverified }))
      : Effect.succeed(answer));

  const toLocation = (location: Location) => ({ uri: documentUri(checkout, location.path), range: location.range });

  const symbolInformation = (symbol: CodeSymbol) => {
    const container = symbol.qualifiedName.split('::').slice(1, -1).join('::');
    return {
      name: symbol.name, kind: symbolKinds[symbol.kind] ?? variableKind,
      location: toLocation({ path: symbol.path, range: declarationRange(symbol) }),
      ...(container && { containerName: container }),
    };
  };

  // The identifier under the cursor in the requested revision. Null when the position
  // holds no identifier or lies past the end of the file.
  const cursor = (queries: LspQueries, view: DocumentView, params: typeof PositionParams.Type) => Effect.gen(function* () {
    const path = yield* requirePath(params.textDocument.uri);
    const line = params.position.line + 1;
    const read = yield* Effect.result(queries.sourceRange({ path, startLine: line, endLine: line, maxBytes: maxRangeBytes }));
    if (Result.isFailure(read)) {
      if (record(read.failure)?.reason === 'out-of-range') return null;
      return yield* Effect.fail(read.failure);
    }
    yield* requireLocations(view, [], [path], new Map([[path, read.success.digest]]));
    const word = wordAt(editorText(line, read.success.text), params.position.character, read.success.truncated);
    return word && { path, line, digest: read.success.digest, ...word };
  });

  // The range of a declaration's name, read from the same file bytes. When the
  // first line does not contain the name, the whole declaration.
  const nameRange = (queries: LspQueries, symbol: CodeSymbol, observed: Map<string, string>) => Effect.gen(function* () {
    const read = yield* queries.sourceRange({
      path: symbol.path, startLine: symbol.startLine, endLine: symbol.startLine, maxBytes: maxRangeBytes,
    });
    const prior = observed.get(symbol.path);
    if (prior !== undefined && prior !== read.digest) return yield* modified({ state: 'stale', changed: [symbol.path] });
    observed.set(symbol.path, read.digest);
    const column = nameColumn(editorText(symbol.startLine, read.text), symbol.startColumn, symbol.name);
    if (column === -1) return declarationRange(symbol);
    const line = symbol.startLine - 1;
    return { start: { line, character: column }, end: { line, character: column + symbol.name.length } };
  });

  type Cursor = NonNullable<Effect.Success<ReturnType<typeof cursor>>>;
  type Target = { symbol: CodeSymbol; references?: Answer };

  const referencesOf = (queries: LspQueries, symbol: CodeSymbol) => projectCode(queries, {
    operation: 'references', symbol: { name: symbol.name, filePath: symbol.path, line: symbol.startLine }, limit: queryLimit,
  }).pipe(Effect.map(answer =>
    answer.selection.state === 'matched' && answer.selection.candidates[0]?.id === symbol.id ? answer : null));

  const sourcePath = (answer: Answer, edge: Edge) => answer.nodes.find(node => node.id === edge.source)?.path;
  const located = (edge: Edge) => edge.evidenceGrade === 'static-candidate' && edge.line !== null &&
    edge.column !== null && edge.referenceName !== null && edge.kind !== 'contains';

  // The declarations the identifier names: the declaration itself when the
  // cursor is on its name, otherwise each same-named declaration with a static
  // edge from exactly this position. A name match alone is not a definition.
  const targets = (queries: LspQueries, at: Cursor) => Effect.gen(function* () {
    const named = yield* projectCode(queries, { operation: 'symbols', name: at.word, limit: queryLimit });
    const candidates = named.nodes.filter(node => node.name === at.word && !usages.has(node.kind));
    const own = candidates.filter(node => node.path === at.path && node.startLine === at.line &&
      nameColumn(at.text, node.startColumn, node.name) === at.start);
    if (own.length > 0) return { targets: own.map(symbol => ({ symbol }) as Target), answers: [named] };
    if (candidates.length > maxCandidates) {
      return yield* failed('Too many declarations share this name', { reason: 'ambiguous', name: at.word, candidates: candidates.length });
    }
    const found: Target[] = [];
    const answers = [named];
    for (const symbol of candidates) {
      const references = yield* referencesOf(queries, symbol);
      if (!references) continue;
      const edge = references.edges.find(edge => edge.target === symbol.id && located(edge) && edge.line === at.line &&
        edge.column === at.start && edge.referenceName === at.word && sourcePath(references, edge) === at.path);
      if (!edge) continue;
      found.push({ symbol, references });
      answers.push(references);
    }
    return { targets: found, answers };
  });

  const definition = (params: unknown, view: DocumentView) => Effect.gen(function* () {
    const input = yield* decodeParams(PositionParams, params);
    return yield* query('lsp-definition', view, queries => Effect.gen(function* () {
      const at = yield* cursor(queries, view, input);
      if (!at) return null;
      const resolved = yield* targets(queries, at);
      if (resolved.targets.length === 0) return null;
      const locations = resolved.targets.map(({ symbol }) => ({ path: symbol.path, range: declarationRange(symbol) }));
      yield* requireLocations(view, resolved.answers, locations.map(location => location.path), new Map([[at.path, at.digest]]));
      return locations.map(toLocation);
    }));
  });

  const references = (params: unknown, view: DocumentView) => Effect.gen(function* () {
    const input = yield* decodeParams(ReferenceParams, params);
    return yield* query('lsp-references', view, queries => Effect.gen(function* () {
      const at = yield* cursor(queries, view, input);
      if (!at) return null;
      const resolved = yield* targets(queries, at);
      if (resolved.targets.length === 0) return null;
      const answers = [...resolved.answers];
      const observed = new Map([[at.path, at.digest]]);
      const locations = new Map<string, Location>();
      const add = (location: Location) => {
        const { start, end } = location.range;
        locations.set([location.path, start.line, start.character, end.line, end.character].join('\0'), location);
      };
      for (const target of resolved.targets) {
        const answer = target.references ?? (yield* referencesOf(queries, target.symbol));
        if (!answer) return yield* failed('The declaration could not be selected again', { reason: 'unavailable', name: target.symbol.name });
        if (!target.references) answers.push(answer);
        if (input.context.includeDeclaration) add({ path: target.symbol.path, range: yield* nameRange(queries, target.symbol, observed) });
        for (const edge of answer.edges) {
          const path = sourcePath(answer, edge);
          if (edge.target !== target.symbol.id || !located(edge) || path === undefined) continue;
          const line = edge.line! - 1;
          add({ path, range: { start: { line, character: edge.column! }, end: { line, character: edge.column! + edge.referenceName!.length } } });
        }
      }
      const sorted = [...locations.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1
        : a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
      yield* requireLocations(view, answers, sorted.map(location => location.path), observed);
      return sorted.map(toLocation);
    }));
  });

  const hover = (params: unknown, view: DocumentView) => Effect.gen(function* () {
    const input = yield* decodeParams(PositionParams, params);
    return yield* query('lsp-hover', view, queries => Effect.gen(function* () {
      const at = yield* cursor(queries, view, input);
      if (!at) return null;
      const resolved = yield* targets(queries, at);
      if (resolved.targets.length !== 1) return null;
      const { symbol } = resolved.targets[0]!;
      const found = yield* queries.source({
        symbol: { name: symbol.name, filePath: symbol.path, line: symbol.startLine }, maxBytes: maxHoverBytes,
      });
      if (found.state === 'stale') {
        return yield* modified({ state: 'stale', changed: [found.path], indexedDigest: found.indexedDigest, currentDigest: found.currentDigest });
      }
      if (found.state === 'unavailable') return yield* failed('Source unavailable', { reason: 'unavailable', checkoutPath: checkout.root });
      if (found.state !== 'source') return null;
      if (found.path === at.path && found.digest !== at.digest) return yield* modified({ state: 'stale', changed: [at.path] });
      const observed = new Map([[at.path, at.digest], [found.path, found.digest]]);
      yield* requireLocations(view, resolved.answers, [at.path, found.path], observed);
      const text = editorText(found.startLine, found.text).replace(/\r?\n$/, '') + (found.truncated ? '\n…' : '');
      const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
      const fence = '`'.repeat(longest + 1);
      return {
        contents: { kind: 'markdown', value: `${fence}${found.symbol.language}\n${text}\n${fence}` },
        range: { start: { line: at.line - 1, character: at.start }, end: { line: at.line - 1, character: at.end } },
      };
    }));
  });

  const documentSymbol = (params: unknown, view: DocumentView) => Effect.gen(function* () {
    const input = yield* decodeParams(DocumentParams, params);
    const path = yield* requirePath(input.textDocument.uri);
    return yield* query('lsp-document-symbol', view, queries => Effect.gen(function* () {
      const answer = yield* projectCode(queries, { operation: 'symbols', filePath: path, limit: queryLimit });
      const symbols = answer.nodes.filter(node => node.path === path && !usages.has(node.kind));
      if (!answer.sourceDigests.some(row => row.path === path && row.verified)) {
        return yield* failed('The file is not indexed', { reason: 'not-indexed', path, checkoutPath: checkout.root });
      }
      yield* requireLocations(view, [answer], [path]);
      return symbols.map(symbolInformation);
    }));
  });

  const workspaceSymbol = (params: unknown, view: DocumentView) => Effect.gen(function* () {
    const input = yield* decodeParams(WorkspaceSymbolParams, params);
    const text = input.query.trim();
    if (!text || text.length > 2048) {
      return yield* failed('Workspace symbol search needs a query of 1 to 2048 characters', { reason: 'invalid-input' });
    }
    return yield* query('lsp-workspace-symbol', view, queries => Effect.gen(function* () {
      const answer = yield* projectCode(queries, { operation: 'search', text, limit: queryLimit });
      const symbols = answer.matches.map(match => match.symbol).filter(symbol => !usages.has(symbol.kind));
      yield* requireLocations(view, [answer], symbols.map(symbol => symbol.path));
      return symbols.map(symbolInformation);
    }));
  });

  return {
    'textDocument/definition': definition,
    'textDocument/references': references,
    'textDocument/hover': hover,
    'textDocument/documentSymbol': documentSymbol,
    'workspace/symbol': workspaceSymbol,
  } satisfies Record<string, (params: unknown, view: DocumentView) => Effect.Effect<unknown, unknown>>;
}

export const capabilities = {
  positionEncoding: 'utf-16',
  textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
  definitionProvider: true,
  referencesProvider: true,
  hoverProvider: true,
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
} as const;
