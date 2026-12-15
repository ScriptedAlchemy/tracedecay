import type { FileView } from './program.ts';

export const bays = 6;

export function FileFront({ house, pickDefinition, choose }: {
  house: FileView;
  pickDefinition: ((x: number, y: number) => string | undefined) | undefined;
  choose: (id: string) => void;
}) {
  if (!pickDefinition || !house.definitions.length) return null;
  return <div className="td-file-front" aria-hidden="true" onClick={event => {
    const id = pickDefinition(event.clientX, event.clientY);
    if (id && house.definitions.some(item => item.id === id)) choose(id);
  }} />;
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
