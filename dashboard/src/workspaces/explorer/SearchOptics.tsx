import { useEffect, useRef, useState } from 'react';
import { Stage } from '../../viz/scene/Stage';
import type { ExplorerController } from './controller.ts';
import type { Hit, LaneId } from './model.ts';
import { paintOptics } from './optics.ts';

export function SearchOptics({ explorer, onSelect, onCoverage, onBack }: {
  explorer: ExplorerController;
  onSelect(hit: Hit): void;
  onCoverage(): void;
  onBack(): void;
}) {
  const { selected, visibleLanes, laneRows } = explorer;
  const [positions, setPositions] = useState<Partial<Record<LaneId, string>>>({});
  const drag = useRef<{ lane: LaneId; index: number } | null>(null);
  const tracks = visibleLanes.map((read) => {
    const rows = laneRows.get(read.lane) ?? [];
    const key = selected?.lane === read.lane ? selected.key : positions[read.lane];
    const index = Math.max(0, rows.findIndex((hit) => hit.key === key));
    return { read, rows, index };
  });
  const solo = selected?.lane ?? (tracks.length === 1 ? tracks[0]?.read.lane : undefined);
  useEffect(() => {
    if (selected) setPositions((current) => ({ ...current, [selected.lane]: selected.key }));
  }, [selected]);

  return (
    <div className="h-full min-h-0" onPointerDownCapture={(event) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const y = (event.clientY - rect.top) / rect.height;
      const lane = solo ?? (y < 1 / 3 ? 'sessions' : y < 2 / 3 ? 'code' : 'knowledge');
      const track = tracks.find((item) => item.read.lane === lane);
      drag.current = track ? { lane, index: track.index } : null;
    }}>
      <Stage
        label="Search results in source order"
        draw={(frame) => paintOptics(frame, tracks, solo, explorer.searching)}
        selectedId={selected?.key}
        onDrag={(dx) => {
          const cursor = drag.current;
          if (!cursor) return;
          const rows = laneRows.get(cursor.lane);
          if (!rows?.length) return;
          cursor.index = Math.max(0, Math.min(rows.length - 1, cursor.index - dx / 42));
          const hit = rows[Math.round(cursor.index)]!;
          if (hit.key === selected?.key || hit.key === positions[cursor.lane]) return;
          // Scrubbing is a preview. Session reads wait for an explicit pick.
          setPositions((current) => ({ ...current, [hit.lane]: hit.key }));
          if (selected) onBack();
        }}
        onPick={(id) => {
          const hit = tracks.flatMap((track) => track.rows).find((row) => row.key === id);
          if (!hit) return onCoverage();
          onSelect(hit);
        }}
        onBack={selected ? onBack : undefined}
      />
    </div>
  );
}
