import type { FileView } from './program.ts';

export type PickDeclaration = (x: number, y: number) =>
  string | { id: string; block: number; index: number; operationId: string } | undefined;

export const bays = 6;

export function FileFront({ house, pickDefinition, choose }: {
  house: FileView;
  pickDefinition: PickDeclaration | undefined;
  choose: (id: string, block?: number, operation?: number) => void;
}) {
  if (!pickDefinition || !house.definitions.length) return null;
  return <div className="td-file-front" aria-hidden="true" onClick={event => {
    const hit = pickDefinition(event.clientX, event.clientY);
    if (!hit) return;
    const id = typeof hit === 'string' ? hit : hit.id;
    const definition = house.definitions.find(item => item.id === id);
    if (!definition) return;
    if (typeof hit === 'string') choose(id);
    else if (definition.blocks?.[hit.block]?.operations[hit.index]?.id === hit.operationId)
      choose(id, hit.block, hit.index);
  }} />;
}

export function FileAddress({ path, revision }: { path: string; revision: string | null }) {
  return <span className="td-symbol-address">
    <span>{path}</span>
    <span title={revision ?? undefined}>{revision?.slice(0, 12) ?? 'No revision'}</span>
  </span>;
}

export function RoomFloors({ count, start, setFloor }: {
  count: number;
  start: number;
  setFloor: (floor: number) => void;
}) {
  return <div className="td-file-floors">
    <small>Choose a sign on the building or a name below.</small>
    {count > bays && <>
      <button type="button" disabled={!start} onClick={() => setFloor(start / bays - 1)}>Previous rooms</button>
      <span>{start + 1}–{Math.min(start + bays, count)}</span>
      <button type="button" disabled={start + bays >= count}
        onClick={() => setFloor(start / bays + 1)}>Next rooms</button>
    </>}
  </div>;
}
