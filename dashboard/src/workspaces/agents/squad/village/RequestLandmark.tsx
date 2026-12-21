import type { CSSProperties } from 'react';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';

export type ShowRequests = (trigger: HTMLElement, actorId?: string, requestId?: string) => void;

export function RequestLandmark({ resident, names, at, show }: {
  resident: Resident;
  names: ReadonlyMap<string, string>;
  at: CSSProperties | undefined;
  show: ShowRequests;
}) {
  const { actor, requests, requestIds } = resident;
  if (!requests || !requestIds?.length) return null;
  const label = `${requests} pending ${requests === 1 ? 'request' : 'requests'} at ${actorLabel(actor, names)}'s door`;
  return <button type="button" className="td-town-work td-town-request-landmark" style={at}
    aria-label={label} title={label}
    onClick={event => show(event.currentTarget, actor.id, requestIds.length === 1 ? requestIds[0] : undefined)}>
    <span aria-hidden="true">!</span>{requests > 1 && <b aria-hidden="true">{requests}</b>}
  </button>;
}
