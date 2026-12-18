import * as T from 'three';
import { batch, beam, bevelBox, box, disc, group, shape, v } from './models.ts';
import { characterBall as ball, featherWing, ring, sprig, stitches } from './characterParts.ts';
import { finishSurface } from './surfaces.ts';
import type { Resident } from './residents.ts';

const bowLoop = new T.TorusGeometry(0.5, 0.085, 8, 32);
bowLoop.userData.shared = true;

export function parcel(scene: T.Object3D) {
  const body = group(scene);
  body.name = 'winged-parcel';
  const paper = group(body);
  bevelBox(paper, '#c8a477', 0, 0, 0, 0.75, 0.54, 0.58);
  for (const side of [-1, 1]) {
    beam(paper, '#a1845d', v(side * 0.35, 0.245, 0.28), v(side * 0.14, 0.015, 0.296), 0.005);
    beam(paper, '#e0bf8d', v(side * 0.35, -0.245, 0.28), v(side * 0.14, 0.015, 0.296), 0.004);
    beam(paper, '#a1845d', v(side * 0.35, 0.267, -0.25), v(side * 0.16, 0.275, 0.015), 0.004);
  }
  finishSurface(paper, 'paper');
  const ribbon = group(body); ribbon.name = 'ribbon';
  box(ribbon, '#943d37', 0, 0, 0, 0.102, 0.562, 0.606);
  box(ribbon, '#943d37', 0, 0, 0, 0.778, 0.105, 0.606);
  for (const side of [-1, 1]) {
    stitches(ribbon, '#d5ac72', v(side * 0.035, -0.254, 0.309), v(side * 0.035, 0.258, 0.309), 14, 0.003);
    stitches(ribbon, '#d5ac72', v(-0.36, side * 0.035, 0.309), v(0.36, side * 0.035, 0.309), 18, 0.003);
    stitches(ribbon, '#d5ac72', v(side * 0.035, 0.284, -0.28), v(side * 0.035, 0.284, 0.28), 14, 0.003);
    const loop = shape(ribbon, bowLoop, '#a6483e', side * 0.141, 0.365, 0, 0.32, 0.15, 0.28);
    loop.rotation.set(-0.12, side * 0.12, side * 0.38);
    box(ribbon, '#a6483e', side * 0.19, 0.287, -0.06, 0.3, 0.021, 0.09).rotation.y = -side * 0.22;
  }
  ball(ribbon, '#9a4039', 0, 0.324, 0.006, 0.065, 0.049, 0.061);
  finishSurface(ribbon, 'fabric');
  const seal = group(body, 0, 0, 0.326); seal.name = 'wax-seal';
  disc(seal, '#943e35', 0, 0, 0, 0.105, 0.028).rotation.x = Math.PI / 2;
  for (let i = 0; i < 10; i++) ball(seal, '#a24b3e', Math.sin(i * Math.PI / 5) * 0.093,
    Math.cos(i * Math.PI / 5) * 0.093, 0, 0.023, 0.025, 0.016);
  ring(seal, '#bd7154', 0, 0, 0.019, 0.172, 0.172, 0.1);
  sprig(seal, '#e1bc6e', 0, 0, 0.029, 0.108);
  const tag = group(body, 0.215, -0.104, 0.324); tag.name = 'delivery-tag'; tag.rotation.z = 0.22;
  bevelBox(tag, '#f1dfb4', 0, 0, 0, 0.17, 0.24, 0.018);
  for (const side of [-1, 1]) {
    box(tag, '#bd9d60', side * 0.073, 0, 0.012, 0.005, 0.212, 0.004);
    box(tag, '#bd9d60', 0, side * 0.105, 0.012, 0.146, 0.005, 0.004);
  }
  ring(tag, '#bc9149', 0, 0.084, 0.015, 0.028);
  sprig(tag, '#869052', 0, -0.008, 0.016, 0.12);
  beam(body, '#b8935a', v(0.09, 0.022, 0.34), v(0.194, -0.018, 0.344), 0.005);
  finishSurface(tag, 'paper');
  for (const side of [-1, 1]) {
    const wing = group(body, side * 0.372, 0.112, 0); wing.name = side < 0 ? 'left-wing' : 'right-wing';
    featherWing(wing, '#f2e4c6', '#d4b98c', 0.61, side);
    wing.rotation.z = side * 0.15;
    const hinge = group(body, side * 0.388, 0.104, 0.075);
    disc(hinge, '#bc934d', 0, 0, 0, 0.077, 0.027).rotation.x = Math.PI / 2;
    ring(hinge, '#dfbd71', 0, 0, 0.018, 0.133);
    sprig(hinge, '#e0bc70', 0, 0, 0.025, 0.085);
    finishSurface(hinge, 'metal'); finishSurface(wing, 'fur'); batch(wing);
  }
  return body;
}

// A parent and a newly observed, running child give us two real endpoints.
// Snapshots on mount or after a gap cannot prove a new dispatch.
export function parcels(scene: T.Object3D) {
  const flights: { body: T.Group; wings: T.Object3D[]; path: T.QuadraticBezierCurve3; start: number }[] = [];
  let previous: Set<string> | undefined;
  function finish(index: number) {
    const { body } = flights[index]!;
    body.traverse(mesh => { if (mesh instanceof T.InstancedMesh) mesh.dispose(); });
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
        const wings = [body.getObjectByName('left-wing')!, body.getObjectByName('right-wing')!];
        flights.push({ body, wings, path, start: time });
      }
    previous = new Set(rows.map((row) => row.actor.id));
    return flights.length > 0;
  }
  function tick(time: number) {
    for (let i = flights.length - 1; i >= 0; i--) {
      const { body, wings, path, start } = flights[i]!;
      const u = T.MathUtils.smootherstep(time - start, 0, 2.4);
      if (u === 1) finish(i);
      else {
        path.getPoint(u, body.position);
        body.rotation.z = 0.24 * Math.sin(u * 23);
        for (const [index, wing] of wings.entries())
          wing.rotation.z = (index ? 1 : -1) * (0.15 + 0.31 * Math.sin((time - start) * 18));
      }
    }
  }
  return { update, tick };
}
