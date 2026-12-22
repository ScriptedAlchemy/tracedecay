import * as Effect from 'effect/Effect';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as savedMaps from '../src/savedMaps.ts';

/**
 * One T3 process and its project worker over `records`, with T3's rules for
 * revisions and limits. projectMapHost.test.mjs runs the real storage. Two
 * hosts are two processes only if each has its own `maps` module. `replied`
 * runs after the reader's answer and before the host acts on it. `listed` names
 * the other repositories of the project.
 */
export function mapHost(records, directory, { projectId = 'p', environmentId = 'local', before = () => {}, maps: { keepMaps, readPlaced } = savedMaps, replied = () => {}, listed = () => [] } = {}) {
  const fail = reason => Effect.fail(new FeatureProjectStorageError({ reason }));
  const storage = {
    read: (_, key) => Effect.sync(() => ({ revision: records.revision, record: records.rows.has(key) ? { key, schemaVersion: 1, value: records.rows.get(key) } : null })),
    list: (_, { prefix, limit = 32, cursor }) => Effect.suspend(() => {
      if (cursor && cursor.revision !== records.revision) return fail('conflict');
      const keys = [...records.rows.keys()].filter(key => key.startsWith(prefix) && key > (cursor?.afterKey ?? '')).sort();
      const page = keys.slice(0, limit);
      return Effect.succeed({ revision: records.revision, records: page.map(key => ({ key, schemaVersion: 1, value: records.rows.get(key) })),
        complete: page.length === keys.length, nextCursor: { revision: records.revision, afterKey: page.at(-1), prefix } });
    }),
  };
  const writer = { commit: (_, input) => Effect.suspend(() => {
    const refused = before(input);
    if (refused) return fail(refused);
    if (input.expectedRevision !== records.revision) return fail('conflict');
    if (input.changes.length > 64 || JSON.stringify(input).length > 262_144 ||
      input.changes.some(({ value = null }) => Buffer.byteLength(JSON.stringify(value)) > 65_536)) return fail('invalid-record');
    for (const { type, key, value } of input.changes) {
      if (type === 'put') records.rows.set(key, JSON.parse(JSON.stringify(value)));
      else records.rows.delete(key);
    }
    return Effect.succeed({ revision: ++records.revision, replayed: false });
  }) };
  const provide = effect => effect.pipe(Effect.provideService(FeatureProjectStorage, storage), Effect.provideService(FeatureProjectStorageWriter, writer),
    Effect.provideService(FeatureServiceInvocation, {}),
    Effect.provideService(FeatureProjectWorker, { project: { environmentId, projectId }, generation: 'g', cache: { directory, retention: 'derived' } }));
  const controller = new AbortController();
  const stopped = Effect.runPromise(provide(Effect.scoped(keepMaps)), { signal: controller.signal }).catch(() => {});
  return {
    provide,
    /** A page of a worker, as the plugin's own operations read it. An absent member is a repository that a thread selected. */
    page: (reader, survey, { member = 'project', worktree = null, root } = {}) => Effect.runPromise(provide(readPlaced({ environmentId, projectId }, member ?? undefined,
      { environmentId, directory: '', offset: 0, branches: false, ...survey },
      input => Effect.tryPromise(async () => {
        const reply = await reader.query({ worktreePath: worktree, ...(root && { repositoryRoot: root }), input });
        await replied(reply);
        return reply;
      }),
      Effect.try(listed).pipe(Effect.map(roots => roots.map(root => input => Effect.tryPromise(() => reader.query({ worktreePath: null, repositoryRoot: root, input })))))))),
    async close() { controller.abort(); await stopped; },
  };
}
export const noRecords = () => ({ revision: 0, rows: new Map() });
/** The heads in storage, by record key. */
export const headsIn = ({ rows }) => new Map([...rows].filter(([key]) => key.startsWith('map:')));
