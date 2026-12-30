import { createHash } from 'node:crypto';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { claimMark, landCoast, landRows } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { keepShown, type dashboardLand, type SavedLand } from './dashboardLand.ts';
import { DashboardProjectError, type openDashboardProjects } from './dashboardProjects.ts';
import { git } from './git.ts';
import { gitHead, sha256Hex } from './hex.ts';
import type { ProjectCodeQuery, ProjectCodeQueryResult } from './projectCode.ts';
import { queryFailure } from './queryFailure.ts';
import { makeReadPolicy, type ReadPolicyError } from './readPolicy.ts';
import { readSourceRange, SourceRangeQuery, type SourceRangeError } from './sourceRange.ts';
import { graphInput, placesInputFor, standaloneSurveyInput, type Places, type RepositoryGraph, type StandaloneSurvey } from './survey.ts';
import { surveyCursor } from './surveyCursor.ts';

const address = { projectId: sha256Hex, checkoutId: sha256Hex };
const addressed = <Fields extends Schema.Struct.Fields>(schema: Schema.Struct<Fields>) => schema.mapFields(fields => ({ ...fields, ...address }), { unsafePreserveChecks: true });
const route = graphInput.mapFields(({ checkoutId, ...fields }) => ({
  ...fields, generation: Schema.optionalKey(sha256Hex),
}));
const source = SourceRangeQuery.mapFields(fields => ({
  ...fields, head: gitHead, digest: Schema.optionalKey(sha256Hex),
  route: Schema.optionalKey(route.mapFields(({ paths, head }) => ({ paths, head, generation: sha256Hex, edgeId: sha256Hex }))),
}), { unsafePreserveChecks: true });

const landInput = Schema.Struct({ ...address, more: Schema.optionalKey(Schema.Boolean) });

const stale = () => new DashboardProjectError({ reason: 'stale' });
const unavailable = () => new DashboardProjectError({ reason: 'unavailable' });
const timeout = () => new DashboardProjectError({ reason: 'timeout' });
// A timeout says nothing about the file, so it never reads as a changed one.
const orTimeout = <E, F>(other: (error: E) => F) => (error: E) =>
  (error as { readonly policy?: unknown } | null)?.policy === 'timeout' ? timeout() : other(error);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const headOf = (root: string) => git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).pipe(
  Effect.map(value => value.trim()), Effect.catchIf(error => error.code === 1, () => Effect.succeed(null)),
  Effect.mapError(error => error.code === 'ETIMEDOUT' ? timeout() : unavailable()),
);

type Projects = Effect.Success<ReturnType<typeof openDashboardProjects>>;
type Place = Effect.Success<ReturnType<Projects['authorize']>>;
type GraphInput = Omit<typeof graphInput.Type, 'checkoutId'> & { readonly generation?: string };
/** What the dashboard asks of an open checkout. */
export type DashboardReader = {
  readonly checkoutId: string;
  readonly survey: (input: Omit<typeof standaloneSurveyInput.Type, 'limit' | 'continuation'>) => Effect.Effect<typeof StandaloneSurvey.Type, unknown>;
  readonly worldGraph: (input: GraphInput) => Effect.Effect<typeof RepositoryGraph.Type, unknown>;
  readonly worldPlaces: (input: object) => Effect.Effect<typeof Places.Type, unknown>;
  readonly projectCode: (input: typeof ProjectCodeQuery.Type) => Effect.Effect<typeof ProjectCodeQueryResult.Type | { readonly state: 'stale' }, unknown>;
};
type UseReader = <A, E>(place: Place, use: (reader: DashboardReader) => Effect.Effect<A, E>) => Effect.Effect<A, unknown>;
type Run = <A>(operation: (input: unknown) => Effect.Effect<A, unknown>) => (input: unknown, signal?: AbortSignal) => Promise<A>;

function candidateGraph(reader: DashboardReader, { paths, head, generation, reviewUnused }: GraphInput) {
  return reader.worldGraph({ paths, head, ...(reviewUnused && { reviewUnused }) }).pipe(Effect.flatMap(graph => {
    if (graph.state === 'stale' || (generation !== undefined && graph.generation !== generation))
      return Effect.fail(stale());
    return graph.state === 'partial' ? Effect.succeed(graph) : Effect.fail(unavailable());
  }));
}

export function dashboardProjectMethods(
  projects: Projects, useReader: UseReader, run: Run, invalidInput: () => unknown, store?: Pick<ReturnType<typeof dashboardLand>, 'places' | 'settle'>,
) {
  const policyOf = (root: string) => makeReadPolicy(root, projects.checkouts.findLast(row => row.root === root)?.projectFolder);
  const read = <Input extends { readonly projectId: string; readonly checkoutId: string }, A extends object, E>(
    schema: Schema.Codec<Input, unknown>,
    operation: (reader: DashboardReader, query: Omit<Input, 'projectId' | 'checkoutId'>, root: string) => Effect.Effect<A, E>, folders = false,
  ) => run((input) => Effect.gen(function* () {
    const { projectId, checkoutId, ...query } = yield* Schema.decodeUnknownEffect(schema,
      { onExcessProperty: 'error' })(input).pipe(Effect.mapError(invalidInput));
    const selection = { projectId, checkoutId };
    const place = yield* projects.authorize(selection);
    const { root, git } = place;
    // A folder without Git has names and sizes. Nothing else could be tied to a revision.
    if (!git && !folders) return yield* unavailable();
    const answer = yield* Effect.result(useReader(place, (reader): Effect.Effect<A, E | DashboardProjectError> => reader.checkoutId === checkoutId
      ? operation(reader, query, root) : Effect.fail(unavailable())));
    yield* projects.authorize(selection);
    return { ...(yield* Effect.fromResult(answer)), ...selection };
  }));

  // Settle every authorized checkout together, in a fixed order, so each tab
  // and device of this listener reads one map. `store` keeps it for the next one.
  // Every checkout that is authorized is listed. No place has an empty name.
  const placeIds = { get: (id: string) => projects.checkouts.find(row => row.checkoutId === id)?.placeId ?? '' };
  let places: SavedLand = new Map(), loaded = !store;
  const settled = Semaphore.makeUnsafe(1);
  const census = (place: Place) => useReader(place, reader => reader.survey({ directory: '', offset: 0, branches: false }))
    .pipe(Effect.map(page => page.count));
  const land = run(input => Effect.gen(function* () {
    const { more, ...selection } = yield* Schema.decodeUnknownEffect(landInput, { onExcessProperty: 'error' })(input)
      .pipe(Effect.mapError(invalidInput));
    const { checkoutId } = selection;
    const place = yield* projects.authorize(selection);
    // Settled land changes only when `more` is asked for, so it never waits for another project's count.
    if (more || !places.has(placeIds.get(checkoutId))) yield* settled.withPermits(1)(Effect.gen(function* () {
      if (!loaded && store) {
        places = yield* store.places.pipe(Effect.mapError(unavailable));
        loaded = true;
      }
      const held = places.get(placeIds.get(checkoutId));
      if (held && !more) return;
      const counts = new Map([[checkoutId, yield* census(place)]]);
      // One checkout that cannot be counted must not hold up the others. It is settled when it is asked for.
      // Members are settled as they are asked for, nearest first. A project can hold many, and
      // listing them starts several Git processes for each, so a member never asks for the list.
      const inner = projects.checkouts.some(row => row.checkoutId === checkoutId && row.inner);
      if (!held && !inner) for (const row of yield* projects.list()) {
        if (row.within || places.has(placeIds.get(row.checkoutId)) || counts.has(row.checkoutId)) continue;
        const count = yield* Effect.option(Effect.flatMap(projects.authorize(row), census));
        if (count._tag === 'Some') counts.set(row.checkoutId, count.value);
      }
      const plan = (saved: SavedLand) => {
        const known = keepShown(saved, places);
        const coast = landCoast();
        // Land of checkouts that need nothing new only has to stay clear.
        const counted = new Set([...counts.keys()].map(id => placeIds.get(id)));
        for (const [id, claim] of known) coast.adopt(id, counted.has(id) ? claim : undefined, claimMark(claim));
        const next = new Map(known);
        // Each of these has a count, and a claim once it is adopted.
        for (const asked of [...counts.keys()].sort()) {
          const id = placeIds.get(asked);
          const claim = known.get(id);
          // Another dashboard may already have added the annex this page needs.
          const grow = !!more && asked === checkoutId && landRows(claim?.land ?? []) <= landRows(held?.land ?? []);
          if (claim && !grow) continue;
          coast.adopt(id, coast.propose(id, counts.get(asked)!, 0, grow, inner && asked === checkoutId));
          next.set(id, coast.get(id)!);
        }
        return next;
      };
      yield* projects.authorize(selection);
      places = store ? yield* store.settle(plan).pipe(Effect.mapError(unavailable)) : plan(places);
    }));
    yield* projects.authorize(selection);
    const claim = places.get(placeIds.get(checkoutId));
    if (!claim) return yield* unavailable();
    return { ...claim, ...selection };
  }));

  return {
    land,
    projects: run(input => Object.keys(input ?? {}).length === 0 && input !== null && typeof input === 'object' && !Array.isArray(input)
      ? projects.list() : Effect.fail(invalidInput())),
    directory: read(addressed(standaloneSurveyInput), (reader, input) => Effect.map(reader.survey(input), page => {
      const located = page.entries.findIndex(entry => entry.path === input.locate);
      // The reader gives the entry that it was asked to locate its ordinal.
      const offset = located < 0 ? input.offset : page.entries[located]!.ordinal! - located;
      return {
        ...page, directory: input.directory,
        current: offset > 0 ? surveyCursor(page.generation, offset) : null,
        previous: offset > 12 ? surveyCursor(page.generation, offset - 12) : null,
        tips: page.tips.map(tip => ({ ...tip, checkoutId: tip.current ? reader.checkoutId : null, worktree: null })),
        coverage: { files: page.count, entries: page.total, partial: page.partial },
      };
    }), true),
    routes: read(addressed(route), candidateGraph),
    places: read(placesInputFor({ projectId: sha256Hex }), (reader, query, root) => Effect.gen(function* () {
      const { path } = query;
      if (path) {
        // The policy classifies a link by its target. The reader names a listed link without
        // opening it, says why a listed file is missing, and refuses a path that is not a file.
        const entry = yield* policyOf(root).pipe(Effect.flatMap(policy => policy.inspect(path)),
          Effect.catchIf(error => error.policy === 'timeout' || error.reason === 'invalid-input',
            error => Effect.succeed<{ readonly class: 'timeout' | 'missing'; readonly link?: true }>({ class: error.policy === 'timeout' ? 'timeout' : 'missing' })));
        if (entry.class === 'timeout') return queryFailure('timeout');
        if (!entry.link && !['tracked', 'untracked', 'missing'].includes(entry.class)) return queryFailure('missing');
      }
      return yield* reader.worldPlaces(query);
    })),
    file: read(addressed(source), (reader, query, root) => Effect.gen(function* () {
      const { head, digest, route: via, ...range } = query;
      if (head !== (yield* headOf(root)) || (via && via.head !== head)) return yield* stale();
      const policy = yield* policyOf(root);
      const entry = yield* policy.inspect(range.path);
      if (entry.class !== 'tracked' && entry.class !== 'untracked') {
        if (digest !== undefined || via) return yield* stale();
        return { state: 'boundary' as const, path: range.path, head, reason: entry.class };
      }
      const result = yield* Effect.result(readSourceRange(range, () => policy.read(entry)));
      if (Result.isFailure(result)) {
        if (digest !== undefined || via) return yield* stale();
        // A refusal of the read policy arrives here unchanged.
        const error: SourceRangeError & { readonly policy?: ReadPolicyError['policy'] } = result.failure;
        if (error.reason !== 'binary' && error.reason !== 'out-of-range' && error.policy !== 'too-large') return yield* error;
        return { state: 'unsupported' as const, path: range.path, head, reason: error.policy ?? error.reason,
          ...(error.totalLines !== undefined && { totalLines: error.totalLines }) };
      }
      const body = result.success;
      if (digest !== undefined && body.digest !== digest) return yield* stale();
      const answer = yield* Effect.option(reader.projectCode({ operation: 'symbols', filePath: range.path, limit: 100 }));
      let symbols: { id: string; identity: string | undefined; qualifiedName: string; kind: string; startLine: number; endLine: number }[] = [], coverage = { state: 'unsupported', limited: false, unresolved: 0 };
      if (answer._tag === 'Some') {
        const data = answer.value;
        if ('state' in data) return yield* stale();
        if (data.index.headCommit !== head) return yield* stale();
        const citation = data.sourceDigests.find(row => row.path === range.path && row.verified);
        if (citation && citation.digest !== body.digest) return yield* stale();
        if (citation) {
          symbols = data.nodes.filter(row => row.path === range.path && row.startLine <= row.endLine && row.endLine <= body.totalLines)
            .map(({ id, identity, qualifiedName, kind, startLine, endLine }) => ({
              id, identity, qualifiedName, kind, startLine, endLine,
            }));
          coverage = { state: 'indexed', limited: data.coverage.resultLimitReached || symbols.length < data.nodes.length,
            unresolved: data.coverage.pendingReferences };
        }
      }
      if (via) {
        const graph = yield* candidateGraph(reader, via);
        const edge = graph.edges.find(row => row.id === via.edgeId);
        if (!edge || !graph.nodes.some(node => node.id === edge.target && node.path === range.path)) return yield* stale();
      }
      const current = yield* readSourceRange(range, path => policy.readAllowed(path)).pipe(Effect.mapError(orTimeout(stale)));
      if (body.digest !== current.digest || head !== (yield* headOf(root))) return yield* stale();
      return { state: 'source' as const, ...body, head, generation: hash(JSON.stringify([reader.checkoutId, head, range.path, body.digest])),
        symbols, coverage };
    }).pipe(Effect.mapError(orTimeout(error => error)))),
  };
}
