import type { ReactNode } from 'react';
import './idle.css';

type Station = 'loom' | 'delivery' | 'costs' | 'knowledge' | 'sessions';

export function IdleInstrument({ station, title, children }: {
  station: Station;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="td-idle td-night" data-station={station}>
      <div className="td-idle-model" aria-hidden />
      <h2>{title}</h2>
      <div className="td-idle-reading">{children}</div>
    </div>
  );
}
