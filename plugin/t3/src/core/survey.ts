import { failureDetails } from './queryFailure.ts';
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
const validLocate = ({ locate, search, branches, filesOnly, offset }: typeof surveyFields.Type) =>
  locate === undefined || (!search && !branches && !filesOnly && offset === 0) ||
  'Locating a file requires an ordinary directory census with offset zero.';
const locateMode = Schema.makeFilter(validLocate);
export const surveyInput = surveyFields.check(locateMode);
export const maxSurveyPage = 200;
const pageLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSurveyPage }));
export const standaloneSurveyInput = surveyFields.mapFields(fields => ({
  ...fields,
  limit: Schema.optionalKey(pageLimit.annotate({
    description: 'The most files and folders on this page. A page of long paths can hold fewer. A page of branches always has up to 12.',
  })),
  continuation: Schema.optionalKey(checkoutId.annotate({
    description: 'Omit at offset zero. For later pages copy offset and continuation from the previous page’s next field.',
  })),
})).check(Schema.makeFilter(validLocate, {
  // The reader checks the offset pair after decoding so a refusal can include the checkout and restart instructions.
  toJsonSchema: () => ({
    if: { required: ['continuation'] },
    then: { properties: { offset: { type: 'integer', minimum: 1 } } },
    else: { properties: { offset: { const: 0 } } },
    dependentSchemas: { locate: { properties: {
      offset: { const: 0 }, branches: { const: false }, filesOnly: { const: false }, search: { const: '' },
    } } },
  }),
}));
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
  /** The physical Git folder that this checkout shares with its worktrees. */
  repository: Schema.optionalKey(checkoutId),
  checkoutId, branch: nullable, head, baseline: nullable, shallow: Schema.Boolean,
  /** Files beneath the directory, or matching files for a search or file listing. */
  count: nonnegative,
  /** Entries to page through at this level. Folders count once, so this can be less than `count`. */
  total: nonnegative,
  partial: Schema.Boolean, observedAt: nonnegative,
  tips: Schema.Array(Schema.Struct({
    name: nullable, checkoutId: Schema.NullOr(checkoutId), worktree: nullable, current: Schema.Boolean, prunable: Schema.Boolean,
    at: Schema.NullOr(Schema.Int), primary: Schema.Boolean,
    ahead: Schema.NullOr(nonnegative), behind: Schema.NullOr(nonnegative), divergenceRef: Schema.optionalKey(Schema.String),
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

export const StandaloneSurvey = Survey.mapFields(({ repository: _repository, ...fields }) => ({
  ...fields,
  entries: Schema.Array(repositoryEntry).check(Schema.isMaxLength(maxSurveyPage)),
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
  ...failureDetails,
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

const changeInput = { ...address, path: codePath, change: Schema.Literal(true),
  against: Schema.optionalKey(Schema.Literals(['working', 'commit'])),
  search: absent, source: absent, digest: absent, generation: absent };
const objectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const proposalInput = { ...address, path: codePath, proposal: objectId, base: Schema.NullOr(objectId),
  search: absent, source: absent, digest: absent, generation: absent, offset: absent, change: absent, reach: absent };
const reachInput = { ...address, path: codePath, digest: checkoutId,
  reach: Schema.NonEmptyString.check(Schema.isMaxLength(256), Schema.isTrimmed()),
  search: absent, source: absent, generation: absent, offset: absent };

export function placesInputFor<const Scope extends Schema.Struct.Fields>(scope: Scope) {
  const scoped = { ...scope, ...address };
  const page = { ...scoped, path: codePath, digest: Schema.optionalKey(checkoutId), search: absent, source: absent,
    change: absent, reach: absent, proposal: absent };
  return Schema.Union([
    Schema.Struct({ ...page, generation: absent, offset: Schema.optionalKey(Schema.Literal(0)) }),
    Schema.Struct({ ...page, generation: checkoutId, offset: continuation }),
    Schema.Struct({ ...scoped, search, offset, path: absent, generation: absent, digest: absent, source: absent }),
    placeSourceInput.mapFields(fields => ({ ...scope, ...fields }), { unsafePreserveChecks: true }),
    // `known` asks only whether an earlier answer still holds. `revision` continues that same answer.
    Schema.Struct({ ...scope, ...changeInput, known: Schema.optionalKey(checkoutId), revision: absent, offset: absent }),
    Schema.Struct({ ...scope, ...changeInput, known: absent, revision: checkoutId, offset: nonnegative }),
    Schema.Struct({ ...scope, ...reachInput }),
    // Whether one linked pull request changed this path.
    Schema.Struct({ ...scope, ...proposalInput }),
  ]);
}

export const workerSurveyInput = surveyFields
  .mapFields(fields => ({
    ...fields,
    environmentId: Schema.String,
    worktreeId: Schema.optionalKey(Schema.String),
    standalone: Schema.optionalKey(Schema.Struct({ continuation: Schema.NullOr(checkoutId), limit: Schema.optionalKey(pageLimit) })),
    residentTargets: Schema.optionalKey(Schema.Array(Schema.Struct({
      checkoutId, branch: nullable, path: codePath,
    })).check(Schema.isMinLength(1), Schema.isMaxLength(12))),
  }))
  .check(locateMode, Schema.makeFilter(input => input.residentTargets === undefined ||
    (!input.directory && !input.offset && !input.branches && !input.search && !input.filesOnly &&
      input.locate === undefined && input.worktreeId === undefined && input.standalone === undefined) ||
    'Resident locations use the project checkout’s saved map.'));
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
  /** The physical Git folder. Absent for a folder without Git. A linked worktree has one of its own, and shares `repository`. */
  checkout: Schema.optionalKey(Schema.Struct({ id: checkoutId, repository: checkoutId, linked: Schema.optionalKey(Schema.Boolean) })),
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
export const workerPlacesInput = placesInputFor({ ...environment, checkpointEvidence: Schema.optionalKey(Schema.Literal(true)) });

export const PlaceSearchHit = Schema.Struct({
  path: codePath, digest: checkoutId, id: identifier, owner: Schema.String.check(Schema.isMaxLength(2048)),
  kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)), name: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  line: sourceLine,
});

const changeSide = Schema.NullOr(Schema.Struct({
  path: codePath, blob: Schema.NullOr(objectId), size: nonnegative, digest: Schema.optionalKey(checkoutId),
}));
const checkpoint = Schema.NullOr(Schema.Struct({ observationId: checkoutId, capturedAt: Schema.String }));
export const FileCheckpointInput = Schema.Struct({
  checkpointInput: Schema.Struct({ checkoutDigest: checkoutId, blobOid: objectId }),
});
const changedLine = Schema.Struct({
  hunk: nonnegative, kind: Schema.Literals([' ', '+', '-']), text: Schema.String,
  old: Schema.optionalKey(sourceLine), new: Schema.optionalKey(sourceLine), cut: Schema.optionalKey(Schema.Literal(true)),
});
const changedDeclaration = Schema.Struct({
  change: Schema.Literals(['added', 'removed', 'changed']), name: Schema.String, owner: Schema.String, kind: Schema.String,
  line: sourceLine, endLine: sourceLine, added: nonnegative, removed: nonnegative, uncertain: Schema.optionalKey(Schema.Literal(true)),
});
/** One file's change between two exact contents. A state is claimed only for the `after` content. */
export const FileChange = Schema.Struct({
  ...address, state: Schema.Literal('change'), path: codePath, revision: checkoutId,
  comparison: Schema.Literals(['working', 'commit']), dirty: Schema.NullOr(Schema.Boolean), conflict: Schema.Boolean,
  before: changeSide, after: changeSide,
  commit: Schema.NullOr(Schema.Struct({ oid: objectId, parent: Schema.NullOr(objectId), at: Schema.Int })),
  committed: Schema.Boolean,
  base: Schema.NullOr(Schema.Struct({ name: Schema.String, commit: objectId, remote: Schema.Boolean,
    standing: Schema.NullOr(Schema.Literals(['landed', 'already', 'undone', 'replaced', 'changed', 'absent'])) })),
  checkpoint,
  shape: Schema.Literals(['text', 'binary', 'large', 'filtered', 'special']),
  added: Schema.NullOr(nonnegative), removed: Schema.NullOr(nonnegative), endings: Schema.Boolean,
  rows: Schema.Array(changedLine), total: nonnegative, hunks: nonnegative, offset: nonnegative, next: Schema.NullOr(nonnegative),
  declarations: Schema.NullOr(Schema.Array(changedDeclaration).check(Schema.isMaxLength(64))), declarationsOmitted: nonnegative,
  outside: Schema.NullOr(Schema.Struct({ added: nonnegative, removed: nonnegative })),
}).check(Schema.makeFilter(change => change.shape === 'text' || (!change.rows.length && change.declarations === null) ||
  'Only a text comparison can carry source.'));
const reached = Schema.Struct({ path: codePath, name: Schema.String.check(Schema.isMaxLength(512)), line: sourceLine,
  digest: Schema.optionalKey(checkoutId) });
export const FileReach = Schema.Struct({
  ...address, state: Schema.Literal('reach'), path: codePath, digest: checkoutId, symbol: Schema.String,
  selection: Schema.Literals(['file', 'symbol', 'symbol_not_found', 'symbol_ambiguous']),
  callers: Schema.Array(reached).check(Schema.isMaxLength(64)), tests: Schema.Array(reached).check(Schema.isMaxLength(64)),
  limited: Schema.Boolean,
});

export const Places = Schema.Union([
  FileChange, FileReach,
  Schema.Struct({ ...address, state: Schema.Literal('proposal'), path: codePath, proposal: objectId,
    touches: Schema.NullOr(Schema.Boolean) }),
  Schema.Struct({ ...address, state: Schema.Literal('unchanged'), path: codePath, revision: checkoutId, checkpoint }),
  Schema.Struct({ state: Schema.Literal('stale'), ...failureDetails }),
  Schema.Struct({ state: Schema.Literal('unavailable'), ...failureDetails }),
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
