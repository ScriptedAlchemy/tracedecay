import type { score } from '../decisionSearchDefinition.ts';
import type { CodeEngine, Coverage, Indexed } from './codeEngines.ts';
import type { UsesEngine } from './nameUses.ts';
import type { ProjectCodeQuery, ProjectCodeQueryResult } from './projectCode.ts';
import type { RepositoryGraph } from './survey.ts';
import type { WordAddon } from './wordIndex.ts';

type CodeResult = typeof ProjectCodeQueryResult.Type;
type GraphResult = typeof RepositoryGraph.Type;
type NativeSources = Parameters<CodeEngine['index']>[0];
type CodeOperation = (typeof ProjectCodeQuery.Type)['operation'];
type SelectionOperation = Exclude<CodeOperation, 'freshness' | 'search' | 'dependencies' | 'dead-code'>;
type Direction = Extract<typeof ProjectCodeQuery.Type, { operation: 'dependencies' }>['direction'];

export type ReaderFrame = {
  readonly bytes: number;
  readonly host: number;
  readonly notes?: number | undefined;
  readonly spare?: number | undefined;
};

type Shown = {
  readonly identity?: boolean | undefined;
  readonly omitted?: boolean | undefined;
  readonly frame?: ReaderFrame | undefined;
};

type Filter = {
  readonly line?: number | undefined;
  readonly ranges?: readonly { readonly start: number; readonly end: number }[] | undefined;
  readonly to?: { readonly path?: string | undefined; readonly name?: string | undefined; readonly line?: number | undefined } | undefined;
  readonly member?: boolean | undefined;
};

type Summary = Awaited<ReturnType<CodeEngine['outline']>>['summary'];
type NotRead = { readonly path: string; readonly reason: string };
type ReaderCoverage = Coverage & {
  readonly notRead: readonly NotRead[];
  readonly state: 'partial';
  readonly scope: 'supplied_files';
  readonly relationSemantics: 'static_candidates';
  readonly filesUnsupported: number;
  readonly edgeAbstentions: number;
  readonly testProviderState: string;
  readonly testAttributionLimited: boolean;
  readonly resultLimitReached: boolean;
};

type ReaderIndex = Indexed & { readonly generation: string; readonly coverage: ReaderCoverage };
type ReaderOutline = Awaited<ReturnType<CodeEngine['outline']>> & { readonly coverage: ReaderCoverage };

type PageRows = Pick<CodeResult, 'nodes' | 'files' | 'sourceDigests'> & Partial<Pick<CodeResult, 'edges'>> & { readonly resultLimitReached: boolean };
type SelectionRows = PageRows &
  Pick<CodeResult, 'edges' | 'unresolvedReferences' | 'selection' | 'symbolGroups' | 'pathSearch'>;

export type ReaderSelection = {
  readonly summary: Summary;
  readonly state: CodeResult['selection']['state'] | 'unavailable' | 'too-large';
  readonly unresolvedImports: boolean;
  readonly notes: readonly string[];
  readonly guessed: number;
  readonly method?: string;
  readonly rows?: SelectionRows;
};

type Page<Rows extends PageRows = PageRows> = {
  readonly summary: Summary;
  readonly notRead: readonly NotRead[];
  readonly unresolvedImports: boolean;
  readonly withheld: boolean;
  readonly rows?: Rows;
};

type Reached = {
  readonly path: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: string;
  readonly visibility: string;
  readonly hop: number;
};

type Account = {
  readonly truncated: boolean;
  readonly places: readonly { readonly path: string; readonly line: number; readonly name: string; readonly form: string; readonly column: number }[];
  readonly morePlaces: number;
  readonly unreadable: readonly string[];
};

type HostedSource = {
  readonly path: string;
  readonly size: number;
  readonly missing: boolean;
  readonly bytes?: Uint8Array;
  readonly version?: string;
};

type ImpactEntry = { readonly path: string; readonly name: string; readonly line: number; readonly qualifiedName?: string };
type Impact = {
  readonly generation: string;
  readonly path: string;
  readonly sourceDigest?: string;
  readonly selection: 'file' | 'symbol' | 'symbol_not_found' | 'symbol_ambiguous' | 'file_not_indexed';
  readonly symbols: ImpactEntry[];
  readonly callers: ImpactEntry[];
  readonly tests: ImpactEntry[];
  readonly coverage: ReaderCoverage;
  readonly importers?: { readonly path: string; readonly sha256: string; readonly line: number }[];
  readonly leftOut?: readonly NotRead[];
};

type MapRows = Pick<GraphResult, 'nodes' | 'edges' | 'unused'> & Pick<GraphResult['coverage'], 'filesIndexed' | 'unresolved' | 'truncated'>;
type MapAnswer = {
  readonly notRead: readonly NotRead[];
  readonly guesses: boolean;
  readonly uncheckedImports: boolean;
  readonly structures: NonNullable<GraphResult['buildings']>;
  readonly rows?: MapRows;
};

type PlaceDefinition = {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly owner: string;
  readonly line: number;
  readonly endLine: number;
  readonly startByte?: number;
  readonly endByte?: number;
};

type PlaceCall = {
  readonly source: string;
  readonly target: string;
  readonly authority: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly listed: boolean;
  readonly line?: number;
};

type Places = {
  readonly notRead: readonly NotRead[];
  readonly files: readonly {
    readonly path: string;
    readonly language: string;
    readonly definitions: readonly PlaceDefinition[];
    readonly calls?: readonly PlaceCall[];
  }[];
};

type DeclaredNames = {
  readonly path: string; readonly names: readonly string[]; readonly partial: boolean; readonly language?: string;
  readonly functions?: readonly string[]; readonly exports?: readonly string[]; readonly leads?: string; readonly test?: boolean;
};

export interface ReaderEngine extends CodeEngine, UsesEngine {
  index(...args: Parameters<CodeEngine['index']>): Promise<ReaderIndex>;
  indexRetained(...args: Parameters<CodeEngine['indexRetained']>): Promise<ReaderIndex>;
  outline(...args: Parameters<CodeEngine['outline']>): Promise<ReaderOutline>;
  /** With `review`, each parsed file also has its candidates, its leads and whether it holds tests. */
  declarationNames(files: NativeSources, review?: boolean): Promise<readonly DeclaredNames[]>;
  selectProjectCodeV1(operation: SelectionOperation, limit: number, depth: number, path?: string, name?: string, filter?: Filter, shown?: Shown): Promise<ReaderSelection>;
  reached(operation: SelectionOperation, limit: number, depth: number, path?: string, name?: string, filter?: Filter, shown?: Shown): Promise<Reached[]>;
  account(operation: SelectionOperation, depth: number, sources: NativeSources, root: string, others: readonly string[],
    path?: string, name?: string, filter?: Filter, hosted?: readonly HostedSource[]): Promise<Account>;
  marks(path: string, name: string, line: number): Promise<string[]>;
  search(terms: readonly string[], limit: number, tiers: readonly { readonly path: string; readonly tier: number }[],
    shown?: Shown): Promise<Page<PageRows & Pick<CodeResult, 'matches'>>>;
  unusedCandidates(): Promise<{ readonly names: string[]; readonly withheld: boolean }>;
  /** The first row names imports that need a setting. Then come imports that nobody can place, and each `wanted` export with its state. */
  unusedExports(facts: readonly (readonly string[])[]): Promise<string[][]>;
  /** The words in the texts of each `[path, source]`, without its code and comments. */
  texts(files: readonly (readonly [path: string, source: string])[]): Promise<string[]>;
  unused(hints: readonly (readonly [path: string, name: string])[], limit: number, shown?: Pick<Shown, 'identity'>): Promise<Page>;
  dependencies(path: string, direction: Direction, limit: number, shown?: Shown): Promise<Page>;
  impact(path: string, symbol?: string): Promise<Impact>;
  map(fingerprint: string, files: readonly string[], streets: readonly string[], names?: readonly string[], shown?: Shown): Promise<MapAnswer>;
  places(path?: string, containing?: string): Promise<Places>;
  roomProgram(path?: string): Promise<string[]>;
  program(files: NativeSources, entry?: string, names?: boolean): Promise<string[]>;
  shapes(files: NativeSources): Promise<string[]>;
}

type RankCandidate = {
  readonly content: string;
  readonly entities: readonly string[];
  readonly fts: number;
  readonly jaccard: number;
  readonly trust: number;
  readonly updatedAt: number;
  readonly retrievalCount: number;
};
type RankEvidence = Omit<typeof score.Type, 'reinforcement'> & { readonly reinforcement: number };

export interface ReaderAddon extends WordAddon {
  readonly CodeEngine: new (projectId: string, worktreeId: string) => ReaderEngine;
  readonly CHECKOUT_SOURCE_INPUTS: 2;
  catalog(): { readonly revision: string; readonly languages: readonly { readonly name: string; readonly extensions: readonly string[] }[] };
  rankBatch(query: string, tokens: readonly string[], candidates: readonly RankCandidate[], now: number, signal?: AbortSignal): Promise<RankEvidence[]>;
}
