import { agentWord, recordWord } from '../agentState.ts';
import { actorLabel, providerName, type FileObservation, type RepositoryEntry, type RepositorySurvey, type ToolObservation,
  type TravelPlace } from '../model.ts';
import { tipKind } from './checkoutLandings.ts';
import { doorstepFile } from './coast.ts';
import type { HomeGate } from './coastalDistrict.ts';
import type { Address } from './coastalRoutes.ts';
import { working, type Resident } from './residents.ts';

// A civic interior furnishes a non-file building with what the world already
// knows about that address: its surveyed entry, the agent threads housed or
// working there, their recorded file changes and tool runs, verified code
// links, branch tips and onward streets. It never names declarations, invents
// occupants or infers activity. An empty building says so.

/** The architectural theme picks furniture only. It carries no claim about code. */
export type CivicTheme = 'gatehouse' | 'home' | 'hall' | 'workshop' |
  'library' | 'observatory' | 'glasshouse' | 'forge' | 'mill' | 'cottage';

export type CivicAction =
  | { kind: 'visit-resident'; actorId: string; label: string }
  | { kind: 'requests'; actorId: string; label: string }
  | { kind: 'open-source'; actorId: string; path: string; label: string }
  | { kind: 'inspect'; checkoutId: string; path: string; label: string }
  | { kind: 'walk-to'; key: string; label: string }
  | { kind: 'enter-region'; projectId: string; directory: string; label: string }
  | { kind: 'visit-project'; projectId: string; label: string }
  | { kind: 'parent-folder'; label: string };

type RoomBase = { id: string; title: string; detail: string; actions: CivicAction[] };
export type CivicRoom = RoomBase & (
  | { kind: 'resident'; state: 'working' | 'waiting' | 'quiet'; requests: number }
  | { kind: 'change'; additions?: number; deletions?: number; removed: boolean }
  | { kind: 'tool'; outcome: ToolObservation['status']; test: boolean }
  | { kind: 'ledger'; files: number; changed: number }
  | { kind: 'branch'; current: boolean; ahead: number | null; behind: number | null }
  | { kind: 'move'; removed: boolean }
  | { kind: 'street'; folder: boolean }
);

export type CivicPlan = {
  key: string;
  theme: CivicTheme;
  title: string;
  subtitle: string;
  /** Short facts for the attic plaques and the panel. */
  facts: string[];
  rooms: CivicRoom[];
  /** Rooms left out after the bound, never silently dropped. */
  omitted: number;
  actions: CivicAction[];
  provenance: string[];
  empty: string;
};

/** The shared scene draws a page of rooms inside the house cutaway shell. */
export type CivicView = {
  civic: Pick<CivicPlan, 'key' | 'theme' | 'title' | 'facts'>;
  rooms: readonly CivicRoom[];
};

export const civicRoomLimit = 24;

/** What the walk can do right now. Each flag gates the actions a plan offers. */
export type CivicAbilities = {
  /** The checkout whose files the walk may inspect, when inspection is available. */
  inspect?: string | undefined;
  /** The resident selected for the source viewer. */
  selectedId?: string | null | undefined;
  openSource?: boolean;
  /** The host opens another project's files and requests over this world. */
  opensElsewhere?: boolean;
  requests?: boolean;
  /** Plot keys the walker can reach on foot. */
  reachable?: ReadonlySet<string> | undefined;
  regionTravel?: boolean;
  projectVisit?: boolean;
  names?: ReadonlyMap<string, string>;
};

export type CivicSource =
  | { kind: 'project'; key: string; project: TravelPlace; current: boolean; streets: readonly { key: string; entry: RepositoryEntry }[] }
  | { kind: 'home'; key: string; home: HomeGate; residents: readonly Resident[] }
  | { kind: 'civic'; key: Address; label: string; residents: readonly Resident[]; survey?: RepositorySurvey | undefined;
    directory?: string; parent?: boolean; projects?: readonly { key: string; place: TravelPlace; current: boolean }[] };

const civicThemes: Partial<Record<Address, CivicTheme>> = {
  hall: 'hall', workshop: 'workshop', library: 'library', observatory: 'observatory',
  glasshouse: 'glasshouse', forge: 'forge', mill: 'mill', cottage: 'cottage',
};

/** Outdoor places are not buildings and get no interior. */
export function civicBuilding(key: string): key is Address {
  return Object.hasOwn(civicThemes, key);
}

function plural(count: number, one: string, many = one + 's') {
  return count + ' ' + (count === 1 ? one : many);
}

function residentRoom(row: Resident, abilities: CivicAbilities, file?: string): CivicRoom {
  const { actor } = row;
  const name = actorLabel(actor, abilities.names ?? new Map());
  const state = row.requests > 0 ? 'waiting' : working(row) ? 'working' : 'quiet';
  const actions: CivicAction[] = [{ kind: 'visit-resident', actorId: actor.id, label: 'Visit ' + name }];
  if (row.requests > 0 && abilities.requests) actions.push({ kind: 'requests', actorId: actor.id, label: 'Show requests' });
  if (file && abilities.openSource && abilities.selectedId === actor.id)
    actions.push({ kind: 'open-source', actorId: actor.id, path: file, label: 'Open source · ' + file });
  const detail = [providerName(actor.provider), agentWord(row), row.wants,
    row.active.length && !row.requests ? plural(row.active.length, 'active operation') : '',
    file ? 'At ' + file : ''].filter(Boolean).join(' · ');
  return { id: 'resident:' + actor.id, kind: 'resident', title: name, detail, actions, state, requests: row.requests };
}

/** The current path of a recorded file, following completed moves. Null when it was removed. */
function currentPath(row: Resident, item: FileObservation) {
  const resolved = row.home?.resolved?.get(item);
  return resolved === undefined ? item.path : resolved;
}

function changeRooms(rows: readonly Resident[], abilities: CivicAbilities) {
  const latest = new Map<string, { item: FileObservation; row: Resident; path: string | null }>();
  for (const row of rows) {
    const checkout = row.actor.checkout?.id;
    if (!checkout) continue;
    for (const item of row.actor.files ?? []) {
      // Only this resident's own checkout. A record without a checkout cannot be placed.
      if (item.checkoutId !== checkout || !Number.isFinite(Date.parse(item.at))) continue;
      const path = currentPath(row, item);
      const key = JSON.stringify([checkout, path ?? item.path]);
      const prior = latest.get(key);
      if (!prior || prior.item.at < item.at) latest.set(key, { item, row, path });
    }
  }
  return [...latest.values()].sort((a, b) => a.item.at < b.item.at ? 1 : a.item.at > b.item.at ? -1 : 0)
    .map(({ item, row, path }): CivicRoom => {
      const shown = path ?? item.path;
      const actions: CivicAction[] = [];
      if (path && abilities.inspect && abilities.inspect === item.checkoutId)
        actions.push({ kind: 'inspect', checkoutId: abilities.inspect, path, label: 'Inspect ' + path });
      const counts = [item.additions !== undefined && '+' + item.additions, item.deletions !== undefined && '−' + item.deletions]
        .filter(Boolean).join(' ');
      const detail = [item.kind === 'checkpoint' ? 'Checkpoint' : 'File change', recordWord(item.status), counts,
        path === null ? 'Since removed' : path !== item.path ? 'Recorded as ' + item.path : '',
        actorLabel(row.actor, abilities.names ?? new Map()), item.at].filter(Boolean).join(' · ');
      return {
        id: 'change:' + item.checkoutId + ':' + shown, kind: 'change', title: shown, detail, actions,
        removed: path === null,
        ...(item.additions !== undefined && { additions: item.additions }),
        ...(item.deletions !== undefined && { deletions: item.deletions }),
      };
    });
}

function toolRooms(rows: readonly Resident[], abilities: CivicAbilities) {
  const out: { at: string; room: CivicRoom }[] = [];
  for (const row of rows) {
    const checkout = row.actor.checkout?.id;
    for (const tool of row.actor.tools ?? []) {
      if (!checkout || tool.checkoutId !== checkout || !Number.isFinite(Date.parse(tool.at))) continue;
      const paths = tool.fileAccess?.paths ?? [];
      const detail = [recordWord(tool.status), tool.exitCode !== undefined ? 'Exit ' + tool.exitCode : '',
        paths.length ? plural(paths.length, (tool.fileAccess!.kind === 'read' ? 'file read' : 'path searched'),
          tool.fileAccess!.kind === 'read' ? 'files read' : 'paths searched') : '',
        actorLabel(row.actor, abilities.names ?? new Map()), tool.at].filter(Boolean).join(' · ');
      const actions: CivicAction[] = [];
      if (tool.fileAccess?.kind === 'read' && abilities.inspect === tool.checkoutId) {
        for (const path of paths.slice(0, 3)) actions.push({ kind: 'inspect', checkoutId: checkout, path, label: 'Inspect ' + path });
      }
      const label = { command: 'Command', test: 'Test run', file_search: 'File search', web_search: 'Web search', message: 'Message' }[tool.kind];
      out.push({ at: tool.at, room: { id: 'tool:' + tool.id, kind: 'tool', title: label, detail, actions,
        outcome: tool.status, test: tool.kind === 'test' } });
    }
  }
  return out.sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : 0).map(item => item.room);
}

function bound(rooms: CivicRoom[]) {
  return { rooms: rooms.slice(0, civicRoomLimit), omitted: Math.max(0, rooms.length - civicRoomLimit) };
}

function surveyProvenance(survey: RepositorySurvey | undefined) {
  if (!survey) return ['No directory survey at this address.'];
  return [
    'Checkout ' + survey.checkoutId + (survey.branch ? ' · ' + survey.branch : ''),
    survey.head ? 'Revision ' + survey.head : 'Revision unavailable',
    survey.source === 'indexed' ? 'Indexed generation ' + survey.generation
      : survey.source === 'workspace' ? 'Workspace survey · Visible entries only' : 'Git survey',
    'Observed ' + new Date(survey.observedAt).toISOString(),
    ...(survey.partial ? ['Partial directory'] : []),
  ];
}

const residentProvenance = 'Agents and records come from T3 thread activity in each agent’s own checkout.';


export function civicPlan(source: CivicSource, abilities: CivicAbilities = {}): CivicPlan {
  const reach = (key: string) => abilities.reachable?.has(key) ?? false;
  switch (source.kind) {
    case 'project': {
      const { project } = source;
      const streets = source.streets.map(({ key, entry }): CivicRoom => ({
        id: 'street:' + key, kind: 'street', title: entry.path, folder: entry.folder,
        detail: (entry.folder ? plural(entry.files, 'file') + ' · ' : 'File · ') + entry.changed + ' changed',
        actions: reach(key) ? [{ kind: 'walk-to', key, label: 'Walk to ' + entry.path }] : [],
      }));
      const { rooms, omitted } = bound(streets);
      const actions: CivicAction[] = [];
      if (!source.current && abilities.regionTravel)
        actions.push({ kind: 'enter-region', projectId: project.id, directory: '', label: 'Walk into ' + project.label });
      if (!source.current && abilities.projectVisit)
        actions.push({ kind: 'visit-project', projectId: project.id, label: (abilities.regionTravel && !abilities.opensElsewhere ? 'Open workspace · ' : 'Visit ') + project.label });
      return {
        key: source.key, theme: 'gatehouse', title: project.label, subtitle: source.current ? 'Current project' : 'Town gate',
        facts: [project.group, ...(streets.length ? [plural(streets.length, 'surveyed street door')] : [])],
        rooms, omitted, actions,
        provenance: [project.group + ' · ' + project.id, 'Street doors list entries already surveyed on this walk.'],
        empty: source.current ? 'You are in this project.' : 'No streets surveyed yet. Walk into the project to read them.',
      };
    }
    case 'home': {
      const rows = source.residents;
      const residents = rows.map(row => residentRoom(row, abilities, doorstepFile(row)));
      const { rooms, omitted } = bound([...residents, ...changeRooms(rows, abilities), ...toolRooms(rows, abilities)]);
      return {
        key: source.key, theme: 'home', title: source.home.label, subtitle: 'Resident home',
        facts: rows.length ? rows.map(row => row.actor.checkout?.branch ?? row.actor.checkout?.name ?? providerName(row.actor.provider)) : [],
        rooms, omitted, actions: [], provenance: [residentProvenance],
        empty: 'Nobody lives here now.',
      };
    }
    case 'civic': {
      const theme = civicThemes[source.key]!;
      const rows = source.residents;
      const residents = rows.map(row => residentRoom(row, abilities, doorstepFile(row)));
      const records = [...changeRooms(rows, abilities), ...(source.key === 'workshop' || source.key === 'hall' ? [] : toolRooms(rows, abilities))];
      const actions: CivicAction[] = [];
      const extra: CivicRoom[] = [];
      const facts: string[] = [];
      const provenance: string[] = [residentProvenance];
      if (source.key === 'hall') {
        const survey = source.survey;
        if (survey) {
          // File and change counts cover the entries on this street, never the unseen rest of the directory.
          const files = survey.entries.reduce((n, entry) => n + entry.files, 0);
          const changed = survey.entries.reduce((n, entry) => n + entry.changed, 0);
          extra.push({ id: 'ledger:' + (source.directory ?? ''), kind: 'ledger', title: source.directory || 'Project root',
            files, changed, actions: [],
            detail: plural(survey.entries.length, 'entry', 'entries') + ' on this street of ' + survey.total +
              ' · ' + plural(files, 'file') + ' · ' + changed + ' changed' + (survey.partial ? ' · Partial directory' : '') });
          for (const tip of survey.tips) {
            const name = tip.name ?? 'Detached head';
            extra.push({ id: 'branch:' + (tip.checkoutId ?? '') + ':' + name, kind: 'branch', title: name,
              current: tip.current, ahead: tip.ahead, behind: tip.behind, actions: [],
              detail: [tipKind(tip), tip.worktree, tip.primary ? 'Base branch' : '',
                tip.ahead !== null ? tip.ahead + ' ahead' : '', tip.behind !== null ? tip.behind + ' behind' : '',
                tip.prunable ? 'Prunable' : ''].filter(Boolean).join(' · ') });
          }
          for (const change of survey.changes.slice(0, 6)) {
            extra.push({ id: 'move:' + change.from + ':' + (change.to ?? ''), kind: 'move', removed: change.to === null,
              title: change.to === null ? change.from : change.from + ' → ' + change.to, actions: [],
              detail: change.to === null ? 'Removed since the baseline' : 'Moved since the baseline' });
          }
          facts.push(plural(survey.total, 'entry', 'entries'), plural(survey.tips.length, 'branch tip'));
          if (survey.changes.length) facts.push(plural(survey.changes.length, 'recorded move'));
          provenance.unshift(...surveyProvenance(survey));
          if (source.parent) actions.push({ kind: 'parent-folder', label: 'Parent folder' });
        }
        for (const { key, place, current } of source.projects ?? []) {
          extra.push({ id: 'street:' + key, kind: 'street', title: place.label, folder: true,
            detail: place.group + (current ? ' · Current project' : ''),
            actions: !current && reach(key) ? [{ kind: 'walk-to', key, label: 'Walk to ' + place.label + ' gate' }] : [] });
        }
      }
      if (rows.length) facts.push(plural(rows.length, 'resident'));
      const { rooms, omitted } = bound([...extra, ...residents, ...records]);
      return {
        key: source.key, theme, title: source.label, subtitle: source.key === 'hall' ? 'Guild hall · Records' : 'Civic building',
        facts, rooms, omitted, actions, provenance,
        empty: 'No agent works here right now.',
      };
    }
  }
}

export function civicPage(plan: CivicPlan, start: number, size: number): CivicView {
  const { key, theme, title, facts } = plan;
  return { civic: { key, theme, title, facts }, rooms: plan.rooms.slice(start, start + size) };
}
