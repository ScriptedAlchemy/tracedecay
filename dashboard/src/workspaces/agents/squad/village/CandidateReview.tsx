import { useState } from 'react';
import type { ProjectWork, RepositoryGraph, UnmountedFile, UnusedCandidate } from '../model.ts';
import type { useWorldMap } from './useWorldMap.ts';

export type Review = ReturnType<typeof useWorldMap>['review'];
type Warning = UnusedCandidate | UnmountedFile;

export function warningLabel(rows: readonly Warning[]) {
  const files = rows.filter(row => 'manifest' in row).length;
  const symbols = rows.length - files;
  return [symbols && `${symbols} unused candidate${symbols === 1 ? '' : 's'}`,
    files && `${files} unmounted file${files === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
}

export function WarningMark({ rows }: { rows: readonly Warning[] | undefined }) {
  if (!rows) return null;
  const label = warningLabel(rows);
  return <mark role="img" aria-label={label} title={label}>⚠ {rows.length}</mark>;
}

export function ReviewToggle({ review }: { review: Review }) {
  if (!review.available) return null;
  return <>
    <button type="button" aria-pressed={review.enabled} onClick={review.toggle}>Code warnings</button>
    {review.enabled && <small aria-live="polite">{review.pending ? 'Checking code…' :
      !review.graph?.unused ? 'Review unavailable' :
      review.plots.size ? '⚠ Review marked gates' : review.graph.unused.limited ? 'Review incomplete' : 'No warnings shown in this partial view'}</small>}
  </>;
}

function scope(graph: RepositoryGraph) {
  const { filesIndexed, filesListed, limitations } = graph.coverage;
  return graph.unused?.unmounted !== undefined ? limitations.join(' ') :
    `Partial sample · ${filesIndexed} of ${filesListed} listed files indexed (64 files, 512 KiB max). ` +
    'Checks up to 200 private functions or Java methods. Each candidate has no observed use and one whole-word match in Git-visible text. ' +
    'Comments can hide candidates. Dynamic callers and concurrent edits can be missed. Mount status is unknown.';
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
  rows: readonly Warning[];
  inspect: ProjectWork['inspectPath'];
}) {
  const pageSize = 20;
  const [page, setPage] = useState(0);
  const pages = Math.ceil(rows.length / pageSize);
  const index = Math.min(page, pages - 1);
  if (!graph.unused) return null;
  return <details className="td-code-review">
    <summary>⚠ {warningLabel(rows)}</summary>
    <small>{graph.unused.unmounted !== undefined ? 'Indexed graph' : graph.head?.slice(0, 10) ?? 'Working tree'} · {graph.generation?.slice(0, 10)}</small>
    <small>{scope(graph)} {graph.unused.limited && 'Some review results were withheld.'}</small>
    {graph.unused.unmounted !== undefined && rows.some(row => 'name' in row) &&
      <small>No indexed incoming references. External or dynamic callers may be missing.</small>}
    {pages > 1 && <div>
      <button type="button" disabled={index === 0} onClick={() => setPage(index - 1)}>Previous</button>
      {' '}{index + 1} / {pages}{' '}
      <button type="button" disabled={index === pages - 1} onClick={() => setPage(index + 1)}>Next</button>
    </div>}
    {rows.slice(index * pageSize, (index + 1) * pageSize).map(row => {
      const label = 'name' in row ? `${row.name} · ${row.path}:${row.startLine}` : row.path;
      return <div key={'name' in row ? row.id : JSON.stringify([row.path, row.manifest])}>
        {inspect && row.path === row.path.trim()
          ? <button type="button" onClick={() => inspect(row.path)}>Inspect {label}</button>
          : <code>{label}</code>}
        {'manifest' in row && <small>No static path from a declared build root · {row.ecosystem} · {row.package} · {row.manifest}</small>}
      </div>;
    })}
  </details>;
}
