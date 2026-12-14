import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { Resident } from './residents.ts';
import { StreetGuide } from './StreetGuide.tsx';

function population(...pendingStreets: number[]): Resident[][] {
  return Array.from({ length: 50 }, (_, index) =>
    Array.from({ length: 4 }, (_, place): Resident => {
      const id = `Resident ${index * 4 + place + 1}`;
      return {
        actor: {
          id,
          name: id,
          provider: 'codex',
          link: 'root',
          parentId: null,
          status: place === 0 ? 'running' : 'idle',
          startedAt: null,
          endedAt: null,
        },
        district: index < 25 ? 'north' : 'south',
        place,
        active: [],
        requests: place === 3 && pendingStreets.includes(index + 1) ? 1 : 0,
      };
    }),
  );
}

const discriminators = new Map<string, string>();
const nextRequest = { name: 'Next request' };

it('cycles off page, across neighborhoods and back by keyboard among 200 residents', async () => {
  const user = userEvent.setup();
  const streets = population(1, 9, 50);
  function Directory() {
    const [index, walk] = useState(0);
    return (
      <StreetGuide streets={streets} index={index} walk={walk} discriminators={discriminators} stale={false} />
    );
  }
  render(<Directory />);
  expect(screen.queryByRole('button', { name: /^Street (9|50),/ })).toBeNull();
  const next = screen.getByRole('button', nextRequest);
  for (let i = 0; i < 3 && document.activeElement !== next; i++) await user.tab();
  expect(document.activeElement).toBe(next);

  for (const street of [9, 50, 1]) {
    await user.keyboard('{Enter}');
    const name = new RegExp(`^Street ${street}, .*1 request`);
    expect(screen.getByRole('button', { current: 'location', name })).toBeTruthy();
    expect(document.activeElement).toBe(next);
  }
});

it('skips settled requests, revisits the only pending street and removes the jump when clear', async () => {
  const user = userEvent.setup();
  const walk = vi.fn();
  const props = { index: 8, walk, discriminators, stale: false };
  const { rerender } = render(<StreetGuide {...props} streets={population(9, 50)} />);
  screen.getByRole('button', nextRequest).focus();
  rerender(<StreetGuide {...props} streets={population(9)} />);
  expect(walk).not.toHaveBeenCalled();
  await user.keyboard(' ');
  expect(walk).toHaveBeenCalledWith(8);
  rerender(<StreetGuide {...props} index={0} streets={population()} />);
  expect(screen.queryByRole('button', nextRequest)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { current: 'location' }));
  expect(walk).toHaveBeenCalledOnce();
  const neighborhood = screen.getByRole('combobox', { name: 'Neighborhood' });
  neighborhood.focus();
  rerender(<StreetGuide {...props} streets={population(50)} />);
  rerender(<StreetGuide {...props} streets={population()} />);
  expect(document.activeElement).toBe(neighborhood);
});
