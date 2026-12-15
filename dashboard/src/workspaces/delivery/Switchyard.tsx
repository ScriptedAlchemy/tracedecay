import { useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { DeliveryInboxProjectV1, DeliveryInboxPullRequestV1 } from '../../contracts/generated.ts';
import { Stage } from '../../viz/scene/Stage';
import type { DeliveryContext } from './deliveryContext.ts';
import { inboxSelection } from './deliveryLocation.ts';
import { providerServes } from './evidence.ts';
import { drawRepositoryTrack, drawSwitchyard } from './drawSwitchyard.ts';
import { useMeasuredSize } from './rendererMarks.tsx';
import { switchyardTracks, yardView } from './switchyard.ts';

export function Switchyard({
  context,
  rows,
  selectedId,
  onBack,
}: {
  context: DeliveryContext;
  rows: readonly DeliveryInboxPullRequestV1[];
  selectedId: string | null;
  onBack: () => void;
}) {
  const { inbox, navigate } = context;
  const tracks = useMemo(() => switchyardTracks(inbox, rows), [inbox, rows]);
  const [ref, size] = useMeasuredSize({ width: 900, height: 520 });
  const { slots } = yardView(size.width, size.height, tracks.length, selectedId !== null);
  const [view, setView] = useState<{ selection: string | null; first: string } | null>(null);
  const drag = useRef(0);
  const selected = tracks.findIndex(t => t.row.id === selectedId);
  const position = view?.selection === selectedId ? tracks.findIndex(t => t.row.id === view.first) : -1;
  const limit = tracks.length - slots;
  const start = Math.min(limit, position >= 0 ? position : Math.max(0, selected - Math.floor(slots / 2)));
  const move = (delta: number) => {
    const index = Math.max(0, Math.min(limit, start + delta));
    setView({ selection: selectedId, first: tracks[index]!.row.id });
  };

  return (
    <div className="td-yard-optic">
      <div ref={ref} className="relative min-h-0 flex-1" onPointerDownCapture={() => { drag.current = 0; }}>
        <div className="absolute inset-0">
          <Stage
            label="Pull request switchyard · review and check attention"
            selectedId={selectedId}
            draw={frame => drawSwitchyard(frame, tracks, start, selectedId)}
            onPick={id => navigate(inboxSelection(id))}
            onBack={selectedId ? onBack : undefined}
            onDrag={(dx, dy) => {
              drag.current -= Math.abs(dx) > Math.abs(dy) ? dx : dy;
              if (Math.abs(drag.current) < 62) return;
              move(Math.sign(drag.current));
              drag.current = 0;
            }}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 px-3 text-xs text-text-secondary">
        <span>Amber marks active attention</span>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button" className="td-hit px-2 disabled:opacity-40"
            aria-label="Previous track"
            disabled={start === 0}
            onClick={() => move(-1)}
          >
            <ChevronLeft size={17} aria-hidden />
          </button>
          <span className="font-mono" aria-live="polite">
            {start + 1}{slots > 1 ? `–${start + slots}` : ''} / {tracks.length}
          </span>
          <button
            type="button" className="td-hit px-2 disabled:opacity-40"
            aria-label="Next track"
            disabled={start === limit}
            onClick={() => move(1)}
          >
            <ChevronRight size={17} aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}

export function RepositoryTrack({
  context,
  projects,
}: {
  context: DeliveryContext;
  projects: readonly DeliveryInboxProjectV1[];
}) {
  const [position, setPosition] = useState(0);
  const index = Math.min(position, projects.length - 1);
  const project = projects[index]!;
  const drag = useRef(0);
  const scoped = context.location.project !== null;
  const action = scoped ? 'All projects' : providerServes(project.provider_state) ? 'Focus project' : 'Open local Git';
  const pick = () => context.navigate({ project: scoped ? null : project.project_id });
  return (
    <div className="td-yard-view flex-col">
      <div className="relative min-h-0 flex-1" onPointerDownCapture={() => { drag.current = 0; }}>
        <div className="absolute inset-0">
          <Stage
            label="Indexed checkout and provider"
            draw={frame => drawRepositoryTrack(frame, project, action)}
            onPick={pick}
            onDrag={projects.length < 2 ? undefined : dx => {
              drag.current -= dx;
              if (Math.abs(drag.current) < 62) return;
              setPosition(Math.max(0, Math.min(projects.length - 1, index + Math.sign(drag.current))));
              drag.current = 0;
            }}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 px-3 text-xs text-text-secondary">
        <button type="button" className="td-hit text-accent" onClick={pick}>{action}</button>
        <span className="min-w-0 wrap-anywhere font-mono">{project.branch_ref}</span>
        {projects.length > 1 ? (
          <div className="ml-auto flex items-center gap-1">
            <button type="button" className="td-hit" aria-label="Previous checkout"
              disabled={!index} onClick={() => setPosition(index - 1)}><ChevronLeft size={17} aria-hidden /></button>
            <span>{index + 1} / {projects.length}</span>
            <button type="button" className="td-hit" aria-label="Next checkout"
              disabled={index === projects.length - 1} onClick={() => setPosition(index + 1)}><ChevronRight size={17} aria-hidden /></button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
