import type * as T from 'three';
import type { DistrictSite } from './coastalDistrict.ts';
import { dispose, group } from './models.ts';
import type { StreetKit } from './streetKit.ts';
import { doorstep } from './streetDistance.ts';
import { townGate, type GateParts } from './townGate.ts';

/** A project's lot. It holds a gate to walk through, at the address a house would have, and never a house. */
export function townLot(parent: T.Object3D, site: DistrictSite, kit: StreetKit, title: string | undefined,
  changed: () => void) {
  const { key, x, y, z, side } = site;
  const lot = group(parent, x, y, z);
  lot.name = key;
  if (side > 0) lot.rotation.y = Math.PI;
  lot.translateZ(-doorstep.landing - doorstep.threshold);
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
