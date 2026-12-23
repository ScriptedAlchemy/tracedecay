import * as Schema from 'effect/Schema';
import { gitHead as head, sha256Hex as checkoutId } from './hex.ts';
import { codePath } from './path.ts';
import { queryResultSize } from './queryFrame.ts';

const nullable = Schema.NullOr(Schema.String);
const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const surveyFields = Schema.Struct({
  directory: Schema.Union([Schema.Literal(''), codePath]), offset: nonnegative, branches: Schema.Boolean,
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(360))),
  filesOnly: Schema.optionalKey(Schema.Boolean),
  locate: Schema.optionalKey(codePath),
});
const locateMode = Schema.makeFilter<typeof surveyFields.Type>(({ locate, search, branches, filesOnly, offset }) =>
  locate === undefined || (!search && !branches && !filesOnly && offset === 0) ||
  'Locating a file requires an ordinary directory census with offset zero.');
export const surveyInput = surveyFields.check(locateMode);
export const standaloneSurveyInput = surveyFields.mapFields(fields => ({
  ...fields,
  continuation: Schema.optionalKey(checkoutId.annotate({
    description: 'Required with a positive offset. Copy offset and continuation from the previous page’s next field.',
  })),
})).check(locateMode);
/** Why a checkout inside a project cannot be entered. */
export const closedMember = Schema.Literals(['missing', 'outside', 'not-initialised', 'unproven', 'worktree', 'unreadable', 'limit', 'bare', 'not-listed']);
/** The row of lanes where a neighbourhood is entered, and the innermost folder entered there. A `post` marks a street that no gate leads to. */
const entrance = Schema.Struct({ path: Schema.Union([Schema.Literal(''), codePath]), row: nonnegative, post: Schema.optionalKey(Schema.Boolean) });
const repositoryEntry = Schema.Struct({
  ordinal: Schema.optionalKey(nonnegative),
  parcel: Schema.optionalKey(nonnegative),
  entrance: Schema.optionalKey(entrance),
  bytes: Schema.optionalKey(nonnegative),
  path: codePath, folder: Schema.Boolean, files: nonnegative, changed: nonnegative, extension: Schema.String.check(Schema.isMaxLength(16)),
  /** The entrance of another checkout. Its files are counted there. */
  repository: Schema.optionalKey(Schema.Literal(true)),
  /** The address that checkout's own survey reports. */
  checkoutId: Schema.optionalKey(checkoutId),
  closed: Schema.optionalKey(closedMember),
});
export const Survey = Schema.Struct({
  source: Schema.optionalKey(Schema.Literal('workspace')),
  directoryRevision: Schema.optionalKey(checkoutId),
  /** Set when a folder without Git holds more files than are surveyed. */
  fileLimit: Schema.optionalKey(nonnegative),
  entrance: Schema.optionalKey(entrance),
  /** Why the doors on this page are not saved and can move: storage failed, or the saved map cannot be replaced. */
  unkept: Schema.optionalKey(Schema.Literals(['storage', 'newer', 'damaged', 'limit'])),
  hills: Schema.optionalKey(Schema.Array(Schema.Tuple([nonnegative, nonnegative, Schema.Finite])).check(Schema.isMaxLength(256))),
  neighbourhood: Schema.optionalKey(Schema.Struct({
    row: nonnegative, post: Schema.optionalKey(Schema.Boolean), begins: Schema.Array(codePath), district: Schema.Union([Schema.Literal(''), codePath]), civic: Schema.Boolean,
    ways: Schema.Array(Schema.Struct({ path: codePath, entrance })).check(Schema.isMaxLength(12)), further: nonnegative,
    previous: Schema.optionalKey(entrance), next: Schema.optionalKey(entrance),
    beside: Schema.Array(Schema.Struct({ path: codePath, folder: Schema.Boolean })).check(Schema.isMaxLength(11)),
    files: nonnegative, changed: nonnegative, extension: Schema.String.check(Schema.isMaxLength(16)),
  })),
  checkoutId, branch: nullable, head, baseline: nullable, shallow: Schema.Boolean,
  count: nonnegative, total: nonnegative, partial: Schema.Boolean, observedAt: nonnegative,
  tips: Schema.Array(Schema.Struct({
    name: nullable, checkoutId: Schema.NullOr(checkoutId), worktree: nullable, current: Schema.Boolean, prunable: Schema.Boolean,
    at: Schema.NullOr(Schema.Int), primary: Schema.Boolean,
    ahead: Schema.NullOr(nonnegative), behind: Schema.NullOr(nonnegative),
  })).check(Schema.isMaxLength(12)),
  entries: Schema.Array(repositoryEntry).check(Schema.isMaxLength(12)),
  largest: Schema.Array(repositoryEntry).check(Schema.isMaxLength(6)),
  changes: Schema.Array(Schema.Struct({
    from: codePath, to: Schema.NullOr(codePath), before: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  })).check(Schema.isMaxLength(48)),
}).check(queryResultSize, Schema.makeFilter(result => {
  if (result.entries.length > result.total) return 'Survey entries must fit within the surveyed total.';
  if (result.source === 'workspace' && (result.head !== null || result.baseline !== null || result.branch !== null ||
    result.tips.length || result.changes.length || result.shallow || !result.partial))
    return 'A workspace-only survey cannot report Git history or a complete census.';
}));

export const StandaloneSurvey = Survey.mapFields(fields => ({
  ...fields,
  generation: checkoutId,
  next: Schema.NullOr(Schema.Struct({
    offset: nonnegative.check(Schema.isGreaterThan(0)),
    continuation: checkoutId,
  })),
}), { unsafePreserveChecks: true });

export const graphInput = Schema.Struct({
  paths: Schema.Array(codePath).check(Schema.isMinLength(1), Schema.isMaxLength(12)), checkoutId, head,
  reviewUnused: Schema.optionalKey(Schema.Boolean),
});
const identifier = Schema.NonEmptyString.check(Schema.isMaxLength(2048));
export const RepositoryGraph = Schema.Struct({
  checkoutId, head, generation: Schema.NullOr(checkoutId), observedAt: nonnegative,
  state: Schema.Literals(['partial', 'unavailable', 'stale']),
  buildings: Schema.optionalKey(Schema.Array(Schema.Struct({
    basis: Schema.optionalKey(Schema.Literal('graph')),
    path: codePath, declarations: nonnegative, functions: nonnegative, classes: nonnegative,
    methods: nonnegative, types: nonnegative, fields: nonnegative, imports: nonnegative,
    calls: nonnegative, branches: nonnegative, loops: nonnegative, awaits: nonnegative,
    writes: nonnegative, exports: nonnegative, shape: Schema.Int.check(Schema.isUint32()),
  })).check(Schema.isMaxLength(12))),
  unused: Schema.optionalKey(Schema.Struct({
    candidates: Schema.Array(Schema.Struct({
      id: identifier, path: codePath, name: Schema.String.check(Schema.isPattern(/^[a-zA-Z_]\w{0,127}$/)),
      startLine: Schema.Int.check(Schema.isGreaterThan(0)),
    })).check(Schema.isMaxLength(200)),
    limited: Schema.Boolean,
  })),
  nodes: Schema.Array(Schema.Struct({
    id: identifier, path: codePath, unresolved: Schema.optionalKey(nonnegative), kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  })).check(Schema.isMaxLength(200)),
  edges: Schema.Array(Schema.Struct({
    id: identifier, source: identifier, target: identifier,
    kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
    authority: Schema.Literals(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved']),
  })).check(Schema.isMaxLength(200)),
  coverage: Schema.Struct({
    filesListed: nonnegative, filesIndexed: nonnegative, unresolved: nonnegative, truncated: Schema.Boolean,
    // The requested paths hold no file the engine can read. Asking again gives the same answer.
    noCode: Schema.optionalKey(Schema.Literal(true)),
    limitations: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(16)),
  }),
}).check(queryResultSize, Schema.makeFilter(graph => {
  if (graph.coverage.filesIndexed > graph.coverage.filesListed)
    return 'Indexed files must be included in the listed file count.';
  if (graph.state === 'partial' && graph.generation === null) return 'A partial graph requires a generation.';
  if (graph.state !== 'partial' && (graph.generation !== null || graph.nodes.length || graph.edges.length || graph.coverage.filesIndexed))
    return 'A stale or unavailable graph cannot carry a generation or indexed evidence.';
  const nodes = new Map(graph.nodes.map(node => [node.id, node.path]));
  if (graph.buildings && (graph.state !== 'partial' || graph.buildings.length > graph.coverage.filesIndexed ||
    new Set(graph.buildings.map(row => row.path)).size !== graph.buildings.length))
    return 'Graph buildings require partial coverage and a unique path for each indexed building.';
  if (graph.unused) {
    const { candidates } = graph.unused;
    if (graph.state !== 'partial' || !graph.coverage.filesIndexed ||
      new Set(candidates.map(row => row.id)).size !== candidates.length ||
      candidates.some(row => nodes.has(row.id) && nodes.get(row.id) !== row.path))
      return 'Unused candidates require indexed evidence, unique IDs and paths consistent with their graph nodes.';
  }
  if (nodes.size !== graph.nodes.length || new Set(graph.edges.map(edge => edge.id)).size !== graph.edges.length)
    return 'Graph nodes and edges must have unique IDs within their respective collections.';
  if (graph.nodes.reduce((sum, node) => sum + (node.unresolved ?? 0), 0) > graph.coverage.unresolved)
    return 'Node unresolved counts must fit within graph coverage.';
  if (!graph.edges.every(edge => nodes.has(edge.source) && nodes.has(edge.target)))
    return 'Every graph edge must connect nodes present in the response.';
}));

const address = { checkoutId, head };
const offset = Schema.optionalKey(nonnegative);
export const placeSliceBytes = 42_000;
export const maxProgramBytes = 8 * 1024 * 1024;
const absent = Schema.optionalKey(Schema.Never);
const search = Schema.NonEmptyString.check(Schema.isMaxLength(128), Schema.isTrimmed(), Schema.isPattern(/^[^\0\r\n]+$/));
const sourceLine = Schema.Int.check(Schema.isGreaterThan(0));
const sourceSpan = { ...address, path: codePath, startLine: sourceLine, endLine: sourceLine, digest: checkoutId };
const continuation = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThan(maxProgramBytes),
  Schema.isMultipleOf(placeSliceBytes));
const pageOffset = Schema.Union([Schema.Literal(0), continuation]);
const placeSourceInput = Schema.Struct({
  ...sourceSpan, source: Schema.Literal(true), search: absent, generation: absent, offset: absent,
}).check(Schema.makeFilter(({ startLine, endLine }) => endLine >= startLine && endLine - startLine < 100));

export function placesInputFor<const Scope extends Schema.Struct.Fields>(scope: Scope) {
  const scoped = { ...scope, ...address };
  const page = { ...scoped, path: codePath, digest: Schema.optionalKey(checkoutId), search: absent, source: absent };
  return Schema.Union([
    Schema.Struct({ ...page, generation: absent, offset: Schema.optionalKey(Schema.Literal(0)) }),
    Schema.Struct({ ...page, generation: checkoutId, offset: continuation }),
    Schema.Struct({ ...scoped, search, offset, path: absent, generation: absent, digest: absent, source: absent }),
    placeSourceInput.mapFields(fields => ({ ...scope, ...fields }), { unsafePreserveChecks: true }),
  ]);
}
export const placesInput = placesInputFor({});

export const workerSurveyInput = surveyFields
  .mapFields(fields => ({
    ...fields,
    environmentId: Schema.String,
    standalone: Schema.optionalKey(Schema.Struct({ continuation: Schema.NullOr(checkoutId) })),
  }))
  .check(locateMode);
/** What the host tells a reader about the saved maps of a project. */
export const workerMapSelection = Schema.Struct({
  revision: nonnegative,
  /** Whether the read names a place in the project: its own folder, or a repository listed in it. The reader works out the key. */
  member: Schema.optionalKey(Schema.Literals(['project', 'repository'])),
  unkept: Schema.optionalKey(Schema.Literals(['storage', 'newer', 'damaged', 'limit'])),
  /** Asks only whether this is the repository with that Git folder. */
  seek: Schema.optionalKey(checkoutId),
  /** What the project's other repositories answered to that, by Git folder. */
  sought: Schema.optionalKey(Schema.Record(checkoutId, Schema.Literals(['here', 'gone', 'unsure']))),
});
/** A reader's answer when the host has to act on the map before a page can be shown. */
export const WorkerMapReply = Schema.Struct({
  state: Schema.Literal('map'),
  need: Schema.optionalKey(Schema.Literals(['maps', 'parts', 'save', 'original'])),
  /** The Git folder to look for among the project's other repositories. */
  original: Schema.optionalKey(checkoutId),
  /** The answer to `seek`. */
  stands: Schema.optionalKey(Schema.Boolean),
  id: Schema.optionalKey(Schema.String), stamp: Schema.optionalKey(Schema.String),
  refused: Schema.optionalKey(Schema.Literal('newer')),
});
const environment = { environmentId: Schema.NonEmptyString.check(Schema.isMaxLength(2048)) };
export const workerMembersInput = Schema.Struct(environment);
/** Asks which member the selected checkout is. */
export const workerMemberInput = Schema.Struct(environment);
/** Where a checkout stands in its project, as `memberKey` computes it. '' is the project's own folder. */
export const memberKey = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{64})?$/));
export const MemberIdentity = Schema.Struct({
  checkoutId, key: memberKey,
  /** The physical Git folder. Absent for a folder without Git. A linked worktree has one of its own. */
  checkout: Schema.optionalKey(Schema.Struct({ id: checkoutId, linked: Schema.optionalKey(Schema.Boolean) })),
});
/** The saved map that a page stands on. An unsure one may belong to another repository. */
export const MappedPage = Schema.Struct({ mapped: Schema.optionalKey(Schema.Struct({ id: Schema.String, unsure: Schema.optionalKey(Schema.Boolean) })) });
/** Submodule paths, outermost first. Each is relative to the checkout that records it. */
export const submoduleSteps = Schema.Array(codePath).check(Schema.isMinLength(1), Schema.isMaxLength(8));
export const Members = Schema.Struct({
  checkoutId, key: memberKey, partial: Schema.Boolean,
  members: Schema.Array(Schema.Struct({
    path: codePath, key: memberKey, kind: Schema.Literals(['repository', 'submodule']), checkoutId: Schema.optionalKey(checkoutId),
    /** The physical checkout. A repository recreated at the same path has another one. */
    generation: Schema.optionalKey(checkoutId), closed: Schema.optionalKey(closedMember),
  })).check(Schema.isMaxLength(128)),
}).check(queryResultSize);
export const workerGraphInput = Schema.fieldsAssign(environment)(graphInput);
export const workerPlacesInput = placesInputFor(environment);

export const PlaceSearchHit = Schema.Struct({
  path: codePath, digest: checkoutId, id: identifier, owner: Schema.String.check(Schema.isMaxLength(2048)),
  kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)), name: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  line: sourceLine,
});

export const Places = Schema.Union([
  Schema.Struct({ state: Schema.Literal('stale') }),
  Schema.Struct({ state: Schema.Literal('unavailable'), cause: Schema.optionalKey(Schema.Literal('timeout')) }),
  Schema.Struct({ ...sourceSpan, state: Schema.Literal('source'), text: Schema.String, truncated: Schema.Boolean,
    nextLine: Schema.NullOr(sourceLine), eofLine: Schema.optionalKey(sourceLine) }),
  Schema.Struct({ ...address, state: Schema.Literal('page'), generation: checkoutId, gzip: Schema.Boolean,
    offset: pageOffset, next: Schema.NullOr(continuation),
    data: Schema.NonEmptyString.check(Schema.isMaxLength(placeSliceBytes * 4 / 3), Schema.isBase64())
  }).check(Schema.makeFilter(({ data, offset, next }) => {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const bytes = data.length * 3 / 4 - padding;
    if (offset + bytes > maxProgramBytes) return 'The slice exceeds the place program byte limit.';
    if (next !== null && (bytes !== placeSliceBytes || next !== offset + bytes))
      return 'The next place offset must follow a full slice.';
  })),
  Schema.Struct({ ...address, state: Schema.Literal('search'), next: Schema.NullOr(nonnegative),
    hits: Schema.Array(PlaceSearchHit).check(Schema.isMaxLength(40)),
    limitations: Schema.Array(identifier).check(Schema.isMaxLength(32)),
  }).check(Schema.makeFilter(({ hits, next }) => next === null || (hits.length > 0 && next >= hits.length) ||
    'A search continuation must advance past the returned hits.')),
]).check(queryResultSize);
