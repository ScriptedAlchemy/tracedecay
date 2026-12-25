import { createHash } from 'node:crypto';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { claimMark, landCoast, landRows } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { keepShown } from './dashboardLand.ts';
import { DashboardProjectError } from './dashboardProjects.ts';
import { git } from './git.mjs';
import { gitHead, sha256Hex } from './hex.ts';
import { codePath } from './path.ts';
import { makeReadPolicy } from './readPolicy.ts';
import { readSourceRange, SourceRangeQuery } from './sourceRange.ts';
import { graphInput, placesInputFor, standaloneSurveyInput } from './survey.ts';
import { surveyCursor } from './surveyCursor.mjs';

const address = { projectId: sha256Hex, checkoutId: sha256Hex };
const addressed = schema => schema.mapFields(fields => ({ ...fields, ...address }), { unsafePreserveChecks: true });
const route = graphInput.mapFields(({ checkoutId, reviewUnused, ...fields }) => ({
  ...fields, generation: Schema.optionalKey(sha256Hex),
}));
const source = SourceRangeQuery.mapFields(fields => ({
  ...fields, head: gitHead, digest: Schema.optionalKey(sha256Hex),
  route: Schema.optionalKey(route.mapFields(fields => ({ ...fields, generation: sha256Hex, edgeId: sha256Hex }))),
}), { unsafePreserveChecks: true });

const landInput = Schema.Struct({ ...address, more: Schema.optionalKey(Schema.Boolean) });

const stale = () => new DashboardProjectError({ reason: 'stale' });
const unavailable = () => new DashboardProjectError({ reason: 'unavailable' });
const timeout = () => new DashboardProjectError({ reason: 'timeout' });
// A timeout says nothing about the file, so it never reads as a changed one.
const orTimeout = other => error => error.policy === 'timeout' ? timeout() : other(error);
const hash = value => createHash('sha256').update(value).digest('hex');
const headOf = root => git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).pipe(
  Effect.map(value => value.trim()), Effect.catchIf(error => error.code === 1, () => Effect.succeed(null)),
  Effect.mapError(error => error.code === 'ETIMEDOUT' ? timeout() : unavailable()),
);

function candidateGraph(reader, query) {
  return reader.worldGraph({ paths: query.paths, head: query.head }).pipe(Effect.flatMap(graph => {
    if (graph.state === 'stale' || (query.generation !== undefined && graph.generation !== query.generation))
      return Effect.fail(stale());
    return graph.state === 'partial' ? Effect.succeed(graph) : Effect.fail(unavailable());
  }));
}

export function dashboardProjectMethods(projects, useReader, run, invalidInput, store) {
  const policyOf = root => makeReadPolicy(root, projects.checkouts.findLast(row => row.root === root)?.projectFolder);
  const read = (schema, operation, folders = false) => run((input) => Effect.gen(function* () {
    const { projectId, checkoutId, ...query } = yield* Schema.decodeUnknownEffect(schema,
      { onExcessProperty: 'error' })(input).pipe(Effect.mapError(invalidInput));
    const selection = { projectId, checkoutId };
    const { root, git } = yield* projects.authorize(selection);
    // A folder without Git has names and sizes. Nothing else could be tied to a revision.
    if (!git && !folders) return yield* unavailable();
    const answer = yield* Effect.result(useReader(root, reader => reader.checkoutId === checkoutId
      ? operation(reader, query, root) : Effect.fail(unavailable())));
    yield* projects.authorize(selection);
    return { ...(yield* Effect.fromResult(answer)), ...selection };
  }));

  // Settle every authorized checkout together, in a fixed order, so each tab
  // and device of this listener reads one map. `store` keeps it for the next one.
  const placeIds = { get: id => projects.checkouts.find(row => row.checkoutId === id)?.placeId };
  let places = new Map(), loaded = !store;
  const settled = Semaphore.makeUnsafe(1);
  const census = root => useReader(root, reader => reader.survey({ directory: '', offset: 0, branches: false }))
    .pipe(Effect.map(page => page.count));
  const land = run(input => Effect.gen(function* () {
    const { more, ...selection } = yield* Schema.decodeUnknownEffect(landInput, { onExcessProperty: 'error' })(input)
      .pipe(Effect.mapError(invalidInput));
    const { checkoutId } = selection;
    const { root } = yield* projects.authorize(selection);
    // Settled land changes only when `more` is asked for, so it never waits for another project's count.
    if (more || !places.has(placeIds.get(checkoutId))) yield* settled.withPermits(1)(Effect.gen(function* () {
      if (!loaded) {
        places = yield* store.places.pipe(Effect.mapError(unavailable));
        loaded = true;
      }
      const held = places.get(placeIds.get(checkoutId));
      if (held && !more) return;
      const counts = new Map([[checkoutId, yield* census(root)]]);
      // One checkout that cannot be counted must not hold up the others. It is settled when it is asked for.
      // Members are settled as they are asked for, nearest first. A project can hold many, and
      // listing them starts several Git processes for each, so a member never asks for the list.
      const inner = projects.checkouts.some(row => row.checkoutId === checkoutId && row.inner);
      if (!held && !inner) for (const row of yield* projects.list()) {
        if (row.within || places.has(placeIds.get(row.checkoutId)) || counts.has(row.checkoutId)) continue;
        const count = yield* Effect.option(Effect.flatMap(projects.authorize(row), identity => census(identity.root)));
        if (count._tag === 'Some') counts.set(row.checkoutId, count.value);
      }
      const plan = saved => {
        const known = keepShown(saved, places);
        const coast = landCoast();
        // Land of checkouts that need nothing new only has to stay clear.
        const counted = new Set([...counts.keys()].map(id => placeIds.get(id)));
        for (const [id, claim] of known) coast.adopt(id, counted.has(id) ? claim : undefined, claimMark(claim));
        const next = new Map(known);
        for (const asked of [...counts.keys()].sort()) {
          const id = placeIds.get(asked);
          const claim = known.get(id);
          // Another dashboard may already have added the annex this page needs.
          const grow = !!more && asked === checkoutId && landRows(claim?.land ?? []) <= landRows(held?.land ?? []);
          if (claim && !grow) continue;
          coast.adopt(id, coast.propose(id, counts.get(asked), 0, grow, inner && asked === checkoutId));
          next.set(id, coast.get(id));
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
      const offset = located < 0 ? input.offset : page.entries[located].ordinal - located;
      return {
        ...page, directory: input.directory,
        current: offset > 0 ? surveyCursor(page.generation, offset) : null,
        previous: offset > 12 ? surveyCursor(page.generation, offset - 12) : null,
        tips: page.tips.map(tip => ({ ...tip, checkoutId: tip.current ? reader.checkoutId : null, worktree: null })),
        coverage: { files: page.count, entries: page.total, partial: page.partial },
      };
    }), true),
    routes: read(addressed(route), (reader, query) => candidateGraph(reader, query)),
    places: read(placesInputFor({ projectId: sha256Hex }), (reader, query, root) => Effect.gen(function* () {
      if (query.path) {
        // The policy classifies a link by its target. The reader names a listed link without
        // opening it, says why a listed file is missing, and refuses a path that is not a file.
        const entry = yield* policyOf(root).pipe(Effect.flatMap(policy => policy.inspect(query.path)),
          Effect.catchIf(error => error.policy === 'timeout' || error.reason === 'invalid-input',
            error => Effect.succeed({ class: error.policy === 'timeout' ? 'timeout' : 'missing' })));
        if (entry.class === 'timeout') return { state: 'unavailable', cause: 'timeout' };
        if (!entry.link && !['tracked', 'untracked', 'missing'].includes(entry.class)) return { state: 'unavailable' };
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
        return { state: 'boundary', path: range.path, head, reason: entry.class };
      }
      const result = yield* Effect.result(readSourceRange(range, () => policy.read(entry)));
      if (Result.isFailure(result)) {
        if (digest !== undefined || via) return yield* stale();
        const error = result.failure;
        if (error.reason !== 'binary' && error.reason !== 'out-of-range' && error.policy !== 'too-large') return yield* error;
        return { state: 'unsupported', path: range.path, head, reason: error.policy ?? error.reason,
          ...(error.totalLines !== undefined && { totalLines: error.totalLines }) };
      }
      const body = result.success;
      if (digest !== undefined && body.digest !== digest) return yield* stale();
      const answer = yield* Effect.option(reader.projectCode({ operation: 'symbols', filePath: range.path, limit: 100 }));
      let symbols = [], coverage = { state: 'unsupported', limited: false, unresolved: 0 };
      if (answer._tag === 'Some') {
        const data = answer.value;
        if (data.state === 'stale') return yield* stale();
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
      return { state: 'source', ...body, head, generation: hash(JSON.stringify([reader.checkoutId, head, range.path, body.digest])),
        symbols, coverage };
    }).pipe(Effect.mapError(orTimeout(error => error)))),
  };
}
