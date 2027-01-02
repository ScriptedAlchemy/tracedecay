import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { homeFor, houseNames } from './history.ts';
import { checkoutLabel } from './work.ts';
import { agentState } from '../agentState.ts';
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
      const home = location ? checkoutLabel(location) : '';
      area = {
        name: [
          home,
          (rows[0]!.home ?? homeFor(rows[0]!.actor)).area ??
            (lead ? actorLabel(lead.actor, discriminators) : !home && 'Town square'),
        ]
          .filter(Boolean)
          .join(' · '),
        first: index,
        size: 0,
        active: 0,
        requests: 0,
      };
      areas.set(key, area);
    }
    const active = rows.filter(row => agentState(row) === 'working').length;
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    area.size += rows.length;
    area.active += active;
    area.requests += requests;
    return { rows, area, index, active, requests };
  });
  return { areas: [...areas.values()], pages };
}

function StreetSign({ rows }: { rows: Street }) {
  return (
    <span aria-hidden="true" className="td-street-books">
      {rows.map((r) => {
        const home = r.home ?? homeFor(r.actor);
        return (
          <i
            key={r.actor.id}
            data-house={home.style}
            title={houseNames[home.style]}
            style={{ height: 11 + home.stage * 4, opacity: working(r) || r.requests ? 1 : 0.57 }}
          />
        );
      })}
    </span>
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
  const currentStreet = useRef<HTMLButtonElement>(null);
  const restoreStreetFocus = useRef(false);
  const nextRequestRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      restoreStreetFocus.current = button === button.ownerDocument.activeElement;
    };
  }, []);
  useLayoutEffect(() => {
    if (!pending.length && restoreStreetFocus.current) currentStreet.current?.focus();
    restoreStreetFocus.current = false;
  }, [pending.length]);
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
                {item.active ? ' · ' + item.active + ' working' : ''}
                {item.requests ? ' · ! ' + item.requests : ''}
              </option>
            ))}
          </select>
        ) : (
          <strong>{area.name}</strong>
        )}
        <span>
          {area.size} agents · {area.active} {stale ? 'last working' : 'working'}
        </span>
        {active.length > 0 && (
          <button type="button" onClick={() => jump(active)}>
            Next working
          </button>
        )}
        {pending.length > 0 && (
          <button ref={nextRequestRef} type="button" className="td-streets-alert" onClick={() => jump(pending)}>
            Next request
          </button>
        )}
      </div>
      <div className="td-streets-row">
        {local.slice(first, first + 8).map((page) => {
          const label =
            'Street ' + (page.index + 1) + ', ' + page.active + ' working, ' + page.requests + ' requests';
          return (
            <button
              type="button"
              key={page.index}
              ref={index === page.index ? currentStreet : null}
              aria-label={label}
              aria-current={index === page.index ? 'location' : undefined}
              title={label + ' · ' + page.rows.map((r) => actorLabel(r.actor, discriminators)).join(', ')}
              onClick={() => walk(page.index)}
            >
              <StreetSign rows={page.rows} />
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
