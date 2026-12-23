import type { FeatureOperation } from '@t3tools/plugin-api/feature';
import type { FeatureClient, FeatureReadScope } from '@t3tools/plugin-api/feature-client';
import type { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import type { ProjectWork } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { noteMap, noticeScope } from './mapNotice.ts';
import { identity, projectGraph, projectPlaces, projectSurvey, threadGraph, threadPlaces, threadSurvey } from './schema.ts';

export type WorldReaders = Required<Pick<ProjectWork, 'readMap' | 'readPlaces' | 'readGraph'>>;

export function bindWorldReaders(
  client: FeatureClient, scope: FeatureReadScope, repository?: string, onDenied?: () => void,
): WorldReaders {
  const operations = 'threadId' in scope
    ? { map: threadSurvey, places: threadPlaces, graph: threadGraph }
    : { map: projectSurvey, places: projectPlaces, graph: projectGraph };
  const selected = repository === undefined ? undefined : { repository };

  async function invoke<Input, Output>(
    operation: FeatureOperation<Input, Output, FeatureProjectStorageError>, input: Input, signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const result = await client.invoke(identity, operation, input, { scope, signal, deadlineMs: 20000 });
    signal.throwIfAborted();
    if (!result.ok && (result.code === 'forbidden' || result.code === 'invalid-scope')) onDenied?.();
    return result;
  }

  return {
    async readMap(query, signal) {
      const result = await invoke(operations.map, { ...query, ...selected }, signal);
      // A search or a branch list shows no doors, so it says nothing about the map.
      if (!query.search && !query.filesOnly && !query.branches) noteMap(noticeScope(scope.environmentId, scope.projectId), result);
      if (!result.ok) throw new Error('Repository map unavailable', { cause: result });
      return result.value;
    },
    async readPlaces(query, signal) {
      const result = await invoke(operations.places, { ...query, ...selected }, signal);
      return result.ok ? result.value
        : { state: 'unavailable', ...(result.code === 'deadline' && { cause: 'timeout' as const }) };
    },
    async readGraph(query, signal) {
      const result = await invoke(operations.graph, { ...query, ...selected }, signal);
      if (!result.ok) throw new Error('TraceDecay graph unavailable', { cause: result });
      return result.value;
    },
  };
}
