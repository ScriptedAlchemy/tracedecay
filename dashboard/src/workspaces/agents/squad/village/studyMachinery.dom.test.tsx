import { createHash } from 'node:crypto';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Symbols } from './Symbols.tsx';
import type { PickDeclaration } from './FileFront.tsx';
import type { Program } from './program.ts';
import type { ProjectWork } from '../model.ts';

it('opens the exact clicked block and operation and rejects stale or off-floor station hits', async () => {
  const file = { path: 'src/ledger.ts', digest: 'a'.repeat(64) };
  const position = { line: 8, endLine: 8 };
  const program: Program = {
    format: 'bramblewick.program/1', analyzer: 'test', configuration: 'test', revision: 'rev', dirty: false,
    limitations: [], files: [{ ...file, status: 'analyzed', diagnostics: [], limitations: [],
      definitions: Array.from({ length: 7 }, (_, i) => ({
        id: 'owner-' + i, name: 'charge', owner: 'Ledger' + i, kind: 'method', exported: false,
        line: 1, endLine: 9, limitations: [], blocks: [
          { id: 'entry', operations: [], exits: [{ kind: 'next', to: 'dispatch' }] },
          { id: 'dispatch', exits: [], operations: [
            { id: 'read-' + i, kind: 'read', text: 'amount', ...position },
            { id: 'send-' + i, kind: 'call', text: 'send(amount)', binding: 'unresolved', ...position },
          ] },
        ],
      })),
    }],
  };
  const bytes = Buffer.from(JSON.stringify(program));
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async () => ({
    state: 'page', checkoutId: 'fixture', head: 'rev', offset: 0, next: null, gzip: false,
    generation: createHash('sha256').update(bytes).digest('hex'), data: bytes.toString('base64'),
  }));
  const show = vi.fn();
  const hit = { id: 'owner-6', block: 1, index: 1, operationId: 'send-6' };
  const pick = vi.fn<PickDeclaration>()
    .mockReturnValueOnce({ ...hit, id: 'owner-0', operationId: 'send-0' })
    .mockReturnValueOnce({ ...hit, operationId: 'before-edit' })
    .mockReturnValueOnce({ ...hit, index: 0 })
    .mockReturnValueOnce({ ...hit, block: 9 })
    .mockReturnValueOnce(hit)
    .mockReturnValueOnce(hit.id);
  const view = render(<Symbols path={file.path} checkoutId="fixture" revision="rev"
    readPlaces={readPlaces} show={show} pickDefinition={pick} />);
  const button = (name: string) => screen.getByRole('button', { name });
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: 'Next rooms' }));
  const click = () => fireEvent.click(view.container.querySelector('.td-file-front')!, { clientX: 61, clientY: 99 });
  for (let i = 0; i < 4; i++) {
    click();
    expect(show.mock.lastCall?.[0].definitions.map((item: { id: string }) => item.id)).toEqual([hit.id]);
    expect(screen.queryByText('Back')).toBeNull();
  }
  click();
  expect(pick).toHaveBeenLastCalledWith(61, 99);
  expect(show.mock.lastCall?.[0]).toMatchObject({ definition: { id: hit.id }, block: 1, operation: 1 });
  expect(screen.getByText('send(amount)')).toBeTruthy();
  fireEvent.click(button('Back'));
  click();
  expect(show.mock.lastCall?.[0]).toMatchObject({ definition: { id: hit.id }, block: 0, operation: 0 });
  expect(readPlaces).toHaveBeenCalledTimes(1);
});
