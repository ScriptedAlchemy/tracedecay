import { describe, expect, it } from 'vitest';
import * as T from 'three';
import { functionRoom } from './functionRoom.ts';
import { rerun, station, stationSign } from './operationLabel.ts';
import type { Definition, Operation } from './program.ts';

const call = (id: string, extra: Partial<Operation> = {}): Operation =>
  ({ id, kind: 'call', text: id + '()', line: 4, endLine: 4, binding: 'unresolved', ...extra });

describe('state holder stations', () => {
  it('names each holder and says when it runs again', () => {
    const effect = call('useEffect', { role: 'effect', dependencies: ['id', 'name'] });
    expect(station(effect)).toEqual({ name: 'Effect', machine: 'await' });
    expect(stationSign(effect)).toBe('effect · L4');
    expect(rerun(effect)).toBe('on id, name');
    expect(rerun({ ...effect, dependencies: [] })).toBe('once');
    expect(rerun({ ...effect, dependencies: 'always' })).toBe('every pass');
    expect(rerun({ ...effect, dependencies: 'dynamic' })).toBe('unread list');
    expect(rerun(call('plain'))).toBeUndefined();
    expect(station(call('plain'))).toEqual({ name: 'call', machine: 'call' });
    // A send stays a write on a channel. It is not recast as a call.
    expect(station({ ...call('send'), kind: 'write', role: 'channel' })).toEqual({ name: 'Channel', machine: 'write' });
  });

  it('stands a different machine on a hook than on an ordinary call', () => {
    // Benches batch their parts, so compare the geometry each one mounts.
    const bench = (operation: Operation) => {
      const definition: Definition = { id: 'panel', name: 'Panel', owner: '', kind: 'function', line: 1, endLine: 9,
        exported: true, limitations: [], blocks: [{ id: 'b', operations: [operation], exits: [] }] };
      const room = new T.Group();
      functionRoom(room, definition, 0);
      const mounted = room.children.find(part => part.name === 'function-operation')!;
      let vertices = 0;
      mounted.traverse(part => { if (part instanceof T.Mesh) vertices += part.geometry.getAttribute('position').count; });
      return { role: mounted.userData.role, vertices };
    };
    const hook = bench(call('same', { role: 'state' })), plain = bench(call('same'));
    expect([hook.role, plain.role]).toEqual(['state', undefined]);
    expect(hook.vertices).toBeGreaterThan(0);
    expect(hook.vertices).not.toBe(plain.vertices);
  });
});
