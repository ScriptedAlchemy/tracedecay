import { useMemo, useState, type MouseEventHandler } from 'react';
import { actorLabel, type SquadViewProps } from '../model.ts';
import { GuidedWalk, type WalkBookmark } from './Walk.tsx';
import { coastalScene, type Frontage } from './coastalScene.ts';
import { addresses, type Address } from './coastalRoutes.ts';
import { doorstepFile, streetResidents } from './coast.ts';
import { harborFleet, type Vessel } from './harbor.ts';
import type { Resident } from './residents.ts';
import type { WalkCharacter } from './walkPeople.ts';
import type { Look } from './springRoutes.ts';
import type { WalkPose } from './walkRoad.ts';
import type { mountWorld } from './world.ts';

const signs: Record<Address, string> = {
  hall: 'Guild hall · High steps', workshop: 'Workshop · Market square',
  observatory: 'Observatory · Stone bridge', glasshouse: 'Glasshouse · Canal bank',
  falls: 'Waterfall · East quay', forge: 'Forge · Upper steps', mill: 'Mill · Upper steps',
  pier: 'Wharf · Harbor steps', library: 'Library · West lane', cottage: 'Cottage · Stone bridge',
};
const stops = addresses.map(key => ({ key, label: signs[key], level: 0 as const }));

type World = ReturnType<typeof mountWorld>;

function streetGraphics(world: World, front: Frontage) {
  let scene: ReturnType<typeof coastalScene> | undefined;
  let surface: ReturnType<World['streets']> | undefined;
  let ripple: ReturnType<typeof setTimeout> | undefined;
  let dock: (() => void) | undefined;
  let last: [WalkPose, number, Look | undefined] | undefined;
  function position() {
    if (!last || !scene) return;
    surface?.wake();
    return scene.position(...last);
  }
  return {
    start() {
      surface = world.streets(() => {
        if (!scene || !last) return;
        if (scene.resized()) scene.position(...last);
        clearTimeout(ripple);
        if (scene.render()) surface?.wake();
        else if (dock) {
          dock();
          dock = undefined;
        }
        // Only request idle frames at the pool. The world owns visibility and GPU pacing.
        if (scene.flowing) ripple = setTimeout(() => surface?.wake(), 60);
      });
      scene = coastalScene(surface.renderer, surface.seed, front);
      return scene.roads;
    },
    sail(id: string, onArrival: () => void) {
      if (!scene?.sail(id, performance.now())) return false;
      dock = onArrival;
      surface?.wake();
      return true;
    },
    step(pose: WalkPose, phase: number, look?: Look) {
      last = [pose, phase, look];
      return position();
    },
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[] = []) {
      const changed = scene?.moor(boats);
      if (scene?.cast(people) || changed) position();
    },
    overview() {
      clearTimeout(ripple);
      scene?.close();
      scene = undefined;
      surface?.release();
      surface = undefined;
    },
  };
}

export default function CoastalWalk({ world, people, ownerId, travellerId, bookmark, exit, visit, inspect, selectedId, arrive,
  requests, visitBoat, discriminators }: {
  world: World;
  people: readonly Resident[];
  ownerId: string;
  selectedId: string | null;
  arrive: (id: string) => void;
  travellerId?: string | undefined;
  bookmark: WalkBookmark;
  exit: () => void;
  visit: (id: string) => void;
  inspect?: SquadViewProps['onInspectFile'];
  requests?: MouseEventHandler<HTMLButtonElement> | undefined;
  visitBoat: (id: string) => void;
  discriminators: ReadonlyMap<string, string>;
}) {
  const { owner, checkout, doors, neighbors } = useMemo(() => streetResidents(people, ownerId), [people, ownerId]);
  const traveller = [owner, ...neighbors].find(r => r && r.actor.id === travellerId) ?? neighbors[0] ?? owner;

  const file = owner && doorstepFile(owner);
  const team = file ? neighbors.filter(row => doorstepFile(row) === file) : [];
  const workshop = file?.split('/').at(-1) || 'Workshop';
  const hall = checkout?.name || 'Bramblewick';
  // A district grows with distinct work in this checkout. Repeated observations
  // of one file do not build out the skyline or move the street addresses.
  const growth = useMemo(() => {
    const files = new Set<string>(), areas = new Set<string>();
    for (const row of [owner, ...neighbors]) {
      if (!row?.home) continue;
      for (const path of row.home.paths) files.add(path);
      for (const area of row.home.areas) areas.add(area);
    }
    return areas.size > 1 ? 3 : files.size > 1 ? 2 : files.size ? 1 : 0;
  }, [owner, neighbors]);
  const nextGraphics = useMemo(() => streetGraphics(world, { workshop, hall, growth }), [world, workshop, hall, growth]);
  const [sailing, setSailing] = useState<{ graphics: typeof nextGraphics; id: string; world: World }>();
  const underway = sailing?.world === world ? sailing.id : undefined;
  // Delay rebuilding the scenery for a frontage refresh until the boat docks.
  const graphics = sailing?.world === world ? sailing.graphics : nextGraphics;
  const boats = checkout ? harborFleet(people, checkout, underway) : [];
  const residents = (key: string) => doors.get(key as Address) ?? [];
  function gate(key: string, row?: Resident) {
    if (key === 'pier') return harbor;
    if (!row) return;
    const path = doorstepFile(row);
    const name = actorLabel(row.actor, discriminators);
    return (
      <section className="td-coast-card" aria-label="Doorstep">
        <strong>{path ?? name}</strong>
        <small>{[name, checkout?.branch, row.requests ? row.requests + ' pending' : ''].filter(Boolean).join(' · ')}</small>
        <div>
          {path && selectedId === row.actor.id && inspect && <button type="button" onClick={() => inspect(row.actor, path, world.viewpoint())}>Open source</button>}
          {!!row.requests && requests && <button type="button" onClick={requests}>Show requests</button>}
          <button type="button" onClick={() => visit(row.actor.id)}>Visit resident</button>
        </div>
      </section>
    );
  }
  const harbor = boats.length > 0 && (
    <section className="td-coast-card td-coast-fleet" aria-label="Harbor pull requests">
      <strong>{checkout?.name} · Harbor</strong>
      {boats.map(boat => (
        <div key={boat.id}>
          <button type="button" onClick={() => visitBoat(boat.id)}>{boat.label}</button>
          <button type="button" aria-label={'Sail ' + boat.label + ' under bridge'}
            aria-disabled={!!underway} onClick={() => {
              if (graphics.sail(boat.id, () => setSailing(undefined))) setSailing({ graphics, id: boat.id, world });
            }}>{underway === boat.id ? 'Sailing…' : 'Sail under bridge'}</button>
        </div>
      ))}
    </section>
  );
  return <GuidedWalk plots={stops} graphics={graphics} start={graphics.start}
    bookmark={bookmark} exit={exit} traveller={traveller} boats={boats}
    village={{ shop: owner ? [owner, ...team] : [], harbor, gate, arrive }}
    residents={plot => residents(plot.key)} visitResident={visit} inspectable={false} visit={exit} />;
}
