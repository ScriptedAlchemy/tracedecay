import type * as T from 'three';
import type { DistrictSite } from './coastalDistrict.ts';
import { batch, box, dispose, group } from './models.ts';
import { brush } from './paint.ts';
import type { StreetKit } from './streetKit.ts';
import { doorstep } from './streetDistance.ts';
import { finishSurface } from './surfaces.ts';
import { townGate, type GateParts } from './townGate.ts';
import { meadowClump } from './vegetation.ts';

/** A project's lot. It holds a gate to walk through, at the address a house would have, and never a house. */
export function townLot(parent: T.Object3D, site: DistrictSite, seed: number, kit: StreetKit, title: string | undefined,
  changed: () => void) {
  const { key, x, y, z, side } = site;
  const lot = group(parent, x, y, z);
  lot.name = key;
  if (side > 0) lot.rotation.y = Math.PI;
  lot.translateZ(-doorstep.landing - doorstep.threshold);
  const random = brush(seed), beds = group(lot);
  for (const sign of [-1, 1]) {
    const tub = group(beds, sign * 1.74, 0, 1.73);
    box(tub, '#875035', 0, .13, 0, .76, .26, .42);
    box(tub, '#b27449', 0, .26, 0, .81, .065, .47);
    for (let i = -1; i <= 1; i++) {
      const plant = meadowClump(tub, Math.floor(random() * 0x100000000));
      plant.position.set(i * .216, .285, 0);
      plant.rotation.y = random() * Math.PI;
    }
  }
  finishSurface(beds, 'timber', mesh => mesh.parent?.parent === beds);
  batch(beds);
  // The street boards hang here, so a rebuilt gate cannot dispose of them.
  const fittings = group(lot);
  let parts: GateParts | undefined, gate: T.Group | undefined, closed = false;
  function build() {
    if (gate) dispose(gate);
    gate = parts && townGate(lot, parts, key, site.project!.id, title ?? site.project!.label, site.town);
  }
  void kit.gate().then(found => {
    if (closed || !found) return;
    parts = found;
    build();
    changed();
  });
  return {
    get site() { return site; },
    rail: undefined,
    fittings,
    folderBounds: () => undefined,
    detail: () => false,
    refresh(next: DistrictSite, _facades: unknown, label?: string) {
      if (next.project?.id !== site.project!.id || next.x !== x || next.y !== y || next.z !== z || next.side !== side) return false;
      if (label !== title || JSON.stringify(next) !== JSON.stringify(site)) {
        site = next;
        title = label;
        build();
      }
      return true;
    },
    furnish() {},
    close() {
      closed = true;
      fittings.clear();
      dispose(lot);
    },
  };
}
