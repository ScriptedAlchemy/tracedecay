import { useEffect, useMemo, useState } from 'react';
import type { ProjectWork, RepositoryEntry, RepositoryGraph, RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';
import { observedTravel } from './travel.ts';
import { warningsByPlot, worldMap } from './worldmap.ts';

/** Whether two answers describe the same bytes. A generation is the fingerprint of the sources it read. */
export const sameReading = (a: RepositoryGraph | undefined, b: RepositoryGraph | undefined) => a === b ||
  (!!a?.generation && a.generation === b?.generation && a.checkoutId === b.checkoutId && a.head === b.head);

export function useWorldMap(
  scope: string, address: string, value: RepositorySurvey | undefined,
  entries: readonly RepositoryEntry[], people: readonly Resident[], readGraph: ProjectWork['readGraph'],
) {
  const [reviewScope, setReviewScope] = useState<string>();
  const owner = JSON.stringify([scope, value?.checkoutId]);
  const enabled = !!readGraph && !!value && owner === reviewScope;
  const graphQuery = useMemo(() => value && entries.length ? {
    paths: entries.map(entry => entry.path), checkoutId: value.checkoutId, head: value.head,
    ...(value.source === 'indexed' && { projectId: value.projectId, generation: value.generation }),
    ...(enabled && { reviewUnused: true }),
  } : undefined, [value, entries, enabled]);
  const graphRequest = useMemo(() => readGraph && graphQuery
    ? { query: graphQuery, read: readGraph, identity: JSON.stringify([address, graphQuery.paths]),
      question: JSON.stringify([address, graphQuery]) } : undefined,
  [readGraph, graphQuery, address]);
  const [graphReading, setGraphReading] = useState<{ request: NonNullable<typeof graphRequest>; graph: RepositoryGraph }>();
  const [readingGraph, setReadingGraph] = useState(false);
  const [finishedGraph, setFinishedGraph] = useState<typeof graphRequest>();
  useEffect(() => {
    setReadingGraph(false);
    setFinishedGraph(undefined);
    if (!graphRequest) {
      setGraphReading(undefined);
      return;
    }
    const controller = new AbortController();
    setReadingGraph(true);
    void graphRequest.read(graphRequest.query, controller.signal).then(graph => {
      if (!controller.signal.aborted) setGraphReading({ request: graphRequest, graph });
    }, () => {
      if (!controller.signal.aborted) setGraphReading(undefined);
    }).finally(() => {
      if (!controller.signal.aborted) { setReadingGraph(false); setFinishedGraph(graphRequest); }
    });
    return () => controller.abort();
  }, [graphRequest]);
  // Every file event surveys the street again. Until the same question is answered again, its last answer
  // stands, so an open link stays open. Another commit, file list or reader starts without one.
  const graph = graphRequest && graphReading?.request.read === graphRequest.read &&
    graphReading.request.question === graphRequest.question ? graphReading.graph : undefined;
  const traffic = useMemo(() => observedTravel(people, entries, {
    scope, checkoutId: value?.checkoutId ?? null, branch: value?.branch ?? null,
  }), [people, entries, scope, value?.checkoutId, value?.branch]);
  const world = useMemo(() => worldMap(entries, value, graph, traffic, scope), [entries, value, graph, traffic, scope]);
  const graphPending = !!graphRequest && finishedGraph !== graphRequest;
  const rechecking = graphPending && graphReading?.request.identity === graphRequest.identity;
  const sameReader = rechecking && graphReading.request.read === graphRequest.read;
  const current = enabled && world.generation && !graphPending ? graph : undefined;
  const plots = useMemo(() => warningsByPlot(entries, current?.unused), [entries, current]);
  const review = { enabled, available: !!graphRequest, pending: graphPending, graph: current, plots,
    toggle: () => setReviewScope(enabled ? undefined : owner) };
  return { graph, world, traffic, readingGraph, graphPending, rechecking, sameReader, review };
}
