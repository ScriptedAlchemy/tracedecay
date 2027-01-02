import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { mountWorld } from './world.ts';
import type { Resident } from './residents.ts';
import { Village } from './Village.tsx';

const scene = vi.hoisted(() => ({
  visit: vi.fn(),
  update: vi.fn<ReturnType<typeof mountWorld>['update']>(),
  reset: vi.fn(),
  close: vi.fn(),
}));
vi.mock('./CoastalWalk.tsx', () => ({ default: () => null }));
vi.mock('./world.ts', () => ({ mountWorld: () => scene }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const button = (name: string) => screen.getByRole('button', { name });
const slider = () => screen.getByRole<HTMLInputElement>('slider', { name: 'Replay position' });
const caption = () => screen.getByRole('listitem').textContent;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function fixture() {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const actor = {
    provider: 'codex',
    status: 'running',
    startedAt: null,
    endedAt: null,
  };
  const lead: Resident = {
    place: 0,
    actor: {
      ...actor,
      id: 'lead',
      name: 'Rowan',
      link: 'root',
      parentId: null,
      files: [{
        id: 'edit', path: 'src/worker.ts', checkoutId: null,
        kind: 'file_change', status: 'completed', action: 'update', at: '2026-12-10T10:00:00Z',
      }],
      tools: [{
        id: 'build', checkoutId: null, kind: 'test', status: 'failed', exitCode: 7, at: '2026-12-10T10:00:05Z',
      }],
    },
    active: [],
    requests: 0,
  };
  const child: Resident = {
    place: 1,
    actor: {
      ...actor,
      id: 'child',
      name: 'Basil',
      link: 'linked',
      parentId: 'lead',
      files: [{
        id: 'patch', path: 'src/rejected.ts', checkoutId: null,
        kind: 'file_change', status: 'failed', action: 'update', at: '2026-12-10T10:00:10Z',
      }],
    },
    active: [{ id: 'live', actorId: 'child', kind: 'command', label: 'Checking the patch', status: 'running' }],
    requests: 1,
    requestIds: ['child-approval'],
  };
  return {
    media,
    lead,
    child,
    props: {
      streets: [[lead, child]],
      selectedId: null,
      onSelect: vi.fn(),
      onUnavailable: vi.fn(),
      stale: false,
      discriminators: new Map<string, string>(),
      omissions: '0 omitted',
    },
  };
}

async function ready() {
  await waitFor(() => expect((button('Replay') as HTMLButtonElement).disabled).toBe(false));
}

function position(value: number, description: string) {
  expect(slider().valueAsNumber).toBe(value);
  expect(slider().getAttribute('aria-valuetext')).toBe(description);
}

// jsdom has no layout. panelTouchLayout.test.ts in the plugin checks these controls at phone widths in a browser.
it('keeps the playback controls reachable in order from the keyboard', async () => {
  const { props } = fixture();
  const user = userEvent.setup();
  const { container } = render(<Village {...props} />);
  await ready();
  button('Watch').focus();
  await user.tab();
  expect(document.activeElement).toBe(button('Replay'));
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(button('Back to live'));
  await user.tab();
  expect(document.activeElement).toBe(button('Play'));
  await user.keyboard(' ');
  expect(document.activeElement).toBe(button('Pause'));
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(button('Play'));
  expect((button('Previous observation') as HTMLButtonElement).disabled).toBe(true);
  await user.tab();
  expect(document.activeElement).toBe(slider());
  expect(slider().min).toBe('0');
  expect(slider().max).toBe('2');
  position(0, '1 of 3');
  await user.tab();
  expect(document.activeElement).toBe(button('Next observation'));
  await user.keyboard('{Enter}');
  position(1, '2 of 3');
  await user.tab();
  const speed = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Playback speed' });
  expect(document.activeElement).toBe(speed);
  expect(speed.value).toBe('1');
  await user.selectOptions(speed, '2');
  expect(speed.selectedOptions[0]?.text).toBe('2×');
  await user.tab({ shift: true });
  await user.tab({ shift: true });
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(button('Previous observation'));
  await user.keyboard(' ');
  position(0, '1 of 3');
  const controls = container.querySelector<HTMLElement>('.td-town-playback')!;
  expect(controls.parentElement?.matches('.td-town-dock[data-replay=true]')).toBe(true);
  expect(within(controls).getByRole('slider')).toBe(slider());
  expect(within(controls).getByRole('combobox')).toBe(speed);
  button('Back to live').focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(button('Replay'));
});

it('allows the seek row to wrap and the range to shrink within the village', async () => {
  const { props } = fixture();
  const { container } = render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  const style = document.createElement('style');
  style.textContent = readFileSync('src/workspaces/agents/squad/village/Village.css', 'utf8');
  document.head.append(style);
  try {
    const row = container.querySelector('.td-town-seek')!;
    expect(getComputedStyle(row).display).toBe('flex');
    expect(getComputedStyle(row).flexWrap).toBe('wrap');
    expect(getComputedStyle(slider()).minWidth).toBe('0px');
  } finally {
    style.remove();
  }
});

it('applies a faster rate to the remaining time in the current frame', async () => {
  const { props } = fixture();
  render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  await tick(800);
  fireEvent.change(screen.getByRole('combobox', { name: 'Playback speed' }), { target: { value: '2' } });
  await tick(799);
  position(0, '1 of 3');
  await tick(1);
  position(1, '2 of 3');
  expect(caption()).toBe('Rowan · Test command · Failed · Exit code 7');
  await tick(400);
  fireEvent.click(button('Pause'));
  await tick(4800);
  position(1, '2 of 3');
  fireEvent.click(button('Play'));
  await tick(799);
  position(1, '2 of 3');
  await tick(1);
  position(2, '3 of 3');
});

it('seeks to the matching caption and workshop, then restores live linked requests', async () => {
  const { props, child } = fixture();
  const showRequests = vi.fn();
  render(<Village {...props} selectedId="child" onShowRequests={showRequests} />);
  await ready();
  fireEvent.click(button('Replay'));
  vi.useFakeTimers();
  expect(screen.queryByRole('button', { name: 'Show requests' })).toBeNull();
  expect(caption()).toContain('update · Done');
  expect(caption()).toContain('src/worker.ts');
  fireEvent.click(button('Play'));
  fireEvent.change(slider(), { target: { value: '1' } });
  expect(button('Play')).toBeTruthy();
  expect(caption()).toBe('Rowan · Test command · Failed · Exit code 7');
  let frame = scene.update.mock.lastCall!;
  expect(frame[0].flat()[0]).toMatchObject({ recorded: ['test'], active: [], requests: 0 });
  expect(frame[1]).toBe('lead');
  expect(frame[3]).toBe(true);
  await tick(4800);
  position(1, '2 of 3');
  fireEvent.change(slider(), { target: { value: '2' } });
  expect(caption()).toContain('update · Failed');
  expect(caption()).toContain('src/rejected.ts');
  frame = scene.update.mock.lastCall!;
  expect(frame[1]).toBe('child');
  expect(frame[0].flat().find((row) => row.actor.id === 'child')).toMatchObject({
    recorded: ['file_change'], active: [], requests: 0, home: { stage: 0 },
  });
  expect(screen.getByRole('time').getAttribute('datetime')).toBe('2026-12-10T10:00:10.000Z');
  expect(screen.getByRole('list').getAttribute('aria-live')).toBe('polite');
  fireEvent.change(slider(), { target: { value: '0' } });
  expect(caption()).toContain('src/worker.ts');
  expect(scene.update.mock.lastCall?.[0].flat().map((row) => row.actor.id)).toEqual(['lead']);
  fireEvent.click(button('Back to live'));
  expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
  expect(screen.getAllByText('Needs you')).not.toHaveLength(0);
  expect(screen.queryByText('Checking the patch')).toBeNull();
  fireEvent.click(button('Show requests'));
  expect(showRequests).toHaveBeenCalledOnce();
  const live = scene.update.mock.lastCall!;
  expect(live[0].flat().find((row) => row.actor.id === 'child')).toEqual(child);
  expect(live[7]).toBeUndefined();
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('keeps the visible caption when a document is hidden and waits for Play on return', async () => {
  const { props } = fixture();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  fireEvent.click(button('Next observation'));
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  await tick(4800);
  position(1, '2 of 3');
  expect(caption()).toBe('Rowan · Test command · Failed · Exit code 7');
  expect(scene.update.mock.lastCall?.[3]).toBe(true);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  await tick(4800);
  expect(button('Play')).toBeTruthy();
  position(1, '2 of 3');
});

it('keeps playing when the canvas scrolls above the phone viewport but the playback bar is visible', async () => {
  const { props } = fixture();
  vi.stubGlobal('innerWidth', 320);
  const observers = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: IntersectionObserverCallback) {}
    observe(target: Element) { observers.set(target, this.notify); }
    disconnect() { observers.clear(); }
  });
  const { container } = render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  function showIntersection(target: Element, isIntersecting: boolean) {
    act(() => observers.get(target)?.([{ target, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver));
  }
  showIntersection(container.querySelector('canvas')!, false);
  await tick(2400);
  position(1, '2 of 3');
  showIntersection(container.querySelector('.td-town')!, false);
  await tick(4800);
  expect(button('Play')).toBeTruthy();
  position(1, '2 of 3');
});

it('clears replay when its current target disappears and explains the change', async () => {
  const { props, lead } = fixture();
  const { rerender } = render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  fireEvent.change(slider(), { target: { value: '2' } });
  expect(caption()).toContain('src/rejected.ts');
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  rerender(<Village {...props} streets={[[lead]]} />);
  await tick(4800);
  expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
  expect(screen.queryByText('src/rejected.ts')).toBeNull();
  expect(scene.update.mock.lastCall?.[7]).toBeUndefined();
  expect(scene.reset).toHaveBeenCalled();
  expect(screen.getByRole('status').textContent).toBe('Replay stopped because recorded activity changed.');
  fireEvent.click(button('Replay'));
  position(0, '1 of 2');
  expect(screen.queryByRole('status')).toBeNull();
});

it('marks the replay interruption when the observations become stale', async () => {
  const { props } = fixture();
  const { rerender } = render(<Village {...props} selectedId="child" />);
  await ready();
  fireEvent.click(button('Replay'));
  fireEvent.click(button('Next observation'));
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  rerender(<Village {...props} selectedId="child" stale />);
  await tick(4800);
  expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
  expect((button('Replay') as HTMLButtonElement).disabled).toBe(true);
  expect(scene.update.mock.lastCall?.[7]).toBeUndefined();
  expect(screen.getByRole('status').textContent).toBe('Replay stopped because observations are stale.');
  expect(scene.update.mock.lastCall?.[4]).toBe(true);
});

it.each([
  { threadId: 'different-thread' },
  { threadId: undefined },
  { provider: 'another-provider' },
])('rejects an actor ID reused with different ownership %j', async replacement => {
  const { props, lead } = fixture();
  const owner = { ...lead.actor, threadId: 'worker' };
  const show = (actor: Resident['actor']) => <Village {...props} streets={[[{ ...lead, actor }]]} />;
  const { rerender } = render(show(owner));
  await ready();
  fireEvent.click(button('Replay'));
  rerender(show({ ...owner, status: 'idle' }));
  expect(caption()).toContain('Rowan · update · Done');
  rerender(show({ ...owner, ...replacement, name: 'Replacement' }));
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/recorded activity changed/);
  expect(scene.update.mock.lastCall?.[7]).toBeUndefined();
});

it('changes the selected evidence without placing one resident in two simultaneous checkouts', async () => {
  const { props, lead } = fixture();
  const test = { ...lead.actor.tools![0]!, checkoutId: 'east' };
  const edit = { ...lead.actor.files![0]!, at: test.at, checkoutId: 'west' };
  const row = { ...lead, actor: { ...lead.actor, files: [edit], tools: [test] } };
  const user = userEvent.setup();
  render(<Village {...props} streets={[[row]]} />);
  await ready();
  await user.click(button('Replay'));
  const selected = screen.getByRole('status', { name: 'Selected observation' });
  expect(selected.textContent).toContain('Done · src/worker.ts · Checkout west');
  await user.click(button('Focus Rowan in replay · observation 2'));
  expect(selected.textContent).toContain('Test command · Failed · No file recorded · Checkout east');
  expect(selected.textContent).toContain('Agent location unknown');
  expect(scene.update.mock.lastCall?.[7]?.selectedRecord).toBe(1);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  const rows = scene.update.mock.lastCall![0].flat();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.actor.checkout).toBeUndefined();
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('names the provider of earlier work and says when it is unknown', async () => {
  const { props, lead } = fixture();
  const test = { ...lead.actor.tools![0]!, provider: null };
  const edit = { ...lead.actor.files![0]!, at: test.at, provider: 'claude' };
  const later = { ...test, id: 'current', provider: undefined };
  const row = { ...lead, actor: { ...lead.actor, files: [edit], tools: [test, later] } };
  render(<Village {...props} streets={[[row]]} />);
  await ready();
  fireEvent.click(button('Replay'));
  const rows = screen.getAllByRole('listitem').map(item => item.textContent);
  expect(rows).toHaveLength(3);
  expect(rows.filter(text => text?.includes('Provider · claude'))).toHaveLength(1);
  expect(rows.filter(text => text?.includes('Provider unknown'))).toHaveLength(1);
});

it('distinguishes simultaneous attempts and reports gaps without sending a live action', async () => {
  const { props, lead, child } = fixture();
  const test = lead.actor.tools![0]!;
  const edit = { ...lead.actor.files![0]!, at: test.at, checkoutId: 'west' };
  const attempt = { ...test, checkoutId: 'east' };
  const leadRow = { ...lead, actor: { ...lead.actor, files: [edit], tools: [] } };
  const childRow = { ...child, actor: { ...child.actor, historyIncomplete: true as const, files: [], tools: [
    attempt, attempt, { ...attempt, id: 'retry' }, { ...attempt, id: 'untimed', at: 'unknown' },
  ] } };
  const user = userEvent.setup();
  const { rerender } = render(<Village {...props} streets={[[leadRow], [childRow]]} />);
  await ready();
  await user.click(button('Replay'));
  expect(screen.getByText(/3 observations at this time/)).toBeTruthy();
  expect(screen.getByText(/1 observation without a reliable time/)).toBeTruthy();
  expect(screen.getByText(/Incomplete history/)).toBeTruthy();
  const attempts = screen.getAllByRole('listitem');
  expect(attempts).toHaveLength(3);
  expect(attempts[0]!.textContent).toContain('west');
  expect(attempts[1]!.textContent).toContain('east');
  button('Focus Basil in replay').focus();
  await user.tab();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(within(attempts[2]!).getByRole('button', { pressed: true }));
  expect(scene.update.mock.lastCall?.[1]).toBe('child');
  const newer = { ...leadRow, actor: { ...leadRow.actor, tools: [{ ...test, at: '2026-12-11T00:00:00Z' }] } };
  rerender(<Village {...props} streets={[[childRow], [newer]]} />);
  expect(screen.getByText('Replay · 1 of 1')).toBeTruthy();
  expect(document.activeElement).toBe(within(attempts[2]!).getByRole('button', { pressed: true }));
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('opens a static replay with reduced motion and keeps manual controls and captions usable', async () => {
  const { props, media } = fixture();
  media.matches = true;
  render(<Village {...props} />);
  await ready();
  vi.useFakeTimers();
  fireEvent.click(button('Replay'));
  await tick(4800);
  position(0, '1 of 3');
  expect(scene.update.mock.lastCall?.[3]).toBe(true);
  expect(scene.update.mock.lastCall?.[7]?.reducedMotion).toBe(true);
  fireEvent.click(button('Next observation'));
  expect(caption()).toBe('Rowan · Test command · Failed · Exit code 7');
  fireEvent.click(button('Play'));
  await tick(2400);
  position(2, '3 of 3');
  expect(scene.update.mock.lastCall?.[3]).toBe(true);
  expect(scene.update.mock.lastCall?.[7]?.reducedMotion).toBe(true);
});

it('pauses the current frame when reduced motion is enabled during playback', async () => {
  const { props, media } = fixture();
  render(<Village {...props} />);
  await ready();
  fireEvent.click(button('Replay'));
  vi.useFakeTimers();
  fireEvent.click(button('Play'));
  await tick(800);
  media.matches = true;
  act(() => { media.dispatchEvent(new Event('change')); });
  await tick(4800);
  expect(button('Play')).toBeTruthy();
  position(0, '1 of 3');
  expect(scene.update.mock.lastCall?.[7]?.reducedMotion).toBe(true);
  fireEvent.click(button('Next observation'));
  expect(caption()).toBe('Rowan · Test command · Failed · Exit code 7');
});

it('labels the exit and captions honestly for a static Codex recording', async () => {
  const { props } = fixture();
  render(<Village {...props} scope="codex-replay" />);
  await ready();
  expect(screen.queryByRole('button', { name: 'Watch' })).toBeNull();
  fireEvent.click(button('Replay'));
  expect(screen.getByText('Recorded activity may have gaps.')).toBeTruthy();
  expect(screen.queryByText(/roster and Attention stay live/)).toBeNull();
  fireEvent.click(button('Exit replay'));
  expect(button('Replay')).toBeTruthy();
  expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
});
