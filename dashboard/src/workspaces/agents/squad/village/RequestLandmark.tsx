import type { CSSProperties } from 'react';
import { needsYou } from '../agentState.ts';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';

export type ShowRequests = (trigger: HTMLElement, actorId?: string, requestId?: string,
  /** Everyone whose requests belong together, in order. */
  street?: readonly string[]) => void;

/** The same request route when a street's doors are folded into one pin. */
export function FoldedRequests({ rows, place, names, show }: {
  rows: readonly Resident[];
  place: string;
  names: ReadonlyMap<string, string>;
  show: ShowRequests;
}) {
  const waiting = needsYou(rows).filter(row => row.requestIds?.length);
  const first = waiting[0];
  if (!first) return null;
  const ids = waiting.flatMap(row => row.requestIds!);
  const label = ids.length === 1
    ? `${actorLabel(first.actor, names)} needs you in ${place}`
    : `${ids.length} requests need you in ${place}, starting with ${actorLabel(first.actor, names)}`;
  return <button type="button" className="td-town-work td-town-request-landmark" data-look="pin" data-subject={first.actor.id}
    aria-label={label} title={label}
    onClick={event => show(event.currentTarget, first.actor.id, ids.length === 1 ? ids[0] : undefined,
      waiting.map(row => row.actor.id))}>
    <span aria-hidden="true">!</span>{ids.length > 1 && <b aria-hidden="true">{ids.length}</b>}
  </button>;
}

export function RequestLandmark({ resident, names, at, show }: {
  resident: Resident;
  names: ReadonlyMap<string, string>;
  at: CSSProperties | undefined;
  show: ShowRequests;
}) {
  const { actor, requests, requestIds } = resident;
  if (!requests || !requestIds?.length) return null;
  const label = [`${actorLabel(actor, names)} needs you`, requests > 1 ? `${requests} requests` : resident.wants].filter(Boolean).join(': ');
  return <button type="button" className="td-town-work td-town-request-landmark" data-look="pin" style={at}
    aria-label={label} title={label}
    onClick={event => show(event.currentTarget, actor.id, requestIds.length === 1 ? requestIds[0] : undefined)}>
    <span aria-hidden="true">!</span>{requests > 1 && <b aria-hidden="true">{requests}</b>}
  </button>;
}
