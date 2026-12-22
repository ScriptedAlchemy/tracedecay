// One T3 server process on a data folder, for projectMapHost.test.mjs. It runs
// the steps in TD_MAP_SESSION and writes their answers to the named file.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { fixtureHost } from './fixtureHost.mjs';

const { data, output, steps } = JSON.parse(process.env.TD_MAP_SESSION);

const host = await fixtureHost({ after() {} }, 'alpha', undefined, data);
const at = DateTime.makeUnsafe('2026-12-02T00:00:00Z'), iso = DateTime.formatIso(at);
let requests = 0;
const invoke = (scope, operationId, input) => Effect.gen(function* () {
  const runtime = yield* host.Runtime.FeatureRuntime;
  const { value } = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
    requestId: 'map-' + process.pid + '-' + ++requests, deadlineMs: 30_000, input,
    scope: { environmentId: host.environmentId, ...scope } }, host.principal);
  return value;
});
/** The worker needs a moment after a start. Only a refused map is final. */
const patient = effect => Effect.gen(function* () {
  for (let attempt = 0; ; attempt++) {
    const result = yield* Effect.result(effect);
    if (result._tag === 'Success') return { value: result.success };
    const reason = result.failure.pluginError?.reason ?? result.failure.code;
    if (reason === 'incompatible' || attempt === 40) return { error: reason };
    yield* Effect.sleep('250 millis');
  }
});
const projectEvent = (projectId, type, payload) => Effect.gen(function* () {
  const commandId = type + '-' + projectId + '-' + process.pid + '-' + ++requests;
  yield* (yield* host.Sink.EventSinkV2).commitProjectCommand({ commandId, projectId, commandType: type, acceptedAt: at, event: {
    eventId: commandId, aggregateKind: 'project', aggregateId: projectId, commandId, causationEventId: null, correlationId: null,
    metadata: {}, occurredAt: iso, type, payload: { projectId, ...payload } } });
});
const pageOf = (project, directory = '') => patient(invoke({ type: 'project', projectId: project }, 'project-map', { directory, offset: 0, branches: false }));
const actions = {
  /** Open the first page only, and say if its places are not kept. */
  show: ({ project }) => Effect.map(pageOf(project), ({ value, error }) => ({ ...(error && { error }), ...(value?.unkept && { unkept: value.unkept }) })),
  /** Replace a third of the files in each round and open a page. New files keep to one folder for four rounds, then to the next. */
  churn: ({ project, root, files, rounds }) => Effect.gen(function* () {
    let live = [];
    const write = path => mkdir(dirname(join(root, path)), { recursive: true }).then(() => writeFile(join(root, path), ''));
    let next = 0;
    const arrive = (count, round) => Array.from({ length: count }, () => { live.push(`busy/d${(round >> 2) % 3}/f${next++}.ts`); return write(live.at(-1)); });
    yield* Effect.promise(() => Promise.all(arrive(files, 0)));
    for (let round = 0; round <= rounds; round++) {
      const { value, error } = yield* pageOf(project);
      if (error || value.unkept) return { error, unkept: value?.unkept, round };
      const left = live.filter((_, i) => i % 3 === round % 3);
      yield* Effect.promise(() => Promise.all(left.map(path => rm(join(root, path)))));
      live = live.filter((_, i) => i % 3 !== round % 3);
      yield* Effect.promise(() => Promise.all(arrive(left.length, round + 1)));
    }
    return {};
  }),
  create: ({ project, root }) => host.createProjectAt(project, root),
  track: ({ project, folders }) => projectEvent(project, 'project.meta-updated', { trackedFolders: folders, updatedAt: iso }),
  remove: ({ project }) => projectEvent(project, 'project.deleted', { deletedAt: iso }),
  thread: ({ project, thread, worktreePath }) => Effect.gen(function* () {
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated({ projectId: project, threadId: thread }, { worktreePath })] });
  }),
  repositories: ({ project }) => Effect.map(patient(invoke({ type: 'project', projectId: project }, 'project-repositories', {})), ({ value }) => value.repositories),
  land: ({ project }) => patient(invoke({ type: 'project', projectId: project }, 'project-land', {})),
  /** The lot of every file directly inside a folder. */
  doors: ({ project, thread, folder = 'src', repository }) => Effect.gen(function* () {
    const scope = thread ? { projectId: project, threadId: thread } : { type: 'project', projectId: project };
    const lots = {};
    let unkept;
    for (let offset = 0, total = 1; offset < total; offset += 12) {
      const { value, error } = yield* patient(invoke(scope, thread ? 'checkout-map' : 'project-map',
        { directory: folder, offset, branches: false, ...(repository && { repository }) }));
      if (error) return { error };
      total = value.total;
      unkept ??= value.unkept;
      for (const { path, parcel } of value.entries) if (parcel !== undefined) lots[path] = parcel;
    }
    return { lots, ...(unkept && { unkept }) };
  }),
};
const answers = await host.run(Effect.forEach(steps, ({ act, ...input }) => Effect.gen(function* () {
  const startedAt = performance.now();
  const answer = yield* actions[act](input);
  return { ...answer, ms: Math.round(performance.now() - startedAt) };
})));
await writeFile(output, JSON.stringify(answers));
process.exit(0);
