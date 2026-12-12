import { useMemo } from 'react';
import { checkoutLabel } from './work.ts';
import { actorLabel } from '../model.ts';
import { working, type Resident } from './residents.ts';
import './StreetGuide.css';

type Street = readonly Resident[];

function directory(streets: readonly Street[], discriminators: ReadonlyMap<string, string>) {
  const areas = new Map<
    string | null,
    {
      name: string;
      first: number;
      size: number;
      active: number;
      requests: number;
    }
  >();
  const pages = streets.map((rows, index) => {
    const key = rows[0]?.district ?? null;
    let area = areas.get(key);
    if (!area) {
      const lead = rows.find((r) => r.actor.link === 'root' && key !== null);
      const location = rows.find((r) => r.actor.checkout)?.actor;
      const home = location ? checkoutLabel(location) + ' · ' + location.checkout!.id.slice(0, 6) : '';
      area = {
        name: [home, lead ? actorLabel(lead.actor, discriminators) : !home && 'Town square']
          .filter(Boolean)
          .join(' · '),
        first: index,
        size: 0,
        active: 0,
        requests: 0,
      };
      areas.set(key, area);
    }
    const active = rows.filter(working).length;
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    area.size += rows.length;
    area.active += active;
    area.requests += requests;
    return { rows, area, index, active, requests };
  });
  return { areas: [...areas.values()], pages };
}

const roofs = ['#d47c51', '#83aaa0', '#a984a6', '#d6a34d'];

function Cottage({ rows, index }: { rows: Street; index: number }) {
  const roof = roofs[index % roofs.length];
  return (
    <svg viewBox="0 0 58 39" aria-hidden="true">
      <path fill="#a77854" d="M39 5h6v12h-6z" />
      <path fill="#ae8357" d="M8 16h42v20H8z" />
      <path fill="#4e382c" d="M10 19h38v15H10z" />
      <path fill={roof} d="M3 20Q10 15 13 6L27 3l17 3q4 9 11 14l-13-1-15 2-18-2Z" />
      <path stroke="#ffe1a5" strokeWidth="1.5" d="M5 18l10-11 12-3 16 3 9 11" fill="none" />
      <path d="M19 18l9-11 10 11" fill="#704a35" stroke="#ecc993" strokeWidth="1.6" />
      <circle cx="28.5" cy="15" r="2.1" fill="#ffd178" />
      {[0, 1, 2, 3].map((place) => {
        const resident = rows.find((r) => r.place === place);
        if (!resident) return null;
        return (
          <rect
            key={place}
            x={13 + place * 9}
            y="23"
            width="5.5"
            height="8.5"
            rx="2.5"
            fill={resident.requests ? '#ff995c' : working(resident) ? '#fff098' : '#a6aaa6'}
          />
        );
      })}
      <path d="M4 36h50" stroke="#9baf77" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function StreetGuide({
  streets,
  index,
  walk,
  discriminators,
  stale,
}: {
  streets: readonly Street[];
  index: number;
  walk: (index: number, fit?: boolean) => void;
  discriminators: ReadonlyMap<string, string>;
  stale: boolean;
}) {
  const { areas, pages } = useMemo(() => directory(streets, discriminators), [streets, discriminators]);
  const area = pages[index]!.area;
  const local = pages.filter((page) => page.area === area);
  const first = Math.floor((index - area.first) / 8) * 8;
  const pending = pages.filter((p) => p.requests);
  const active = pages.filter((p) => p.active);
  const jump = (list: typeof pages) => walk((list.find((p) => p.index > index) ?? list[0]!).index);
  return (
    <nav className="td-streets" aria-label="Street directory">
      <div className="td-streets-head">
        {areas.length > 1 ? (
          <select
            aria-label="Neighborhood"
            value={area.first}
            onChange={(e) => walk(Number(e.target.value), true)}
          >
            {areas.map((item) => (
              <option key={item.first} value={item.first}>
                {item.name} · {item.size}
                {item.active ? ' · ' + item.active + ' active' : ''}
                {item.requests ? ' · ! ' + item.requests : ''}
              </option>
            ))}
          </select>
        ) : (
          <strong>{area.name}</strong>
        )}
        <span>
          {area.size} residents · {area.active} {stale ? 'last active' : 'active'}
        </span>
        {active.length > 0 && (
          <button type="button" onClick={() => jump(active)}>
            Next active
          </button>
        )}
        {pending.length > 0 && (
          <button type="button" className="td-streets-alert" onClick={() => jump(pending)}>
            Next request
          </button>
        )}
      </div>
      <div className="td-streets-row">
        {local.slice(first, first + 8).map((page) => {
          const label =
            'Street ' + (page.index + 1) + ', ' + page.active + ' active, ' + page.requests + ' requests';
          return (
            <button
              type="button"
              key={page.index}
              aria-label={label}
              aria-current={index === page.index ? 'location' : undefined}
              title={label + ' · ' + page.rows.map((r) => actorLabel(r.actor, discriminators)).join(', ')}
              onClick={() => walk(page.index)}
            >
              <Cottage rows={page.rows} index={page.index} />
              <span>{page.index + 1}</span>
              {page.requests > 0 && <b>!</b>}
            </button>
          );
        })}
      </div>
      {local.length > 8 && (
        <div className="td-streets-more">
          <button type="button" disabled={!first} onClick={() => walk(area.first + first - 8)}>
            ‹ Previous 8
          </button>
          <span>
            {first + 1}–{Math.min(first + 8, local.length)} of {local.length} streets
          </span>
          <button
            type="button"
            disabled={first + 8 >= local.length}
            onClick={() => walk(area.first + first + 8)}
          >
            Next 8 ›
          </button>
        </div>
      )}
    </nav>
  );
}
