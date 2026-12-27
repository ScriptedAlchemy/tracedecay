import assert from 'node:assert/strict';
import type { FeatureProjectStorageError, FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { serverImports } from './fixtureHost.mjs';

type Infrastructure = Layer.Layer<unknown, unknown, unknown>;
type Storage = { reader: FeatureProjectStorage['Service']; writer: FeatureProjectStorageWriter['Service'] };
export type CommitInput = Parameters<Storage['writer']['commit']>[1];
type StorageHook = Effect.Effect<unknown, FeatureProjectStorageError> | undefined;
type Registry = {
  register(domain: { domain: { declaration: { localId: string } } }, services?: unknown, evidence?: unknown,
    storage?: Storage): Effect.Effect<void, unknown>;
};
type StorageHooks = {
  beforeRead?: ((collection: string) => StorageHook) | undefined;
  beforeCommit?: ((input: CommitInput) => StorageHook) | undefined;
  afterCommit?: ((input: CommitInput) => StorageHook) | undefined;
  commitError?: string;
};

function readRegistry(value: unknown): Registry {
  assert.ok(value && typeof value === 'object' && 'register' in value && typeof value.register === 'function');
  return value as Registry;
}

export async function taskStorage(domainId: string) {
  const { TaskRegistry } = await serverImports().load('plugins/TaskRegistry');
  const hooks: StorageHooks = {};
  const layer = (infrastructure: Infrastructure) => Layer.effectContext(Effect.gen(function* () {
    const context = yield* Layer.build(infrastructure);
    const tasks = readRegistry(Context.get(context, TaskRegistry));
    const wrapped: Registry = {
      ...tasks,
      register: (domain, services, evidence, storage) => tasks.register(domain, services, evidence,
        storage && domain.domain.declaration.localId === domainId ? {
          ...storage,
          reader: { ...storage.reader, read: (collection, key) =>
            Effect.suspend(() => hooks.beforeRead?.(collection) ?? Effect.void).pipe(
              Effect.andThen(storage.reader.read(collection, key))) },
          writer: { ...storage.writer, commit: (collection, input) =>
            Effect.suspend(() => hooks.beforeCommit?.(input) ?? Effect.void).pipe(
              Effect.andThen(storage.writer.commit(collection, input)),
              Effect.tapError(error => Effect.sync(() => { hooks.commitError = error.reason; })),
              Effect.tap(() => Effect.suspend(() => hooks.afterCommit?.(input) ?? Effect.void))) },
        } : storage),
    };
    return Context.add(context, TaskRegistry, wrapped);
  }));
  return Object.assign(hooks, { layer });
}
