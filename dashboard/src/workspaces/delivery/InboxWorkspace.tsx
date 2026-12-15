import { IdleInstrument } from '../../viz/scene/IdleInstrument';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { GitPullRequest } from 'lucide-react';
import {
  DeliveryAttentionSourceV1Schema,
  DeliveryProviderStateV1Schema,
  type DeliveryInboxPullRequestV1,
} from '../../contracts/generated.ts';
import { StateChip } from '../../ui/StateChip.tsx';
import { cn } from '../../ui/cn.ts';
import type { DeliveryContext } from './deliveryContext.ts';
import { GradeMark, ProviderStateChip } from './deliveryChrome.tsx';
import { inboxSelection, type DeliveryLocation } from './deliveryLocation.ts';
import {
  membershipGrade,
  membershipSourceClass,
  providerServes,
  providerStateSentence,
} from './evidence.ts';
import { omittedProjectsLabel, pullRequestNumberLabel } from './deliveryReading.ts';
import { activeAttention, edgesFor, projectFor } from './inboxFilter.ts';
import {
  attentionSourceLabel,
  PullRequestInspector,
  pullRequestStateKind,
} from './PullRequestInspector.tsx';
import { relatedAcrossProjects, umbrellasFor } from './umbrella.ts';
import { RepositoryTrack, Switchyard } from './Switchyard.tsx';
import { LaneField } from './LaneField.tsx';
import { laneZoom, zoomPatch } from './lanes.ts';
import './switchyard.css';

const canDraw = typeof ResizeObserver !== 'undefined' && typeof Path2D !== 'undefined';

const STATUS_OPTIONS = [
  ['open', 'Open'],
  ['merged', 'Merged'],
  ['closed', 'Closed'],
  ['draft', 'Draft'],
] as const;

export function InboxWorkspace({
  context,
  rows,
  selectedRow,
  localEvidence,
}: {
  context: DeliveryContext;
  rows: readonly DeliveryInboxPullRequestV1[];
  selectedRow: DeliveryInboxPullRequestV1 | null;
  localEvidence: ReactNode;
}) {
  const { inbox, location, umbrellas } = context;
  const scopedProject = projectFor(inbox, location.project);
  const related =
    location.project === null ? [] : relatedAcrossProjects(umbrellas, location.project);
  const field = location.layout === 'field';
  const detail = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const yard = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const close = () => context.navigate(inboxSelection(null));
  const selectedId = selectedRow?.id ?? null;
  const showView = selectedRow !== null || (rows.length > 0 ? canDraw : !localEvidence);
  useLayoutEffect(() => {
    if (!field) return;
    if (selectedId && detail.current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && yard.current?.contains(active) && !detail.current.contains(active)) {
        opener.current = active;
      }
      detail.current.focus();
      wasOpen.current = true;
    } else if (wasOpen.current) {
      wasOpen.current = false;
      const target = opener.current ?? yard.current?.querySelector<HTMLElement>('[role="listbox"]');
      if (document.activeElement === document.body) target?.focus();
      opener.current = null;
    }
  }, [field, selectedId]);

  return (
    <div ref={yard} className="td-yard">
      <InboxFilters context={context} />
      {location.pullRequest !== null && !selectedRow && (
        <p role="status" className="px-3 py-2 text-sm text-text-secondary">
          The selected pull request is absent from this inbox read.{' '}
          <button type="button" className="td-hit text-accent" onClick={close}>Clear selection</button>
        </p>
      )}
      {localEvidence}
      {inbox.pull_requests.length === 0 ? (
        localEvidence ? null : <EmptyInbox context={context} />
      ) : !field ? (
        <InboxTable context={context} rows={rows} related={related} />
      ) : (
        <>
          {showView ? (
            <div className="td-yard-view">
              {!rows.length ? (
                <p className="m-auto p-4 text-sm text-text-secondary">No admitted pull request matches the current filters.</p>
              ) : canDraw ? (
                <Switchyard context={context} rows={rows} selectedId={selectedId} onBack={close} />
              ) : null}
              {selectedRow ? (
                <div
                  ref={detail}
                  tabIndex={-1}
                  className="td-yard-detail border-l border-edge-subtle"
                  onKeyDown={event => { if (event.key === 'Escape') close(); }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 border-b border-edge-subtle px-3 text-xs">
                    <button type="button" className="td-hit text-accent" onClick={close}>← Back to inbox</button>
                    {!rows.some(row => row.id === selectedId) ? <span>Outside current filters</span> : null}
                  </div>
                  <PullRequestInspector key={selectedRow.id} context={context} row={selectedRow} />
                </div>
              ) : null}
            </div>
          ) : null}
          <details className="border-t border-edge-subtle text-xs text-text-secondary" open={!canDraw}>
            <summary>
              Pull requests · {rows.length}
              {scopedProject ? ` · ${related.length} related` : ''}
            </summary>
            <PullRequestQueue
              context={context}
              rows={rows}
              selectedId={selectedId}
              legend={scopedProject === null ? 'Admitted inbox' : `${scopedProject.label} · project PRs`}
            />
            {scopedProject === null ? null : <RelatedRail context={context} related={related} />}
          </details>
          <details className="border-t border-edge-subtle text-xs text-text-secondary">
            <summary>
              Observed time · {umbrellas.authority.state === 'served'
                ? `${umbrellas.umbrellas.length} umbrellas · ${umbrellas.authority.edges} correlating edges`
                : <span>correlation unavailable</span>}
            </summary>
            <div className="flex min-h-96 flex-col p-3">
              <InboxLanes context={context} rows={rows} selectedRow={selectedRow} />
            </div>
          </details>
        </>
      )}
    </div>
  );
}

function InboxFilters({ context }: { context: DeliveryContext }) {
  const { inbox, location, navigate } = context;
  const select =
    'min-h-[var(--touch-target-min)] border border-edge-subtle bg-surface-0 px-2 text-xs normal-case tracking-normal text-text-primary';
  const filters = [location.status, location.attention, location.provider, location.unresolvedOnly].filter(Boolean);
  const absent = inbox.projects.filter(project => !providerServes(project.provider_state)).length;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-edge-subtle px-3 py-1 text-xs text-text-secondary">
      <label className="min-w-0 max-w-full">
        <select
          aria-label="Project"
          className={cn(select, 'max-w-full')}
          value={location.project ?? ''}
          onChange={(event) => navigate({ project: event.currentTarget.value || null, ...inboxSelection(null) })}
        >
          <option value="">All registered projects</option>
          {location.project !== null && !projectFor(inbox, location.project) && (
            <option value={location.project} disabled>{location.project} · not in this inbox</option>
          )}
          {inbox.projects.map((project) => (
            <option key={project.project_id} value={project.project_id}>
              {project.label}
            </option>
          ))}
        </select>
      </label>
      <details className="min-w-0 max-w-full open:order-last open:w-full">
        <summary>Filters{filters.length ? ` · ${filters.length}` : ''} &amp; coverage</summary>
        <div className="flex flex-wrap items-end gap-3 py-2">
          <label className="flex max-w-full min-w-32 flex-col gap-1 text-3xs uppercase tracking-wider text-text-muted">
            Status
            <select
              aria-label="Status"
              className={select}
              value={location.status ?? ''}
              onChange={(event) =>
                navigate({ status: (event.currentTarget.value || null) as DeliveryLocation['status'] })
              }
            >
              <option value="">Any status</option>
              {STATUS_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex max-w-full min-w-48 flex-col gap-1 text-3xs uppercase tracking-wider text-text-muted">
            Attention source
            <select
              aria-label="Attention source"
              className={select}
              value={location.attention ?? ''}
              onChange={(event) =>
                navigate({
                  attention: (event.currentTarget.value || null) as DeliveryLocation['attention'],
                })
              }
            >
              <option value="">All attention sources</option>
              {DeliveryAttentionSourceV1Schema.options.map((source) => (
                <option key={source} value={source}>
                  {attentionSourceLabel(source)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex max-w-full min-w-40 flex-col gap-1 text-3xs uppercase tracking-wider text-text-muted">
            Provider state
            <select
              aria-label="Provider state"
              className={select}
              value={location.provider ?? ''}
              onChange={(event) =>
                navigate({
                  provider: (event.currentTarget.value || null) as DeliveryLocation['provider'],
                })
              }
            >
              <option value="">Any provider state</option>
              {DeliveryProviderStateV1Schema.options.map((state) => (
                <option key={state} value={state}>
                  {state.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-h-9 items-center gap-2 text-xs text-text-secondary">
            <input
              type="checkbox"
              className="td-check"
              checked={location.unresolvedOnly}
              onChange={(event) => navigate({ unresolvedOnly: event.currentTarget.checked })}
            />
            Unresolved only
          </label>
        </div>
        <ProjectStrip context={context} />
        <div className="flex flex-wrap gap-x-4 gap-y-1 py-2">
          <span>{inbox.projects.length} projects · {absent} without provider reads</span>
          <span>{inbox.pull_requests.length} admitted · {inbox.pull_requests.reduce((total, row) => total + activeAttention(row), 0)} active signals</span>
          {inbox.excluded_pull_requests > 0 ? (
            <p className="text-xs text-text-muted">
              {inbox.excluded_pull_requests} unrelated provider pull request
              {inbox.excluded_pull_requests === 1 ? '' : 's'} excluded
            </p>
          ) : null}
        </div>
      </details>
      {inbox.omitted_projects > 0 ? (
        <span>{omittedProjectsLabel(inbox)}</span>
      ) : null}
      <div className="ml-auto">
        <div role="group" aria-label="Layout" className="flex border border-edge-subtle">
          {(['field', 'table'] as const).map((layout) => (
            <button
              key={layout}
              type="button"
              aria-pressed={location.layout === layout}
              className={cn(
                'td-hit px-3 text-xs uppercase tracking-[0.08em]',
                location.layout === layout ? 'bg-surface-2 text-text-primary' : 'text-text-muted',
              )}
              onClick={() => navigate({ layout })}
            >
              {layout}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function ProjectStrip({ context }: { context: DeliveryContext }) {
  const { inbox, location, navigate } = context;
  return (
    <div className="flex flex-wrap gap-2 border-b border-edge-subtle px-3 py-2" aria-label="Registered projects">
      {inbox.projects.map((project) => (
        <button
          key={project.project_id}
          type="button"
          aria-pressed={location.project === project.project_id}
          className={cn(
            'flex min-h-[var(--touch-target-min)] max-w-full flex-wrap items-center gap-2 border border-transparent px-2 py-1 text-3xs hover:border-edge-subtle',
            location.project === project.project_id && 'border-edge-strong bg-surface-2',
          )}
          onClick={() =>
            navigate({ project: location.project === project.project_id ? null : project.project_id, ...inboxSelection(null) })
          }
        >
          <span className="font-medium text-text-primary">{project.label}</span>
          <ProviderStateChip state={project.provider_state} />
        </button>
      ))}
    </div>
  );
}

/** The inbox field: repositories as lanes over observed time, zoomed through
 * the URL scope (portfolio, repository, pull request). */
function InboxLanes({
  context,
  rows,
  selectedRow,
}: {
  context: DeliveryContext;
  rows: readonly DeliveryInboxPullRequestV1[];
  selectedRow: DeliveryInboxPullRequestV1 | null;
}) {
  const { inbox, location, navigate, umbrellas } = context;
  const focusProject = location.project ?? selectedRow?.project_id ?? null;
  return (
    <LaneField
      inbox={inbox}
      rows={rows}
      projection={umbrellas}
      zoom={laneZoom(location.project, selectedRow?.id ?? null)}
      focusProject={focusProject}
      selectedRowId={selectedRow?.id ?? null}
      onSelectRow={(row) => navigate(inboxSelection(row.id))}
      onZoom={(zoom) => navigate(zoomPatch(zoom, focusProject))}
    />
  );
}

function PullRequestQueue({
  context,
  rows,
  selectedId,
  legend,
}: {
  context: DeliveryContext;
  rows: readonly DeliveryInboxPullRequestV1[];
  selectedId: string | null;
  legend: string;
}) {
  const { inbox, navigate } = context;
  return (
    <section aria-label="Admitted pull requests" className="flex min-h-0 flex-1 flex-col">
      <header className="border-b border-edge-subtle px-3 py-2">
        <h2 className="td-title">{legend}</h2>
        <p className="mt-1 text-3xs text-text-muted">
          Provider rows appear only after an indexed-head join · {rows.length} shown
        </p>
      </header>
      {rows.length === 0 ? (
        <p className="p-3 text-3xs text-text-muted">No admitted pull request matches the current filters.</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-auto">
          {rows.map((row) => {
            const active = activeAttention(row);
            const project = projectFor(inbox, row.project_id);
            const grouped = umbrellasFor(context.umbrellas, row.id).length;
            return (
              <li key={row.id} className="border-b border-edge-subtle">
                <button
                  type="button"
                  aria-pressed={selectedId === row.id}
                  className={cn(
                    'relative flex min-h-16 w-full items-start gap-2 px-3 py-2 text-left hover:bg-surface-2',
                    selectedId === row.id && 'bg-surface-2',
                  )}
                  onClick={() => navigate(inboxSelection(row.id))}
                >
                  {selectedId === row.id ? (
                    <span aria-hidden className="absolute inset-y-0 left-0 w-[2px] bg-accent" />
                  ) : null}
                  <GitPullRequest className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block wrap-anywhere text-sm font-medium text-text-primary">
                      {row.pull_request.identity?.title ?? row.pull_request.label}
                    </span>
                    <span className="mt-1 block wrap-anywhere font-mono text-xs text-text-secondary">
                      {project?.label ?? row.project_id} · {row.pull_request.provider} {pullRequestNumberLabel(row.pull_request)} · {active} active
                      {grouped > 0 ? ` · ${grouped} umbrella${grouped === 1 ? '' : 's'}` : ''}
                    </span>
                  </span>
                  <StateChip kind={pullRequestStateKind(row.state)} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Cross-project pull requests correlated to the scoped project, each with
 * the basis and grade that placed it here. */
function RelatedRail({
  context,
  related,
}: {
  context: DeliveryContext;
  related: ReturnType<typeof relatedAcrossProjects>;
}) {
  const { inbox, navigate, umbrellas } = context;
  return (
    <section aria-label="Related pull requests" className="border-t border-edge-subtle">
      <header className="px-3 py-2">
        <h2 className="td-title">Correlated · other projects</h2>
        <p className="mt-1 text-3xs text-text-muted">
          {umbrellas.authority.state === 'served'
            ? `${related.length} qualified by a served basis`
            : 'correlation unavailable · no cross-PR edge served'}
        </p>
      </header>
      {related.length === 0 ? null : (
        <ul>
          {related.map(({ member, umbrella }) => (
            <li key={member.id} className="border-t border-edge-subtle">
              <button
                type="button"
                className="flex w-full flex-col gap-1 px-3 py-2 text-left hover:bg-surface-2"
                onClick={() => navigate(inboxSelection(member.id))}
              >
                <span className="wrap-anywhere text-xs text-text-primary">
                  {member.pullRequest.pull_request.identity?.title ?? member.pullRequest.pull_request.label}
                </span>
                <span className="flex flex-wrap items-center justify-between gap-2 font-mono text-3xs text-text-muted">
                  <span>
                    {projectFor(inbox, member.projectId)?.label ?? member.projectId} ·
                    {pullRequestNumberLabel(member.pullRequest.pull_request)}
                  </span>
                  <GradeMark grade={umbrella.grade} source={umbrella.source} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function InboxTable({
  context,
  rows,
  related,
}: {
  context: DeliveryContext;
  rows: readonly DeliveryInboxPullRequestV1[];
  related: ReturnType<typeof relatedAcrossProjects>;
}) {
  const { inbox, navigate, location } = context;
  const relatedIds = new Set(related.map((entry) => entry.member.id));
  const all = [...rows, ...related.map((entry) => entry.member.pullRequest)];
  return (
    <div className="min-h-64 flex-1 overflow-auto">
      <table className="w-full border-collapse text-xs" aria-label="Admitted pull requests table">
        <thead className="sticky top-0 bg-surface-1 text-left">
          <tr className="border-b border-edge-subtle">
            {['Pull request', 'Project', 'Provider state', 'Head state', 'Active attention', 'Correlation basis · grade', 'Scope', 'Destinations'].map(
              (heading) => (
                <th key={heading} scope="col" className="td-legend px-3 py-2 font-normal">
                  {heading}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {all.map((row) => {
            const project = projectFor(inbox, row.project_id);
            const edges = edgesFor(inbox, row);
            return (
              <tr
                key={row.id}
                className={cn('border-b border-edge-subtle align-top', location.pullRequest === row.id && 'bg-surface-2')}
              >
                <td className="px-3 py-2">
                  <button
                    type="button"
                    className="td-hit text-left text-text-primary hover:underline"
                    onClick={() => navigate({ ...inboxSelection(row.id), layout: 'field' })}
                  >
                    {pullRequestNumberLabel(row.pull_request)} {row.pull_request.identity?.title ?? row.pull_request.label}
                  </button>
                </td>
                <td className="px-3 py-2 font-mono text-3xs text-text-secondary">{project?.label ?? row.project_id}</td>
                <td className="px-3 py-2">
                  {project === null ? '—' : <ProviderStateChip state={project.provider_state} />}
                </td>
                <td className="px-3 py-2">
                  <StateChip kind={pullRequestStateKind(row.state)} />
                </td>
                <td className="px-3 py-2 font-mono text-3xs" data-cell="numeric">
                  {activeAttention(row)} / {row.attention.length}
                </td>
                <td className="px-3 py-2">
                  <ul className="space-y-1">
                    {edges.map((edge) => (
                      <li key={edge.id}>
                        <GradeMark grade={membershipGrade(edge.basis)} source={membershipSourceClass(edge.basis)} />
                      </li>
                    ))}
                  </ul>
                </td>
                <td className="px-3 py-2 font-mono text-3xs text-text-muted">
                  {relatedIds.has(row.id) ? 'correlated · other project' : 'in scope'}
                </td>
                <td className="px-3 py-2">
                  <span className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="text-accent hover:underline"
                      onClick={() => navigate({ ...inboxSelection(row.id), mode: 'journey' })}
                    >
                      Journey
                    </button>
                    <button
                      type="button"
                      className="text-accent hover:underline"
                      onClick={() => navigate({ ...inboxSelection(row.id), mode: 'review' })}
                    >
                      Review
                    </button>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Zero admitted pull requests, told apart: provider absent versus a real
 * complete-zero join. Neither is a blank list. */
function EmptyInbox({ context }: { context: DeliveryContext }) {
  const { inbox } = context;
  if (inbox.projects.length === 0 && inbox.omitted_projects > 0) {
    return (
      <IdleInstrument station="delivery" title="Every registered project was omitted">
        <StateChip kind="partial" detail={inbox.registry_state === 'partial'
          ? 'The registry read was truncated. No checkout was admitted.'
          : 'No checkout was admitted. Projects may be unmounted or lack an indexed head.'} />
        <p>Pull requests need an indexed checkout. This is not an empty inbox.</p>
      </IdleInstrument>
    );
  }
  const projects = inbox.projects.filter(project =>
    context.location.project === null || context.location.project === project.project_id);
  const notServing = projects.filter((project) => !providerServes(project.provider_state));
  if (!projects.length) {
    return (
      <IdleInstrument station="delivery" title={context.location.project ? 'Project not in this inbox' : 'No admitted pull requests'}>
        <StateChip kind={context.location.project ? 'unknown' : 'complete_zero_findings'}
          detail="No indexed checkout is available in this scope." />
      </IdleInstrument>
    );
  }
  const unavailable = notServing.length === projects.length;
  const states = [...new Set(projects.map(project => project.provider_state))];
  const notConfigured = states.every(state => state === 'not_configured' || state === 'not_published');
  const incomplete = inbox.omitted_projects > 0 || projects.some(project => project.provider_state !== 'ready');
  return (
    <>
      {canDraw ? <RepositoryTrack context={context} projects={projects} /> : null}
      <div className="border-t border-edge-subtle px-4 py-3 text-sm text-text-secondary">
        <h2 className="font-semibold text-text-primary">
          {unavailable
            ? notConfigured ? 'Provider not configured' : 'Provider reads unavailable'
            : incomplete ? 'No admitted pull requests in available coverage' : 'No admitted pull requests'}
        </h2>
        {unavailable ? <p>No admitted pull requests</p> : null}
        <p className="mt-1 text-xs">
          {incomplete
            ? states.map(providerStateSentence).join(' ')
            : 'The registry and indexed-head join completed with no admitted pull requests.'}
        </p>
        {notServing.length ? (
          <a href="/settings" className="td-hit mt-1 text-xs text-accent">Open Settings · Provider authority</a>
        ) : null}
      </div>
    </>
  );
}
