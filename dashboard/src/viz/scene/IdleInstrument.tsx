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
      <div className="td-idle-bench" aria-hidden>
        <div className="td-idle-model" />
      </div>
      <div className="td-idle-panel">
        <div className="td-idle-reading">
          <h2>{title}</h2>
          {children}
        </div>
      </div>
    </div>
  );
}
