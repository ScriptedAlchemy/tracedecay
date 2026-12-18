import { useCallback } from 'react';
import { useSearchParams } from 'react-router';
import {
  assertNever,
  type AnalyticsSubagentNodeV1,
  type AnalyticsSubagentTreePayloadV1,
} from '../../contracts/generated.ts';
import { Network, Rows3, UsersRound } from 'lucide-react';
import {
  joinIndexRow,
  readSessionSelection,
  writeSessionSelection,
  type SessionSelection,
} from '../sessions/model.ts';
import type { TopologyMark } from './delegationTopology.ts';
import type { TopologyInteraction } from './DelegationTopology.tsx';

export type AgentsView = 'squad' | 'topology' | 'timeline';

const AGENTS_VIEW_PARAM = 'view';

const AGENTS_VIEWS: readonly { readonly value: AgentsView; readonly label: string; readonly note: string; readonly icon: typeof Network }[] = [
  { value: 'squad', label: 'Squad', icon: UsersRound, note: 'retained sessions and delegation' },
  { value: 'topology', label: 'Topology', icon: Network, note: 'generations across · rings sized by sessions beneath' },
  { value: 'timeline', label: 'Timeline', icon: Rows3, note: 'recorded start → end across · hierarchy down' },
];

export function useAgentsView(): [AgentsView, (next: AgentsView) => void] {
  const [params, setParams] = useSearchParams();
  const active = AGENTS_VIEWS.find((view) => view.value === params.get(AGENTS_VIEW_PARAM))?.value ?? 'squad';
  const select = useCallback(
    (next: AgentsView) => {
      const updated = new URLSearchParams(params);
      if (next === 'squad') updated.delete(AGENTS_VIEW_PARAM);
      else updated.set(AGENTS_VIEW_PARAM, next);
      setParams(updated, { replace: true });
    },
    [params, setParams],
  );
  return [active, select];
}

export type AgentsSelection =
  | { readonly kind: 'none' }
  | { readonly kind: 'node'; readonly node: AnalyticsSubagentNodeV1 }
  | {
      readonly kind: 'unresolved';
      readonly selection: SessionSelection;
      readonly reason: 'pending' | 'unavailable' | 'absent' | 'ambiguous';
    };

export function useAgentsSelection(
  tree: AnalyticsSubagentTreePayloadV1 | 'pending' | 'unavailable',
): [AgentsSelection, (node: AnalyticsSubagentNodeV1 | null) => void] {
  const [params, setParams] = useSearchParams();
  const select = useCallback(
    (node: AnalyticsSubagentNodeV1 | null) =>
      setParams(
        writeSessionSelection(
          params,
          node === null ? null : { provider: node.provider, sessionId: node.session_id },
        ),
      ),
    [params, setParams],
  );
  return [resolveAgentsSelection(readSessionSelection(params), tree), select];
}

function resolveAgentsSelection(
  linked: SessionSelection | null,
  tree: AnalyticsSubagentTreePayloadV1 | 'pending' | 'unavailable',
): AgentsSelection {
  if (linked === null) return { kind: 'none' };
  if (typeof tree === 'string') return { kind: 'unresolved', selection: linked, reason: tree };
  const join = joinIndexRow(tree.nodes, linked);
  switch (join.kind) {
    case 'exact':
      return { kind: 'node', node: join.row };
    case 'ambiguous':
    case 'absent':
      return { kind: 'unresolved', selection: linked, reason: join.kind };
    default:
      return assertNever(join);
  }
}

export function AgentsViewSwitcher({
  active,
  onSelect,
}: {
  active: AgentsView;
  onSelect: (view: AgentsView) => void;
}) {
  return (
    <nav aria-label="Agents view" className="td-agents-nav" data-agents-view={active}>
      <h1>Agents</h1>
      <ol>
        {AGENTS_VIEWS.map((view) => {
          const selected = view.value === active;
          return (
            <li key={view.value}>
              <button
                type="button"
                aria-current={selected ? 'page' : undefined}
                title={view.note}
                onClick={() => onSelect(view.value)}
                data-agents-view-option={view.value}
              >
                <view.icon aria-hidden size={16} />
                {view.label}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** One accessible name for a mark, whichever renderer draws it. */
function markAccessibleName(mark: TopologyMark, selected: boolean): string {
  if (mark.kind === 'bundle') {
    const title = mark.basis === 'remainder' ? mark.label : `${mark.sessions} × ${mark.label}`;
    return `${title}: ${mark.sessions} sessions in generation ${mark.generation}${mark.descendants > 0 ? `, ${mark.descendants} beneath them` : ''}. Open this bundle.`;
  }
  const linkWord =
    mark.node.link === 'missing_parent'
      ? ', parent not in this reading'
      : mark.node.link === 'cycle'
        ? ', on a parent cycle'
        : '';
  return `${mark.label}, ${mark.node.provider} session ${mark.node.session_id}, generation ${mark.generation}${linkWord}. ${selected ? 'Selected.' : 'Select to inspect this session.'}`;
}

/** The pointer and keyboard wiring every renderer's mark control shares:
 * hover and focus inspect; click selects a session and opens a bundle. */
export function markHandlers(mark: TopologyMark, interaction: TopologyInteraction) {
  const inspect = () => interaction.onInspect(mark.id);
  return {
    onMouseEnter: inspect,
    onMouseLeave: () => interaction.onInspect(null),
    onFocus: inspect,
    onClick: () =>
      mark.kind === 'bundle' ? interaction.onToggleExpanded(mark.id) : interaction.onSelect(mark.id),
    'aria-label': markAccessibleName(mark, mark.id === interaction.selectedId),
    'data-topology-control': mark.kind,
    'data-topology-id': mark.id,
    ...(mark.kind === 'bundle'
      ? { 'aria-expanded': false }
      : { 'aria-pressed': mark.id === interaction.selectedId, 'data-topology-link': mark.node.link }),
  } as const;
}
