import type { FeatureOperation } from '@t3tools/plugin-api/feature';
import type { FeatureClient, FeatureReadScope } from '@t3tools/plugin-api/feature-client';
import { FileAccessError, type ProjectWork } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { queryFailure } from './core/queryFailure.ts';
import { noticeScope, readingMap } from './mapNotice.ts';
import { identity, projectGraph, projectPlaces, projectSurvey, threadGraph, threadPlaces, threadSurvey } from './schema.ts';

export type WorldReaders = Required<Pick<ProjectWork, 'readMap' | 'readPlaces' | 'readGraph'>>;

export function bindWorldReaders(
  client: FeatureClient, scope: FeatureReadScope,
  selected?: { readonly repository: string } | { readonly worktree: string }, onDenied?: () => void,
): WorldReaders {
  const operations = 'threadId' in scope
    ? { map: threadSurvey, places: threadPlaces, graph: threadGraph }
    : { map: projectSurvey, places: projectPlaces, graph: projectGraph };

  async function invoke<Input, Output, Failure>(
    operation: FeatureOperation<Input, Output, Failure>, input: Input, signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const result = await client.invoke(identity, operation, input, { scope, signal, deadlineMs: 20000 });
    signal.throwIfAborted();
    if (!result.ok && (result.code === 'forbidden' || result.code === 'invalid-scope')) onDenied?.();
    return result;
  }

  return {
    async readMap(query, signal) {
      // A search or a branch list shows no doors, so it says nothing about the map.
      const note = !query.search && !query.filesOnly && !query.branches
        ? readingMap(noticeScope(scope.environmentId, scope.projectId)) : undefined;
      const result = await invoke(operations.map, { ...query, ...selected }, signal);
      if (note) note(result);
      if (!result.ok) {
        const denied = result.code === 'forbidden' || (result.pluginError && 'state' in result.pluginError && result.pluginError.state === 'forbidden');
        throw new (denied ? FileAccessError : Error)('Repository map unavailable', { cause: result });
      }
      return result.value;
    },
    async readPlaces(query, signal) {
      const result = await invoke(operations.places, { ...query, ...selected }, signal);
      return result.ok ? result.value
        : queryFailure(result.code === 'deadline' ? 'timeout' : 'internal');
    },
    async readGraph(query, signal) {
      const result = await invoke(operations.graph, { ...query, ...selected }, signal);
      if (!result.ok) throw new Error('TraceDecay graph unavailable', { cause: result });
      return result.value;
    },
  };
}
