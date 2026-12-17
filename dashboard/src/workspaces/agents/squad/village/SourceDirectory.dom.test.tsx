import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { IndexedSurvey, VerifiedSource } from '../model.ts';
import { SourceDirectory } from './SourceDirectory.tsx';

const survey: IndexedSurvey = {
  source: 'indexed', projectId: 'project', generation: 'generation', checkoutId: 'checkout', branch: 'main',
  head: 'head', baseline: null, shallow: false, count: 1, total: 1, partial: false, observedAt: 1,
  tips: [], entries: [], largest: [], changes: [],
};
const file: VerifiedSource = {
  path: 'src/a.ts', digest: 'digest', generation: 'generation', source: 'one\ntwo', limitations: [],
  symbols: [{ id: 'run', occurrence: 'run-occurrence', name: 'run', kind: 'function', line: 1, endLine: 2 }],
};

it('goes back one level per Escape press and ignores a held repeat', async () => {
  const close = vi.fn();
  const visit = { scope: 'scope', survey, path: file.path, readSource: async () => file,
    pinSymbol: undefined, invalidate: vi.fn() };
  render(<SourceDirectory visit={visit} close={close} show={vi.fn()} pickDefinition={vi.fn()} />);
  const picker = await screen.findByRole<HTMLSelectElement>('combobox');
  fireEvent.change(picker, { target: { value: 'run' } });
  fireEvent.keyDown(picker, { key: 'Escape' });
  expect(picker.value).toBe('');
  fireEvent.keyDown(picker, { key: 'Escape', repeat: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(picker, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});
