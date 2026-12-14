import * as T from 'three';
import { ball, batch, beam, box, disc, group, v } from './models.ts';
import { finishSurface } from './surfaces.ts';
import type { Resident } from './residents.ts';

export function parcel(scene: T.Object3D) {
  const body = group(scene);
  box(body, '#d5ae72', 0, 0, 0, 0.75, 0.54, 0.58);
  box(body, '#79533a', 0, 0, 0, 0.064, 0.56, 0.6);
  box(body, '#79533a', 0, 0, 0, 0.77, 0.555, 0.058);
  const seal = disc(body, '#ab4c3f', 0.11, 0.286, 0.06, 0.067, 0.023);
  seal.rotation.y = 0.4;
  box(body, '#f3e5c4', -0.192, 0.282, 0.08, 0.19, 0.016, 0.16).rotation.y = -0.18;
  for (const side of [-1, 1])
    beam(body, '#a68255', v(side * 0.36, 0.267, -0.22), v(side * 0.18, 0.28, 0), 0.009);
  for (const sign of [-1, 1])
    ball(body, '!#fff5c6', sign * 0.5, 0.2, 0, 0.36, 0.115, 0.22).rotation.z = sign * 0.64;
  finishSurface(body, 'fabric');
  return body;
}

// A parent and a newly observed, running child give us two real endpoints.
// Snapshots on mount or after a gap cannot prove a new dispatch.
export function parcels(scene: T.Scene) {
  const flights: { body: T.Group; path: T.QuadraticBezierCurve3; start: number }[] = [];
  let previous: Set<string> | undefined;
  function finish(index: number) {
    const { body } = flights[index]!;
    for (const mesh of body.children) if (mesh instanceof T.InstancedMesh) mesh.dispose();
    body.removeFromParent();
    flights.splice(index, 1);
  }
  function update(
    rows: readonly Resident[],
    positions: ReadonlyMap<string, T.Vector3>,
    time: number,
    frozen: boolean,
  ) {
    if (frozen || rows.some((row) => row.recorded !== undefined)) {
      previous = undefined;
      while (flights.length) finish(flights.length - 1);
      return false;
    }
    if (previous)
      for (const { actor } of rows) {
        if (flights.length >= 8) break;
        if (
          previous.has(actor.id) ||
          !actor.parentId ||
          !previous.has(actor.parentId) ||
          actor.link !== 'linked' ||
          !['pending', 'running', 'starting'].includes(actor.status ?? '')
        )
          continue;
        const source = positions.get(actor.parentId),
          end = positions.get(actor.id);
        if (!source || !end) continue;
        const mid = source.clone().lerp(end, 0.5);
        mid.y = 6 + Math.min(6, source.distanceTo(end) * 0.18);
        const path = new T.QuadraticBezierCurve3(
          source.clone().add(v(0, 1, 0)),
          mid,
          end.clone().add(v(0, 1, 0)),
        );
        const body = parcel(scene);
        batch(body);
        flights.push({ body, path, start: time });
      }
    previous = new Set(rows.map((row) => row.actor.id));
    return flights.length > 0;
  }
  function tick(time: number) {
    for (let i = flights.length - 1; i >= 0; i--) {
      const { body, path, start } = flights[i]!;
      const u = T.MathUtils.smootherstep(time - start, 0, 2.4);
      if (u === 1) finish(i);
      else {
        path.getPoint(u, body.position);
        body.rotation.z = 0.24 * Math.sin(u * 23);
      }
    }
  }
  return { update, tick };
}
