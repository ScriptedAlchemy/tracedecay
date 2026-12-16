import type { Definition, SourceFile } from './program.ts';

/**
 * A room may come from the analyzed program or from a verified directory that
 * only names declarations. Missing fields are unknown, never empty evidence.
 */
export type RoomSource = Pick<Definition, 'id' | 'name' | 'kind' | 'line'> & { owner?: string } &
  Partial<Pick<Definition, 'endLine' | 'visibility' | 'exported' | 'blocks' | 'limitations'>>;
export type HouseSource = Pick<SourceFile, 'path'> & Partial<Pick<SourceFile, 'definitions' | 'diagnostics' | 'nativeCalls'>>;

// Everything the file cutaway draws besides its signs comes from this
// derivation. Each fact names analyzer output that supports it; names, line
// numbers and members never imply behavior on their own.

export type RoomStyle = 'routine' | 'constructor' | 'getter' | 'setter' | 'nested';

export type RoomFacts = {
  id: string;
  style: RoomStyle;
  /** Readable subordinate plate: visibility, kind, lexical owner, line. */
  plate: string;
  locked: boolean;
  exported: boolean;
  awaits: boolean;
  loops: boolean;
  throws: boolean;
  /** Compiler diagnostics whose line falls inside the declaration. */
  diagnostics: number;
  /** The analyzer recorded a limitation for this declaration's interior. */
  bounded: boolean;
};

/** A statically bound call between two rooms on the current page. */
export type RoomLink = { from: number; to: number; binding: 'resolved' | 'candidate' };

/** Calls that leave the file: a module specifier outside the graph, or resolved declarations elsewhere. */
export type Port = { label: string; rooms: number[] };

/** A `this` member a page room reads or writes, excluding the owner's own declarations. */
export type StateDrawer = { owner: string; name: string; written: boolean; read: boolean; rooms: number[] };

export type HouseEvidence = {
  rooms: RoomFacts[];
  owner: string | undefined;
  links: RoomLink[];
  ports: Port[];
  state: StateDrawer[];
  /** Analyzed declarations in the whole file, when the file carries them. */
  total: number | undefined;
};

// A Map keeps `constructor` from resolving through Object.prototype.
const styles = new Map<string, RoomStyle>([
  ['constructor', 'constructor'], ['getter', 'getter'], ['setter', 'setter'], ['callback', 'nested'], ['arrow', 'nested'],
]);

function head(owner: string) {
  return owner.split('.')[0] ?? '';
}

/** The lexical owner shared by most of the page, when at least two rooms share it. */
function commonOwner(shown: readonly RoomSource[]) {
  const counts = new Map<string, number>();
  for (const { owner } of shown) if (owner) counts.set(head(owner), (counts.get(head(owner)) ?? 0) + 1);
  let best: string | undefined, most = 1;
  for (const [owner, count] of counts) if (count > most) [best, most] = [owner, count];
  return best;
}

function plate(definition: RoomSource, owner: string | undefined) {
  const kind = definition.kind;
  const parts = [definition.visibility && definition.visibility !== 'public' ? definition.visibility + ' ' + kind : kind];
  const inner = definition.owner && definition.owner !== owner
    ? owner && definition.owner.startsWith(owner + '.') ? definition.owner.slice(owner.length + 1) : definition.owner
    : undefined;
  if (inner) parts.push('in ' + inner.split('.').at(-1));
  // Callback signs already carry their line to separate same-named sites.
  if (kind !== 'callback') parts.push('L' + definition.line);
  return parts.join(' · ');
}

// A direct `this` member. Deeper paths, calls and element access touch
// another object, so they are not drawers of the owner.
const member = /^this\.(#?[\p{L}\p{N}_$]+)(?![\p{L}\p{N}_$]|\s*(?:[.([]|\?\.))/u;

export function houseEvidence(file: HouseSource, shown: readonly RoomSource[]): HouseEvidence {
  const owner = commonOwner(shown);
  const index = new Map(shown.map((definition, i) => [definition.id, i]));
  const inFile = file.definitions && new Set(file.definitions.map(definition => definition.id));
  const links = new Map<string, RoomLink>();
  for (const link of file.nativeCalls ?? []) {
    const from = index.get(link.source), to = index.get(link.target);
    if (from !== undefined && to !== undefined && from !== to)
      links.set(from + '>' + to + ':resolved', { from, to, binding: 'resolved' });
  }
  const ports = new Map<string, Set<number>>();
  const state = new Map<string, StateDrawer>();
  const rooms = shown.map((definition, i): RoomFacts => {
    const operations = definition.blocks?.flatMap(block => block.operations) ?? [];
    const methods = new Set(file.definitions?.filter(d => d.owner === definition.owner).map(d => d.name));
    for (const operation of operations) {
      if (operation.kind === 'call') {
        const target = operation.target === undefined ? undefined : index.get(operation.target);
        if (target !== undefined && target !== i && operation.binding !== 'unresolved') {
          const binding = operation.binding === 'resolved' ? 'resolved' : 'candidate';
          const key = i + '>' + target + ':' + binding;
          links.set(key, { from: i, to: target, binding });
        } else if (operation.externalModule) {
          ports.set(operation.externalModule, (ports.get(operation.externalModule) ?? new Set()).add(i));
        } else if (operation.binding === 'resolved' && operation.target && inFile && !inFile.has(operation.target)) {
          ports.set('', (ports.get('') ?? new Set()).add(i));
        }
      }
      // Only declared class and object members have an analyzed receiver,
      // and a field is told from a method only against the whole file.
      if (!definition.visibility || !file.definitions || (operation.kind !== 'read' && operation.kind !== 'write')) continue;
      if (operation.reference !== 'member') continue;
      const match = member.exec(operation.text);
      const name = match?.[1];
      if (!name || methods.has(name)) continue;
      const owner = definition.owner ?? '';
      const key = owner + '\0' + name;
      const drawer = state.get(key) ?? { owner, name, written: false, read: false, rooms: [] };
      drawer.written ||= operation.kind === 'write';
      drawer.read ||= operation.kind === 'read';
      if (!drawer.rooms.includes(i)) drawer.rooms.push(i);
      state.set(key, drawer);
    }
    const end = definition.endLine;
    const diagnostics = end === undefined ? 0 :
      file.diagnostics?.filter(d => d.line >= definition.line && d.line <= end).length ?? 0;
    return {
      id: definition.id,
      style: styles.get(definition.kind.replace(/^static /, '')) ?? 'routine',
      plate: plate(definition, owner),
      locked: definition.visibility === 'private',
      exported: definition.exported === true,
      awaits: operations.some(o => o.kind === 'await'),
      loops: operations.some(o => o.kind === 'loop'),
      throws: operations.some(o => o.kind === 'throw'),
      diagnostics,
      bounded: !!definition.limitations?.length,
    };
  });
  return {
    rooms, owner, links: [...links.values()],
    ports: [...ports].map(([label, at]) => ({ label: label || 'other files', rooms: [...at] }))
      .sort((a, b) => b.rooms.length - a.rooms.length || (a.label < b.label ? -1 : 1)),
    state: [...state.values()].sort((a, b) => b.rooms.length - a.rooms.length || (a.name < b.name ? -1 : 1)),
    total: file.definitions?.length,
  };
}
