import * as T from 'three';
import type { RepositorySurvey } from '../model.ts';
import { matchesCheckout, type DistrictSite } from './coastalDistrict.ts';
import { batch, beam, box, dispose, group, v } from './models.ts';
import { ironRing } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';
import type { Resident } from './residents.ts';
import type { CoastalRoad } from './coastalScene.ts';
import { searchMatches } from './workState.ts';

/** A door that one or more latest searches matched. The searchers themselves stand elsewhere. */
export type SearchSign = { key: string; path: string; actors: readonly string[] };
const signLimit = 24;

export function searchSigns(people: readonly Resident[], sites: readonly DistrictSite[],
  survey: RepositorySurvey | undefined): SearchSign[] {
  if (!survey || survey.source) return [];
  const found = new Map<string, string[]>();
  for (const row of people) {
    if (!row.actor.threadId || !matchesCheckout(survey, row.actor.checkout)) continue;
    for (const path of searchMatches(row) ?? []) {
      const actors = found.get(path);
      if (actors) actors.push(row.actor.id);
      else found.set(path, [row.actor.id]);
    }
  }
  if (!found.size) return [];
  const signs: SearchSign[] = [];
  for (const { key, entry, region } of sites) {
    const file = entry ?? region?.entry;
    const actors = file && !file.folder ? found.get(file.path) : undefined;
    if (actors) signs.push({ key, path: file!.path, actors });
    if (signs.length === signLimit) break;
  }
  return signs;
}

function sign(parent: T.Object3D) {
  const root = group(parent);
  root.name = 'search-sign';
  root.scale.setScalar(.32);
  beam(root, '#83432f', v(), v(0, 1.25, 0), .045);
  box(root, '#d58346', 0, 1.34, 0, .72, .5, .07);
  box(root, '#fff1c2', 0, 1.34, .042, .6, .38, .02);
  ironRing(root, '#fab545', -.06, 1.38, .075, .12);
  beam(root, '#83432f', v(.03, 1.29, .08), v(.17, 1.18, .08), .028);
  finishSurface(root, 'timber', part => ['#83432f', '#d58346'].includes(part.userData.tint));
  batch(root);
  return root;
}

/** One small post beside each matched door on a loaded street. */
export function searchPosts(parent: T.Object3D) {
  const posts = new Map<string, T.Group>();
  let wanted: readonly SearchSign[] = [];
  function place(streets: ReadonlyMap<string, CoastalRoad>) {
    const keys = new Set<string>();
    for (const { key } of wanted) {
      const road = streets.get(key);
      if (!road || !('site' in road)) continue;
      keys.add(key);
      let post = posts.get(key);
      if (!post) posts.set(key, post = sign(parent));
      const { at, facing } = road.position({ path: road.path, distance: Math.max(0, road.length - .02), side: -1.3 / 16, facing: 1 });
      post.position.copy(at);
      post.rotation.y = facing + Math.PI;
    }
    for (const [key, post] of posts) {
      if (keys.has(key)) continue;
      dispose(post);
      posts.delete(key);
    }
  }
  return {
    show(next: readonly SearchSign[], streets: ReadonlyMap<string, CoastalRoad>) {
      const changed = next.length !== wanted.length || next.some(({ key }, i) => key !== wanted[i]!.key);
      wanted = next;
      if (changed) place(streets);
      return changed;
    },
    place,
    set visible(live: boolean) { for (const post of posts.values()) post.visible = live; },
  };
}
