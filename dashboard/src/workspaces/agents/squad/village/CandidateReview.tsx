import { useState } from 'react';
import type { ProjectWork, RepositoryGraph, UnusedCandidate } from '../model.ts';
import type { useWorldMap } from './useWorldMap.ts';

export type Review = ReturnType<typeof useWorldMap>['review'];

export function warningLabel(rows: readonly UnusedCandidate[]) {
  return `${rows.length} unused candidate${rows.length === 1 ? '' : 's'}`;
}

export function ReviewToggle({ review }: { review: Review }) {
  if (!review.available) return null;
  return <>
    <button type="button" aria-pressed={review.enabled} onClick={review.toggle}>Code warnings</button>
    {review.enabled && <small aria-live="polite">{review.pending ? 'Checking code…' :
      !review.graph?.unused ? 'Review unavailable' :
      review.plots.size ? '⚠ Review marked gates' : review.graph.unused.limited ? 'Review incomplete' : 'No warnings shown in this partial view'}</small>}
    {review.enabled && review.graph?.unused && !review.plots.size && (
      <details className="td-street-search td-street-coverage">
        <summary>Review scope</summary>
        <div><ReviewScope graph={review.graph} /></div>
      </details>
    )}
  </>;
}

function ReviewScope({ graph }: { graph: RepositoryGraph }) {
  const { filesIndexed, filesListed, limitations } = graph.coverage;
  return <>
    <small>Partial sample · TraceDecay has read {filesIndexed} of {filesListed} files.</small>
    {limitations.map(note => <small key={note}>{note}</small>)}
    {graph.unused?.limited && <small>Some review results were withheld.</small>}
  </>;
}

export function CandidateReview({ review, path, inspect }: {
  review: Review;
  path: string;
  inspect: ProjectWork['inspectPath'];
}) {
  const rows = review.plots.get(path);
  const graph = review.graph;
  if (!rows || !graph?.unused) return null;
  return <PlotReview key={JSON.stringify([path, graph.generation])} graph={graph} rows={rows} inspect={inspect} />;
}

function PlotReview({ graph, rows, inspect }: {
  graph: RepositoryGraph;
  rows: readonly UnusedCandidate[];
  inspect: ProjectWork['inspectPath'];
}) {
  const pageSize = 20;
  const [page, setPage] = useState(0);
  const pages = Math.ceil(rows.length / pageSize);
  const index = Math.min(page, pages - 1);
  if (!graph.unused) return null;
  return <details className="td-code-review">
    <summary>⚠ {warningLabel(rows)}</summary>
    <small>{graph.head?.slice(0, 10) ?? 'Working tree'} · {graph.generation?.slice(-10)}</small>
    <ReviewScope graph={graph} />
    {pages > 1 && <div>
      <button type="button" disabled={index === 0} onClick={() => setPage(index - 1)}>Previous</button>
      {' '}{index + 1} / {pages}{' '}
      <button type="button" disabled={index === pages - 1} onClick={() => setPage(index + 1)}>Next</button>
    </div>}
    {rows.slice(index * pageSize, (index + 1) * pageSize).map(row => {
      const label = `${row.name} · ${row.path}:${row.startLine}`;
      return <div key={row.id}>
        {inspect && row.path === row.path.trim()
          ? <button type="button" onClick={() => inspect(row.path)}>Inspect {label}</button>
          : <code>{label}</code>}
      </div>;
    })}
  </details>;
}
