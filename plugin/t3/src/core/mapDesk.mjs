import { isAbsolute } from 'node:path';
import { broughtMap, changesTo, mapFormat, MapRefused, openMap, requireReadable, stampOf } from './lastingMap.mjs';
import { catalogueFile, changesFile, mapFile, readJson, writeJson } from './mapFiles.ts';
import { digest } from './workerSources.mjs';

// Where a reader finds the map of a repository and hands back a longer one.
// In T3 the host saves it, and a page is shown only once its doors are saved.

const retainedMaps = 8;
/** The file development builds kept lots in, one map for each checkout. */
const earlier = 'bramblewick-land-v4.json';

/** Ends a read whose answer the host has to supply first. `reply` tells it what is missing. */
export class MapAsk extends Error {
  constructor(reply) {
    super('The host must act on the map first');
    this.reply = { state: 'map', ...reply };
  }
}

function remember(states, id) {
  const state = states.get(id) ?? {};
  states.delete(id);
  states.set(id, state);
  if (states.size > retainedMaps) states.delete(states.keys().next().value);
  return state;
}

/** The map one of these checkouts saved before maps belonged to a repository. The first one listed wins. */
async function bring(directory, checkouts) {
  const rows = await readJson(directory, earlier);
  if (!Array.isArray(rows) || !rows.length) return;
  const maps = new Map(rows.filter(row => Array.isArray(row) && typeof row[2] === 'string' && row[1] === digest(row[0] + row[2]))
    .map(([checkout, , allocation]) => [checkout, allocation]));
  const own = maps.size ? (await checkouts()).filter(id => maps.has(id)) : [];
  for (const id of own) {
    const map = broughtMap(id, maps.get(id), own.length - 1);
    if (map) return map;
  }
}

/**
 * The saved map of a repository: the one that names its Git folder, wherever that
 * stands now, or else the one of its place in the project, if this is still the
 * same repository. A copy or a new clone holds the commit saved with the map.
 * Another repository at the same place gets a map of its own, and the first one
 * finds its map when it returns. The project's own folder always keeps its map.
 */
async function findMap(heads, { home, member, checkout }) {
  const claims = ([, head]) => Array.isArray(head?.members) && head.members.includes(member);
  const own = member === '' && heads.find(claims);
  if (own) return own;
  const marked = heads.find(([, head]) => head?.checkout?.id === checkout.id);
  if (marked) return marked;
  for (const row of [...member === undefined ? [] : heads.filter(claims), ...heads.filter(([, head]) => head?.home === home)]) {
    const { members, checkout: saved } = row[1];
    if (!saved || Array.isArray(members) && members.includes('') || saved.commit && await checkout.holds(saved.commit)) return row;
  }
  for (const id of [member === undefined ? 'home/' + home : member ? 'place/' + member : 'place', 'home/' + home, 'home/' + stampOf([home, checkout.id])]) {
    const taken = heads.find(([other]) => other === id);
    // A later release may name its owner in another way. Leave it to refuse this one.
    if (!taken || taken[1]?.format !== mapFormat) return taken ?? [id];
  }
  throw new MapRefused('damaged');
}

/**
 * T3's copy. `selection` is what the host says about this read: the catalogue
 * to use, and why nothing can be saved.
 */
function hosted(directory, states) {
  return async ({ selection, home, member, checkout, checkouts }) => {
    const { revision, unkept } = selection;
    const catalogue = await readJson(directory, catalogueFile(revision));
    if (!catalogue) throw new MapAsk({ need: 'maps' });
    const [id, head] = await findMap(catalogue, { home, member, checkout });
    let mark = head?.checkout;
    if (mark?.id !== checkout.id || !mark.commit) mark = { id: checkout.id, commit: await checkout.commit() };
    const state = remember(states, id);
    let reason = unkept;
    if (head && state.saved?.stamp !== head.stamp) {
      const mine = state.ahead?.stamp === head.stamp ? state.ahead : undefined;
      try {
        requireReadable(head);
        let map = mine;
        if (!map) {
          const parts = await readJson(directory, mapFile(head.stamp));
          if (!parts) throw new MapAsk({ need: 'parts', id });
          const values = new Map(parts);
          map = openMap(head, stamp => values.get(stamp));
        }
        Object.assign(state, { saved: map, ahead: undefined });
      } catch (error) {
        if (!(error instanceof MapRefused)) throw error;
        if (error.reason === 'newer') throw new MapAsk({ refused: 'newer' });
        reason = error.reason;
        state.saved = undefined;
      }
    }
    if (!head) state.saved = undefined;
    state.ahead ??= head ? undefined : await bring(directory, checkouts);
    return {
      map: state.ahead ?? state.saved, member, home, checkout: mark, shared: true,
      /** Doors that are not in storage yet are shown only when the host said that they cannot be. */
      async keep(map) {
        if (map === state.saved) return;
        state.ahead = map;
        if (reason) return { unkept: reason };
        await writeJson(directory, changesFile(map.stamp), { id, ...changesTo(map, state.saved) });
        throw new MapAsk({ need: 'save', id, stamp: map.stamp });
      },
    };
  };
}

/** The standalone dashboard's copy. Its file holds one document for each repository. */
const packed = ({ lots, map: id }) => async () => {
  const saved = await lots.previous(id);
  return { map: saved, salt: id, shared: true, keep: (map, signal) => lots.save(id, map, saved?.stamp, signal) };
};

/** Without a store, a map lasts as long as the process that read it. */
const local = new Map();
const passing = async ({ home }) => {
  const state = remember(local, home);
  return { map: state.map, keep: async map => { state.map = map; } };
};

export function mapDesk(cache) {
  if (cache?.lots) return packed(cache);
  const directory = cache?.retention === 'derived' && typeof cache.directory === 'string' && isAbsolute(cache.directory) ? cache.directory : undefined;
  const open = directory && hosted(directory, new Map());
  return (request, signal) => open && request.selection ? open(request, signal) : passing(request);
}

/** Names one repository of one project by its Git folder, which its worktrees share. */
export const homeOf = (environmentId, projectId, folder) => stampOf([environmentId, projectId ?? null, folder]);
