import { readFileSync } from 'node:fs';
import { type ComponentProps, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import { bandLanes, sharedRegions } from './village/worldPlan.ts';
import { districtPlaces, surveySize } from './village/coastalDistrict.ts';
import { mountWorld } from './village/world.ts';
import type CoastalWalk from './village/CoastalWalk.tsx';
import { NavigationRefusal, type Actor, type AttentionRequest, type FileObservation, type Operation, type RepositorySurvey, type Squad, type SquadViewProps } from './model.ts';

vi.mock('./village/CoastalWalk.tsx', () => ({
  default: ({ overview, people, visit, exit, requests }: ComponentProps<typeof CoastalWalk>) => overview ? null : <>
    {people.map(({ actor }) => <button key={actor.id} onClick={() => visit(actor.id)}>Visit {actor.name}</button>)}
    {people.filter(row => row.requests).map(({ actor }) => (
      <button key={'door:' + actor.id} onClick={event => requests?.(event.currentTarget, actor.id)}>Show requests at {actor.name}</button>
    ))}
    <button onClick={event => requests?.(event.currentTarget)}>Requests</button>
    <button onClick={exit}>Map overview</button>
  </>,
}));
vi.mock('./village/world.ts', () => ({
  mountWorld: vi.fn(() => ({ update: vi.fn(), visit: vi.fn(), reset: vi.fn(), presence: vi.fn(), close: vi.fn() })),
}));
function actor(id: string, overrides: Partial<Actor> = {}): Actor {
  return {
    id,
    name: id,
    provider: 'codex',
    parentId: null,
    link: 'root',
    status: 'idle',
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function operation(id: string, actorId: string, label: string): Operation {
  return { id, actorId, kind: 'tool', label, status: 'running' };
}

const owner = {
  environmentId: 'remote-dev',
  projectId: 'project-a',
  threadId: 'origin-thread',
  requestId: 'approval-7',
};

const approval: AttentionRequest = {
  owner,
  kind: 'Approval',
  reason: 'Review the pending workspace change.',
  implicated: { actorId: 'agent-50', precision: 'ancestor' },
  response: { type: 'live' },
};

function squad(overrides: Partial<Squad> = {}): Squad {
  return {
    scope: 'project-a',
    actors: [],
    operations: [],
    requests: [],
    coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] },
    ...overrides,
  };
}

function ControlledSquad({ initial = null, ...props }: Pick<SquadViewProps, 'model' | 'onOpenRequest' | 'projectWork'> & {
  initial?: string | null;
}) {
  const [selectedId, setSelectedId] = useState(initial);
  return <SquadView {...props} selectedId={selectedId} onSelect={(id) => setSelectedId((current) => current === id ? null : id)} />;
}

function board() {
  return within(screen.getByRole('region', { name: 'Squad map' }));
}

function selected() {
  return within(screen.getByRole('region', { name: 'Selected agent' }));
}

function attention() {
  if (!screen.queryByRole('region', { name: 'Needs you' })) {
    fireEvent.click(screen.getByRole('button', { name: 'Requests' }));
  }
  return within(screen.getByRole('region', { name: 'Needs you' }));
}

function openRoster() {
  if (!screen.queryByRole('region', { name: 'Agent roster' })) {
    fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
  }
  return within(screen.getByRole('region', { name: 'Agent roster' }));
}

function threadActor(threadId: string, name: string, parentId: string | null = null) {
  return actor(JSON.stringify(['thread', threadId]), { name, parentId, link: parentId ? 'linked' : 'root' });
}

const deliveryAt = '2026-12-10T10:20:30.123Z';

function receipt(messageId: string, senderThreadId: string, recipientThreadId: string, at = deliveryAt) {
  return { messageId, senderThreadId, recipientThreadId, at };
}

function messageDeliveries() {
  return selected().getByRole('region', { name: 'Messages between agents' });
}

describe('SquadView', () => {
  it('shows the selected thread’s recorded compaction without guessing the provider or showing stale data', () => {
    const worker = actor('worker', { compaction: { status: 'interrupted', updatedAt: deliveryAt } });
    const model = squad({ actors: [worker] });
    const { rerender } = render(<ControlledSquad initial={worker.id} model={model} />);
    const detail = selected().getByText('Last context compaction').nextElementSibling!;
    expect(detail.textContent).toContain('Stopped · provider not recorded');
    expect(detail.querySelector('time')?.dateTime).toBe(deliveryAt);
    rerender(<ControlledSquad initial={worker.id} model={{ ...model, coverage: { ...model.coverage, stale: true } }} />);
    expect(selected().queryByText('Last context compaction')).toBeNull();
  });


  it('starts with the world and opens details only through the HUD or an agent selection', async () => {
    const user = userEvent.setup();
    render(<SquadView model={squad({ actors: [actor('agent-50')], requests: [approval] })}
      selectedId={null} onSelect={vi.fn()} />);
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Agent roster' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    const requests = screen.getByRole('button', { name: 'Requests' });
    await user.click(requests);
    expect(requests.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('region', { name: 'Needs you' })).toBeTruthy();
    expect(document.activeElement).toBe(requests);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(document.activeElement).toBe(requests);
    await user.click(requests);
    await user.click(screen.getByRole('button', { name: 'Close details' }));
    expect(document.activeElement).toBe(requests);
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Agents' }));
    const roster = screen.getByRole('region', { name: 'Agent roster' });
    within(roster).getByRole('button', { name: 'agent-50, Codex, Needs you' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Agent roster' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agents' }));
  });
  it('opens the surveyed hillside door on the flat map with no residents and forgets it on withdrawal', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    try {
      const user = userEvent.setup();
      const claim = { gate: 0, settled: 1, land: [{ band: 1, bands: 2, width: 2 }] };
      const travel = { currentId: 'here', title: 'Here', picker: null, readLand: vi.fn(async () => claim),
        places: [{ id: 'here', group: 'flat', label: 'Here' }] };
      const page: RepositorySurvey = {
        checkoutId: 'tree', branch: 'topic', head: 'rev', baseline: null, shallow: false, count: 80,
        total: 1, partial: true, observedAt: 1, tips: [], largest: [], changes: [], hills: [[1, 2, 4]],
        entries: [{ path: 'src/main.ts', folder: false, files: 1, changed: 0, extension: 'ts', parcel: bandLanes * surveySize }],
      };
      const readMap = vi.fn(async ({ directory }: { directory: string }) => directory ? page : {
        ...page, entries: [{ path: 'src', folder: true, files: 1, changed: 0, extension: '' }],
      });
      const inspectPath = vi.fn();
      const props = { model: squad(), selectedId: null, onSelect: vi.fn(), projectTravel: travel };
      const view = render(<SquadView {...props} projectWork={{ source: 'indexed', readMap, inspectPath }} />);
      expect(readMap).not.toHaveBeenCalled();
      await user.click(board().getByRole('button', { name: 'Files' }));
      await user.click(await board().findByRole('button', { name: 'Folder · src' }));
      await user.click(await board().findByText('src/main.ts'));
      const [door] = districtPlaces([], page, 0, [], sharedRegions([['here', claim]]), 'here');
      expect(door!.rise).toBe(4);
      expect(board().getByText('Hillside · Elevation ' + door!.y.toFixed(2))).toBeTruthy();
      expect(board().getByText(/Not all read yet/)).toBeTruthy();
      await user.click(board().getByRole('button', { name: 'Inspect file' }));
      expect(inspectPath).toHaveBeenCalledWith('src/main.ts');
      expect(readMap).toHaveBeenCalledTimes(2);
      view.rerender(<SquadView {...props} />);
      expect(board().queryByText('src/main.ts')).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['missing browser support', 'context creation failure'])(
    'keeps the map, selection, and requests usable after %s', async (failure) => {
      vi.stubGlobal('IntersectionObserver', failure === 'missing browser support' ? undefined : class {});
      vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
      if (failure === 'context creation failure') {
        vi.mocked(mountWorld).mockImplementationOnce(() => { throw new Error('WebGL unavailable'); });
      }
      const user = userEvent.setup();
      const open = vi.fn().mockResolvedValue(undefined);
      try {
        render(<ControlledSquad
          initial="agent-50"
          model={squad({ actors: [actor('agent-50')], requests: [approval] })}
          onOpenRequest={open}
        />);
        const retry = await screen.findByRole<HTMLButtonElement>('button', { name: 'Retry village' });
        expect(retry.disabled).toBe(false);
        expect(document.getElementById(retry.getAttribute('aria-describedby')!)?.textContent)
          .toContain('3D isn’t available');
        expect(screen.queryByRole('region', { name: 'Bramblewick village' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Follow in world' })).toBeNull();
        expect(board().getByRole('button', { name: 'agent-50, Needs you, Needs your answer' })).toBeTruthy();
        expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();
        await user.click(attention().getByRole('button', { name: 'Open request' }));
        expect(open).toHaveBeenCalledExactlyOnceWith(owner);
        await user.click(retry);
        if (failure === 'missing browser support') {
          expect(screen.getByRole('button', { name: 'Retry village' })).toBe(retry);
          expect(board().getByRole('button', { name: 'agent-50, Needs you, Needs your answer' })).toBeTruthy();
          vi.stubGlobal('IntersectionObserver', class {});
          await user.click(retry);
        }
        expect(await screen.findByRole('region', { name: 'Bramblewick village' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Retry village' })).toBeNull();
        expect(screen.queryByRole('region', { name: 'Squad map' })).toBeNull();
        expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('tells apart agents recorded under one name on every surface that names them', async () => {
    const user = userEvent.setup();
    const session = (id: string) => JSON.stringify(['project-a', 'codex', id]);
    const twins = [
      actor('Lead', { name: 'worker', id: session('session.dense.ingest-01') }),
      actor('Second', { name: 'worker', id: session('session.dense.ingest-02') }),
    ];
    // The roster offers search once it holds more than a page of agents.
    const crowd = Array.from({ length: 9 }, (_, index) => actor(`agent-${index}`));
    render(<ControlledSquad model={squad({ actors: [...twins, ...crowd] })} />);

    const roster = openRoster();
    expect(roster.getByRole('button', { name: 'worker · ingest-01, Codex' })).toBeTruthy();
    expect(roster.getByRole('button', { name: 'worker · ingest-02, Codex' })).toBeTruthy();
    expect(roster.getByText('Codex · ingest-01')).toBeTruthy();
    expect(roster.getByText('Codex · ingest-02')).toBeTruthy();

    await user.click(roster.getByRole('button', { name: 'worker · ingest-02, Codex' }));
    expect(selected().getByRole('heading', { name: 'worker · ingest-02' })).toBeTruthy();

    const filtered = openRoster();
    await user.type(filtered.getByRole('searchbox'), 'ingest-01');
    expect(filtered.getAllByRole('listitem')).toHaveLength(1);
    expect(filtered.getByRole('button', { name: 'worker · ingest-01, Codex' })).toBeTruthy();
  });

  it('reaches a filtered grandchild’s root-owned request and keeps focus through permission changes and resolution', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private notify: IntersectionObserverCallback) {}
      observe() { this.notify([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const lead = actor('Lead', { threadId: owner.threadId });
      const child = actor('Delegate', { parentId: lead.id, link: 'linked' });
      const worker = actor('agent-50', { parentId: child.id, link: 'linked' });
      const other = { ...approval, implicated: null, owner: { ...owner, threadId: 'other-thread' } };
      const model = squad({
        actors: [lead, child, ...Array.from({ length: 47 }, (_, i) => actor(`peer-${i}`)), worker],
        requests: [other, approval],
      });
      const open = vi.fn().mockResolvedValue(undefined);
      const projectWork = { readIssues: vi.fn(), operator: { actorId: lead.id, state: 'request' as const } };
      const props = { initial: worker.id, model, projectWork, onOpenRequest: open };
      const { rerender } = render(<ControlledSquad {...props} />);
      const roster = openRoster();
      await user.type(roster.getByRole('searchbox'), 'Lead');
      expect(roster.queryByRole('button', { name: /agent-50/ })).toBeNull();
      await user.keyboard('{Escape}');
      const show = screen.getByRole('button', { name: 'Show requests' });
      show.focus();
      await user.keyboard('{Enter}');
      expect(document.activeElement?.textContent).toBe('Open request');
      expect(open).not.toHaveBeenCalled();
      await user.keyboard('{Enter}');
      expect(open).toHaveBeenCalledExactlyOnceWith(owner);
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(show);
      rerender(<ControlledSquad {...props} model={{ ...model, requests: [other] }} />);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Requests' }));
      rerender(<ControlledSquad {...props} />);
      screen.getByRole('button', { name: 'Show requests' }).focus();
      await user.keyboard('{Enter}');
      const drawer = within(screen.getByRole('region', { name: 'Needs you' }));
      expect(screen.getByText(/You’re reviewing a request · Lead/)).toBeTruthy();
      rerender(<ControlledSquad {...props} model={{ ...model, coverage: { ...model.coverage, stale: true } }} />);
      expect(screen.queryByText(/You’re reviewing a request · Lead/)).toBeNull();
      expect(drawer.queryByRole('button', { name: 'Open request' })).toBeNull();
      rerender(<ControlledSquad initial={worker.id} projectWork={projectWork} model={model} />);
      expect(drawer.queryByRole('button', { name: 'Open request' })).toBeNull();
      rerender(<ControlledSquad {...props} />);
      expect(document.activeElement).toBe(drawer.getByRole('heading', { name: 'Needs you' }));
      expect(screen.getByText(/You’re reviewing a request · Lead/)).toBeTruthy();
      await user.keyboard('{Escape}');
      const restored = screen.getByRole('button', { name: 'Show requests' });
      expect(document.activeElement).toBe(restored);
      restored.blur();
      fireEvent.click(restored);
      await user.keyboard('{Enter}');
      expect(open).toHaveBeenNthCalledWith(2, owner);
      rerender(<ControlledSquad {...props} model={{ ...model, requests: [other] }} />);
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Needs you' }));
      expect(selected().getByRole('heading', { name: worker.id })).toBeTruthy();
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Requests' }));
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('puts whoever needs you first, and returns from an agent to the filtered roster page', async () => {
    const user = userEvent.setup();
    const actors = [actor('Lead'), ...Array.from({ length: 9 }, (_, i) => actor('agent-' + (42 + i)))];
    const { rerender } = render(<ControlledSquad model={squad({ actors, requests: [approval] })} />);
    const roster = openRoster();
    await user.type(roster.getByRole('searchbox'), 'agent-');
    expect(roster.getAllByRole('listitem')[0]!.textContent).toContain('Needs you');
    await user.click(roster.getByRole('button', { name: 'Next' }));
    const worker = roster.getByRole('button', { name: 'agent-49, Codex' });
    worker.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'agent-49' }));
    await user.keyboard('{Escape}');
    const restored = within(screen.getByRole('region', { name: 'Agent roster' }));
    expect(restored.getByRole<HTMLInputElement>('searchbox').value).toBe('agent-');
    expect(document.activeElement).toBe(restored.getByRole('button', { name: 'agent-49, Codex' }));
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'agent-49' }));
    await user.keyboard('{Escape}');
    await user.click(restored.getByRole('button', { name: 'Previous' }));
    await user.click(restored.getByRole('button', { name: 'agent-42, Codex' }));
    rerender(<ControlledSquad model={squad({ actors: actors.slice(2) })} />);
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'This agent is no longer listed' }));
    await user.click(selected().getByRole('button', { name: 'Clear selection' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agents' }));
  });

  it('keeps a roster that was opened before the first residents arrived', () => {
    const view = (actors: Actor[], arriving: boolean) =>
      <ControlledSquad model={squad({ actors })} onOpenRequest={vi.fn()} projectWork={{ startOnFoot: false, arriving }} />;
    const { rerender } = render(view([], true));
    openRoster();
    rerender(view([actor('agent-1')], false));
    expect(within(screen.getByRole('region', { name: 'Agent roster' })).getByRole('button', { name: /^agent-1,/ })).toBeTruthy();
  });

  it('keeps the world mounted when opening the roster and requests from the keyboard', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const { container } = render(<SquadView model={squad({ actors: [actor('Basil')] })} selectedId={null} onSelect={vi.fn()}
        projectWork={{ readMap: () => new Promise<RepositorySurvey>(() => {}), readIssues: vi.fn() }} />);
      const village = screen.getByRole('region', { name: 'Bramblewick village' });
      const canvas = village.querySelector('canvas');
      expect(canvas).toBeTruthy();
      expect(screen.queryByRole('toolbar', { name: 'Squad display' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Map' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Map' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry village' })).toBeNull();
      // A complete roster needs no note about what may be missing, so the first stop is the list of agents.
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agents' }));
      await user.keyboard('{Enter}');
      const roster = within(screen.getByRole('region', { name: 'Agent roster' }));
      expect(document.activeElement).toBe(roster.getByRole('heading', { name: 'Roster' }));
      expect(roster.getByRole('button', { name: 'Basil, Codex' })).toBeTruthy();
      await user.keyboard('{Escape}{Tab}');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Requests' }));
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Needs you' }));
      await user.keyboard('{Escape}');
      expect(container.querySelector('canvas')).toBe(canvas);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores focus to a visited resident and lets you follow the same selection again', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const model = squad({ actors: [actor('Basil', { threadId: 'thread-basil' })] });
      render(<ControlledSquad model={model} projectWork={{ startOnFoot: true }} />);
      const resident = await screen.findByRole('button', { name: 'Visit Basil' });
      resident.focus();
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'Basil' }));
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(resident);
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'Basil' }));
      await user.click(selected().getByRole('button', { name: 'Follow in world' }));
      expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Map overview' }));
      await user.click(screen.getByRole('button', { name: 'Agent details' }));
      await user.click(selected().getByRole('button', { name: 'Follow in world' }));
      expect(screen.getByRole('button', { name: 'Visit Basil' })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers follow only for an observed thread in a live world and revokes it on context loss', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const observed = actor('Basil', { threadId: 'thread-basil' });
      const model = squad({ actors: [observed] });
      const { container, rerender } = render(<ControlledSquad model={model} initial={observed.id} />);
      const follow = () => selected().queryByRole('button', { name: 'Follow in world' });
      expect(follow()).toBeTruthy();
      for (const blocked of [
        { ...model, coverage: { ...model.coverage, stale: true } },
        { ...model, coverage: { ...model.coverage, actors: 'unavailable' as const } },
        { ...model, actors: [actor('Basil')] },
        { ...model, actors: [{ ...observed, retained: true as const }] },
      ]) {
        rerender(<ControlledSquad model={blocked} initial={observed.id} />);
        expect(follow()).toBeNull();
      }
      rerender(<ControlledSquad model={model} initial={observed.id} />);
      expect(screen.getByText('Map', { selector: '.td-town-title span' })).toBeTruthy();
      fireEvent.click(follow()!);
      expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
      expect(screen.queryByText('Map', { selector: '.td-town-title span' })).toBeNull();
      fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
      fireEvent.click(screen.getByRole('button', { name: 'Agent details' }));
      expect(follow()).toBeNull();
      expect(board().getByRole('button', { name: 'Basil' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Retry village' }));
      expect(screen.getByText('Map', { selector: '.td-town-title span' })).toBeTruthy();
      expect(follow()).toBeTruthy();
      rerender(<ControlledSquad model={{ ...model, scope: 'codex-replay' }} initial={observed.id} />);
      expect(follow()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps all loaded roster matches on their streets through paging and zoom', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const actors = Array.from({ length: 10 }, (_, i) => {
        const id = i < 7 ? 'orchard' : 'harbor';
        return actor(i === 0 ? 'agent-50' : 'Scout ' + i, { checkout: { id, name: id, branch: 'main' } });
      });
      const model = squad({ actors, requests: [approval], coverage: { ...squad().coverage, actors: 'partial' } });
      const mounted = vi.mocked(mountWorld).mock.calls.length;
      render(<ControlledSquad model={model} />);
      await waitFor(() => expect(vi.mocked(mountWorld).mock.calls.length).toBeGreaterThan(mounted));
      const show = vi.mocked(mountWorld).mock.calls.at(-1)![1];
      function project(level: 'district' | 'street' | 'home', ...keys: string[]) {
        act(() => show({ level, detailed: 0, residents: actors.length, tags: keys.map(key => ({ key, x: 0, y: 0 })) }));
      }
      project('district', 'street:0', 'street:2');
      const orchard = screen.getByRole('button', { name: /Neighborhood of 7 agents, 1 request needs you/ });
      await user.click(screen.getByRole('button', { name: 'Agents' }));
      const search = screen.getByRole('searchbox', { name: 'Find an agent' });
      await user.type(search, 'scout');
      expect(screen.getByText(/1–8 of 9 matching/).textContent).toContain('more may exist');
      expect(orchard.getAttribute('aria-label')).toContain('6 matches');
      expect(screen.getByRole('button', { name: /Neighborhood of 3 agents, 3 matches/ })).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByText(/9 of 9 matching/)).toBeTruthy();
      const next = screen.getByRole('button', { name: 'Next' });
      expect(document.activeElement).toBe(next);
      expect(next.getAttribute('aria-disabled')).toBe('true');
      await user.keyboard('{Enter}');
      expect(screen.getByText(/9 of 9 matching/)).toBeTruthy();
      expect(orchard.getAttribute('aria-label')).toContain('6 matches');
      project('street', 'street:0', 'street:1', 'street:2');
      expect(screen.getByRole('button', { name: /Visit street 1, 1 request needs you, 3 matches/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Visit street 2, 3 matches/ })).toBeTruthy();
      project('home', 'agent-50', 'Scout 1');
      expect(screen.getByRole('button', { name: /Scout 1, roster match/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'agent-50, Needs you, Needs your answer' })).toBeTruthy();
      project('district', 'street:0', 'street:2');
      expect(screen.getByRole('button', { name: /Neighborhood of 7 agents, 1 request needs you, 6 matches/ })).toBeTruthy();
      await user.keyboard('{Escape}');
      const residents = screen.getByRole('button', { name: 'Agents' });
      expect(document.activeElement).toBe(residents);
      await user.keyboard('{Enter}');
      expect(screen.getByText(/9 of 9 matching/)).toBeTruthy();
      await user.clear(screen.getByRole('searchbox', { name: 'Find an agent' }));
      expect(screen.queryByRole('button', { name: /matches/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Neighborhood of 7 agents, 1 request needs you' })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reaches the exact pending request by keyboard with 200 residents and keeps the selection', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const actors = Array.from({ length: 200 }, (_, i) => actor(`agent-${i + 1}`));
      const other = { ...approval, owner: { ...owner, threadId: 'other-thread' } };
      const pending: AttentionRequest = { ...approval, implicated: { actorId: 'agent-200', precision: 'ancestor' } };
      const open = vi.fn().mockResolvedValue(undefined);
      const props = { initial: 'agent-1', onOpenRequest: open };
      const { rerender } = render(<ControlledSquad {...props} model={squad({ actors, requests: [other] })} />);
      const requests = screen.getByRole('button', { name: 'Requests' });
      for (let i = 0; i < 5 && document.activeElement !== requests; i++) await user.tab();
      expect(document.activeElement).toBe(requests);
      rerender(<ControlledSquad {...props} model={squad({ actors, requests: [other, pending] })} />);
      expect(requests.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(requests);
      await user.keyboard('{Enter}');
      const drawer = within(screen.getByRole('region', { name: 'Needs you' }));
      expect(document.activeElement).toBe(drawer.getByRole('heading', { name: 'Needs you' }));
      expect(selected().getByRole('heading', { name: 'agent-1' })).toBeTruthy();
      for (const control of [
        drawer.getByRole('button', { name: 'agent-50' }),
        drawer.getByRole('button', { name: 'Open request', description: /^agent-50 Needs your answer/ }),
        drawer.getByRole('button', { name: 'agent-200' }),
        drawer.getByRole('button', { name: 'Open request', description: /^agent-200 Needs your answer/ }),
      ]) {
        await user.tab();
        expect(document.activeElement).toBe(control);
      }
      expect(open).not.toHaveBeenCalled();
      await user.keyboard('{Enter}');
      expect(open).toHaveBeenCalledExactlyOnceWith(owner);
      rerender(<ControlledSquad {...props} model={squad({ actors, requests: [pending] })} />);
      expect(document.activeElement).toBe(drawer.getByRole('button', { name: 'Open request' }));
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(requests);
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agent details' }));
      await user.tab({ shift: true });
      await user.keyboard(' ');
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Needs you' }));
      expect(selected().getByRole('heading', { name: 'agent-1' })).toBeTruthy();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps focus on the selected resident when its last request resolves in Agent details', () => {
    const model = squad({ actors: [actor('agent-50')], requests: [approval] });
    const props = { initial: 'agent-50', onOpenRequest: vi.fn() };
    const { rerender } = render(<ControlledSquad {...props} model={model} />);
    attention().getByRole('button', { name: 'Open request' }).focus();
    rerender(<ControlledSquad {...props} model={{ ...model, requests: [] }} />);
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'agent-50' }));
  });

  it('returns focus to the exact request or to Attention after settlement', async () => {
    const user = userEvent.setup();
    const other = { ...approval, owner: { ...owner, threadId: 'other-thread' } };
    const props = { selectedId: null, onSelect: vi.fn(), onOpenRequest: vi.fn(), returnToRequest: owner };
    const first = render(<SquadView {...props} model={squad({ requests: [other, approval] })} />);
    expect(document.activeElement).toBe(attention().getAllByRole('button', { name: 'Open request' })[1]);
    await user.keyboard('{Escape}');
    const requests = screen.getByRole('button', { name: 'Requests' });
    expect(document.activeElement).toBe(requests);
    first.rerender(<SquadView {...props} returnToRequest={{ ...owner }} model={squad({ requests: [other, approval] })} />);
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(document.activeElement).toBe(requests);
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Needs you' }));
    expect(props.onOpenRequest).not.toHaveBeenCalled();
    first.unmount();
    render(<SquadView {...props} model={squad({ requests: [other] })} />);
    expect(document.activeElement).toBe(attention().getByRole('heading', { name: 'Needs you' }));
  });

  it('returns focus from a saved roster once its request can be opened again, unless the user moved on', () => {
    const onOpenRequest = vi.fn();
    const props = { selectedId: null, onSelect: vi.fn(), returnToRequest: owner };
    const current = squad({ requests: [approval] });
    const saved = { ...current, coverage: { ...current.coverage, stale: true } };
    const heading = () => attention().getByRole('heading', { name: 'Needs you' });

    const waited = render(<SquadView {...props} model={{ ...saved, requests: [] }} />);
    expect(document.activeElement).toBe(heading());
    waited.rerender(<SquadView {...props} returnToRequest={undefined} model={saved} />);
    fireEvent.blur(heading());
    expect(document.activeElement).toBe(heading());
    expect(attention().queryByRole('button', { name: 'Open request' })).toBeNull();
    waited.rerender(<SquadView {...props} returnToRequest={undefined} model={current} onOpenRequest={onOpenRequest} />);
    expect(document.activeElement).toBe(attention().getByRole('button', { name: 'Open request' }));
    waited.unmount();

    const moved = render(<SquadView {...props} model={saved} />);
    const requests = screen.getByRole('button', { name: 'Requests' });
    act(() => requests.focus());
    act(() => heading().focus());
    moved.rerender(<SquadView {...props} model={current} onOpenRequest={onOpenRequest} />);
    expect(document.activeElement).toBe(heading());
    moved.unmount();

    const closed = render(<SquadView {...props} model={saved} />);
    fireEvent.keyDown(heading(), { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Requests' }), { detail: 1 });
    closed.rerender(<SquadView {...props} model={current} onOpenRequest={onOpenRequest} />);
    expect(document.activeElement).not.toBe(attention().getByRole('button', { name: 'Open request' }));
    closed.unmount();

    const settled = render(<SquadView {...props} model={saved} />);
    settled.rerender(<SquadView {...props} model={{ ...current, requests: [] }} onOpenRequest={onOpenRequest} />);
    settled.rerender(<SquadView {...props} model={current} onOpenRequest={onOpenRequest} />);
    expect(document.activeElement).toBe(heading());
    expect(onOpenRequest).not.toHaveBeenCalled();
  });

  it('deduplicates identical request records repeated by overlapping pages', () => {
    const request = { ...approval };
    render(<ControlledSquad
      model={squad({ requests: [request, structuredClone(request)] })}
      onOpenRequest={vi.fn()}
    />);
    expect(attention().getAllByRole('button', { name: 'Open request' })).toHaveLength(1);
    expect(attention().getAllByText('Review the pending workspace change.')).toHaveLength(1);
  });

  it('keeps a delegated worker and its simultaneous calls active while its parent is idle', async () => {
    const user = userEvent.setup();
    render(<ControlledSquad model={squad({
      actors: [
        actor('Lead'),
        actor('Worker', { status: 'running', link: 'linked', parentId: 'Lead' }),
      ],
      operations: [operation('call-1', 'Worker', 'Check types'), operation('call-2', 'Worker', 'Read session')],
    })} />);

    expect(board().getByRole('button', { name: 'Lead' })).toBeTruthy();
    expect(board().getByRole('button', { name: 'Worker, Working, 2 active operations' })).toBeTruthy();
    expect(board().getByText('Check types')).toBeTruthy();
    expect(board().getByText('Read session')).toBeTruthy();

    const roster = openRoster();
    const worker = roster.getByRole('button', { name: 'Worker, Codex, Working' });
    worker.focus();
    await user.keyboard('{Enter}');
    expect(selected().getByRole('heading', { name: 'Worker' })).toBeTruthy();
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'Worker' }));
    expect(selected().getByRole('button', { name: 'Lead' })).toBeTruthy();
    expect(selected().getByText('Check types')).toBeTruthy();
    expect(selected().getByText('Read session')).toBeTruthy();

    const marker = board().getByRole('button', { name: 'Worker, Working, 2 active operations' });
    expect(marker.getAttribute('aria-pressed')).toBe('true');
    marker.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    expect(marker.getAttribute('aria-pressed')).toBe('false');
  });

  it('shows the selected agent’s recorded message directions and times and can select the other actor', async () => {
    const user = userEvent.setup();
    const lead = threadActor('thread-lead', 'Lead');
    const reviewer = threadActor('thread-review', 'Reviewer', lead.id);
    const peer = threadActor('thread-peer', 'Archivist', lead.id);
    const scout = threadActor('thread-scout', 'Scout', reviewer.id);
    const editor = threadActor('thread-edit', 'Editor', reviewer.id);
    const sibling = { ...receipt('receipt-1', 'thread-peer', 'thread-review'), body: 'Private body' };
    const model = squad({
      actors: [lead, reviewer, peer, scout, editor],
      deliveries: [
        sibling,
        receipt('receipt-2', 'thread-scout', 'thread-lead'),
        receipt('receipt-3', 'thread-review', 'thread-lead'),
        receipt('receipt-4', 'thread-scout', 'thread-review'),
        receipt('receipt-5', 'thread-edit', 'thread-review'),
      ],
    });
    render(<ControlledSquad model={model} initial={reviewer.id} />);

    const observed = messageDeliveries();
    const rows = within(observed).getAllByRole('listitem');
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringContaining('Editor to Reviewer'),
      expect.stringContaining('Scout to Reviewer'),
      expect.stringContaining('Reviewer to Lead'),
      expect.stringContaining('Archivist to Reviewer'),
    ]);
    expect(within(observed).getAllByRole('time').map(time => time.getAttribute('datetime'))).toEqual(Array(4).fill(deliveryAt));
    expect(observed.innerHTML).not.toMatch(/Private body|receipt-|thread-/);

    const selectLead = within(observed).getByRole('button', { name: 'Lead' });
    selectLead.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(selected().getByRole('heading', { name: 'Lead' }));
    expect(within(messageDeliveries()).getAllByRole('listitem').map(row => row.textContent)).toEqual([
      expect.stringContaining('Reviewer to Lead'),
      expect.stringContaining('Scout to Lead'),
    ]);
  });

  it('keeps receipts quiet for unobserved endpoints, unrelated agents, and an empty project snapshot', () => {
    const lead = threadActor('thread-lead', 'Lead');
    const reviewer = threadActor('thread-review', 'Reviewer');
    const peer = threadActor('thread-peer', 'Archivist');
    const actors = [lead, reviewer, peer, actor('outside-thread', { name: 'Unrelated identity' })];
    const fixture = (deliveries?: Squad['deliveries']) => (
      <ControlledSquad initial={lead.id} model={squad({ actors, ...(deliveries && { deliveries }) })} />
    );
    const { rerender } = render(fixture([
      receipt('outside', 'outside-thread', 'thread-lead'),
      receipt('unrelated', 'thread-review', 'thread-peer'),
    ]));
    expect(selected().queryByRole('heading', { name: 'Messages between agents' })).toBeNull();

    rerender(fixture([receipt('scoped', 'thread-review', 'thread-lead')]));
    expect(messageDeliveries().textContent).toContain('Reviewer to Lead');
    rerender(<ControlledSquad initial={lead.id} model={squad({ scope: 'second-project', actors: [lead] })} />);
    expect(selected().queryByRole('heading', { name: 'Messages between agents' })).toBeNull();
  });

  it('marks deliveries as partial without calling the agents partial', () => {
    const lead = threadActor('thread-lead', 'Lead'), reviewer = threadActor('thread-review', 'Reviewer');
    const base = squad({ actors: [lead, reviewer], deliveries: [receipt('one', 'thread-review', 'thread-lead')] });
    const fixture = (deliveries?: 'complete' | 'partial') => <ControlledSquad initial={lead.id}
      model={{ ...base, coverage: { ...base.coverage, actors: 'complete', ...(deliveries && { deliveries }) } }} />;
    const { rerender } = render(fixture('partial'));
    expect(messageDeliveries().textContent).toContain('Some messages may be missing.');
    expect(screen.getByRole('button', { name: 'Agents' }).textContent).not.toContain('+');
    for (const coverage of ['complete', undefined] as const) {
      rerender(fixture(coverage));
      expect(messageDeliveries().textContent).not.toContain('Partial');
    }
  });

  it('keeps pages of similarly named senders distinct without exposing thread identifiers', async () => {
    const user = userEvent.setup();
    const lead = threadActor('thread-lead', 'Lead');
    const senders = ['thread-review-one', 'thread-review-two'];
    const fallbackId = 'thread-unnamed';
    const workers = senders.map(id => threadActor(id, 'Reviewer', lead.id));
    const deliveries = [
      receipt('oldest', fallbackId, 'thread-lead', '2026-12-09T11:00:00.000Z'),
      ...Array.from({ length: 8 }, (_, index) => receipt(`review-${index}`, senders[index % 2]!, 'thread-lead')),
    ];
    render(<ControlledSquad initial={lead.id} model={squad({
      actors: [lead, ...workers, threadActor(fallbackId, fallbackId, lead.id)], deliveries,
    })} />);

    const observed = within(messageDeliveries());
    expect(observed.getAllByRole('listitem')).toHaveLength(8);
    const labels = observed.getAllByRole('button', { name: /^Reviewer · Agent \d+$/ }).map(button => button.textContent);
    expect(new Set(labels).size).toBe(2);
    expect(messageDeliveries().innerHTML).not.toContain('thread-');
    await user.click(observed.getByRole('button', { name: 'Next' }));
    expect(observed.getAllByRole('listitem')).toHaveLength(1);
    expect(observed.getByRole('time').getAttribute('datetime')).toBe('2026-12-09T11:00:00.000Z');
    expect(observed.getByRole('button', { name: /^Agent \d+$/ })).toBeTruthy();
  });

  it('keeps current message deliveries out of village replay and house history', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const style = document.createElement('style');
    style.textContent = readFileSync('src/workspaces/agents/squad/SquadView.css', 'utf8');
    document.head.append(style);
    try {
      const lead = {
        ...threadActor('thread-lead', 'Lead'),
        files: [{ id: 'change', path: 'src/task.ts', kind: 'file_change', status: 'completed',
          at: '2026-12-10T09:00:00Z', checkoutId: null } as const],
      };
      const worker = threadActor('thread-worker', 'Worker', lead.id);
      render(<ControlledSquad initial={lead.id} model={squad({
        actors: [lead, worker], deliveries: [receipt('later', 'thread-worker', 'thread-lead')],
      })} />);
      const replay = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Replay' });
      await waitFor(() => expect(replay().disabled).toBe(false));
      expect(messageDeliveries().textContent).toContain('Worker to Lead');
      const scrub = screen.getByRole('slider', { name: /^House history/ });
      fireEvent.change(scrub, { target: { value: '0' } });
      expect(screen.queryByRole('region', { name: 'Messages between agents' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Latest' }));
      expect(messageDeliveries().textContent).toContain('Worker to Lead');

      fireEvent.click(replay());
      expect(screen.getByRole('slider', { name: 'Replay position' })).toBeTruthy();
      expect(screen.queryByRole('region', { name: 'Messages between agents' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Back to live' }));
      expect(messageDeliveries().textContent).toContain('Worker to Lead');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
    }
  });

  it('closes live request controls on replay and discards it when resident coverage is withdrawn', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const open = vi.fn().mockResolvedValue(undefined);
      const worker = actor('agent-50', { threadId: 'worker', files: [{
        id: 'edit', kind: 'file_change', status: 'completed', path: 'src/task.ts',
        at: '2026-12-10T09:00:00Z', checkoutId: null,
      }] });
      const model = squad({ actors: [worker], requests: [approval] });
      const { container, rerender } = render(<ControlledSquad model={model} onOpenRequest={open} />);
      const replay = screen.getByRole<HTMLButtonElement>('button', { name: 'Replay' });
      await waitFor(() => expect(replay.disabled).toBe(false));
      const canvas = container.querySelector('canvas');
      expect(attention().getByRole('button', { name: 'Open request' })).toBeTruthy();

      fireEvent.click(replay);
      expect(screen.getByRole('slider', { name: 'Replay position' })).toBeTruthy();
      expect(screen.queryByRole('complementary', { name: 'Requests' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Open request' })).toBeNull();
      expect(open).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Back to live' }));
      expect(attention().getByRole('button', { name: 'Open request' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Replay' }));

      rerender(<ControlledSquad model={{ ...model, coverage: { ...model.coverage, actors: 'unavailable' } }} onOpenRequest={open} />);
      expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
      expect(screen.getByText('Replay stopped because agents can’t be read right now.')).toBeTruthy();
      rerender(<ControlledSquad model={model} onOpenRequest={open} />);
      expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
      expect(container.querySelector('canvas')).toBe(canvas);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['stays', 'leaves'])('restores keyboard focus after replay when the roster resident %s', async (presence) => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const lead = actor('Lead', { files: [{
        id: 'edit', kind: 'file_change', status: 'completed', path: 'src/task.ts',
        at: '2026-12-10T09:00:00Z', checkoutId: null,
      }] });
      const worker = actor('worker', { name: 'Worker', threadId: 'worker' });
      const { container, rerender } = render(<ControlledSquad model={squad({ actors: [lead, worker] })} />);
      const canvas = container.querySelector('canvas');
      const roster = openRoster();
      const origin = roster.getByRole('button', { name: 'Worker, Codex' });
      origin.focus();
      await user.keyboard('{Enter}');
      const replay = screen.getByRole<HTMLButtonElement>('button', { name: 'Replay' });
      await waitFor(() => expect(replay.disabled).toBe(false));
      await user.click(replay);
      expect(origin.isConnected).toBe(false);
      if (presence === 'leaves') rerender(<ControlledSquad model={squad({ actors: [lead] })} />);
      await user.click(screen.getByRole('button', { name: 'Back to live' }));

      const heading = screen.getByRole('heading', { name: presence === 'stays' ? 'Worker' : 'This agent is no longer listed' });
      heading.focus();
      await user.keyboard('{Escape}');
      const restored = within(screen.getByRole('region', { name: 'Agent roster' }));
      const expected = presence === 'stays'
        ? restored.getByRole('button', { name: 'Worker, Codex' })
        : screen.getByRole('button', { name: 'Agents' });
      expect(document.activeElement).toBe(expected);
      expect(container.querySelector('canvas')).toBe(canvas);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retains the visible map slot through insertion, reorder, scope switch, and resume', () => {
    const worker = actor('Worker');
    const root = actor('Lead');
    const original = squad({ actors: [worker, root] });
    const { rerender } = render(<ControlledSquad model={original} />);
    const marker = () => board().getByRole('button', { name: /^Worker/ }).parentElement;
    const initial = marker()?.getAttribute('style');
    expect(initial).toMatch(/left: .+%; top: .+%/);

    const arrival = actor('A new agent');
    rerender(<ControlledSquad model={squad({ actors: [arrival, root, worker] })} />);
    expect(marker()?.getAttribute('style')).toBe(initial);
    rerender(<ControlledSquad model={squad({ scope: 'other-project', actors: [worker] })} />);
    rerender(<ControlledSquad model={squad({ actors: [root, arrival] })} />);
    expect(board().queryByRole('button', { name: /^Worker/ })).toBeNull();
    rerender(<ControlledSquad model={squad({ actors: [root, arrival, { ...worker, status: 'running' }] })} />);
    expect(marker()?.getAttribute('style')).toBe(initial);
  });

  it('keeps a removed selected actor as an explicit unavailable state without transferring it', async () => {
    const user = userEvent.setup();
    const lead = actor('lead');
    const child = actor('child', { name: 'Child', parentId: 'lead', link: 'linked' });
    const { rerender } = render(<ControlledSquad initial="child" model={squad({ actors: [lead, child] })} />);
    expect(selected().getByRole('heading', { name: 'Child' })).toBeTruthy();

    rerender(<ControlledSquad initial="child" model={squad({ actors: [lead] })} />);
    expect(screen.getByRole('heading', { name: 'This agent is no longer listed' })).toBeTruthy();
    expect(screen.getByText('It may have been archived, or T3 has not loaded it yet.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Child' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.queryByRole('heading', { name: 'This agent is no longer listed' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Agent details' })).toBeNull();
  });

  it.each([50, 200])('folds %i agents into bounded sectors and keeps selected details and Attention in reach', async (size) => {
    const user = userEvent.setup();
    const agents = Array.from({ length: size }, (_, index) => actor(`agent-${index + 1}`));
    const open = vi.fn().mockResolvedValue(undefined);
    render(<ControlledSquad
      initial="agent-50"
      model={squad({ actors: agents, operations: [operation('call-last', 'agent-50', 'Review change')], requests: [approval] })}
      onOpenRequest={open}
    />);

    expect(board().getAllByRole('button')).toHaveLength(4);
    expect(board().getByText(`0 shown · ${size} grouped`)).toBeTruthy();
    expect(board().getByRole('button', { name: /1 request/ })).toBeTruthy();
    expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();
    expect(selected().getByText('Review change')).toBeTruthy();
    expect(attention().getByText('Review the pending workspace change.')).toBeTruthy();
    // Who asks, what they want and what it is about, with no identifier and no kind code.
    const card = attention().getByRole('listitem').textContent;
    expect(card).toBe('agent-50Needs your answerReview the pending workspace change.Open request');
    for (const value of Object.values(owner)) expect(card).not.toContain(value);
    expect(open).not.toHaveBeenCalled();

    await user.click(selected().getByRole('button', { name: 'Locate on map' }));
    expect(board().getByRole('button', { name: /^agent-50, Needs you, Needs your answer$/ })).toBeTruthy();
    const visible = board().getAllByRole('button').filter(button => button.className === 'td-squad-marker-button').length;
    expect(board().getByText(`${visible} shown · ${size - visible} grouped`)).toBeTruthy();
    expect(board().getAllByRole('button').length).toBeLessThanOrEqual(10);
    await user.click(board().getByRole('button', { name: 'All groups' }));
    expect(board().getAllByRole('button')).toHaveLength(4);
    expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();

    await user.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(owner);

    const roster = openRoster();
    const exceptions = roster.getByRole('button', { name: 'Exceptions' });
    await user.click(exceptions);
    expect(roster.getByRole('button', { name: 'agent-50, Codex, Needs you' })).toBeTruthy();
    expect(roster.getAllByRole('listitem')).toHaveLength(1);
    await user.click(exceptions);
    await user.type(roster.getByRole('searchbox'), `agent-${size}`);
    expect(roster.getAllByRole('listitem')).toHaveLength(1);
    expect(roster.getByRole('button', { name: size === 50 ? 'agent-50, Codex, Needs you' : 'agent-200, Codex' })).toBeTruthy();
  });

  describe('roster counts', () => {
    const roster = openRoster;
    const crowd = (size: number) => Array.from({ length: size }, (_, index) => actor(`agent-${index + 1}`));
    const counted = /^\d+(–\d+)? of \d+/;
    const summary = () => roster().getByText(counted).textContent;
    const coverage = (actors: Squad['coverage']['actors']): Squad['coverage'] => ({
      ...squad().coverage, actors, reasons: actors === 'complete' ? [] : ['Only part of the project was loaded.'],
    });

    it.each([50, 200])('reconciles the page, the matching agents and the %i observed ones as the filter changes', async (size) => {
      const user = userEvent.setup();
      render(<ControlledSquad model={squad({ actors: crowd(size) })} />);

      expect(summary()).toBe(`1–8 of ${size}`);
      await user.click(roster().getByRole('button', { name: 'Next' }));
      expect(summary()).toBe(`9–16 of ${size}`);

      await user.type(roster().getByRole('searchbox'), `agent-${size}`);
      expect(roster().getAllByRole('listitem')).toHaveLength(1);
      expect(summary()).toBe(`1 of 1 matching · ${size - 1} filtered out`);

      await user.clear(roster().getByRole('searchbox'));
      await user.type(roster().getByRole('searchbox'), 'nobody');
      expect(roster().getByText('No matching agents.')).toBeTruthy();
      expect(summary()).toBe(`0 of 0 matching · ${size} filtered out`);
    });

    it('counts agents set aside by the exceptions filter as filtered out', async () => {
      const user = userEvent.setup();
      const agents = [...crowd(9), actor('broken', { status: 'failed' })];
      render(<ControlledSquad model={squad({ actors: agents })} />);

      await user.click(roster().getByRole('button', { name: 'Exceptions' }));
      expect(summary()).toBe('1 of 1 matching · 9 filtered out');
      await user.click(roster().getByRole('button', { name: 'Exceptions' }));
      expect(summary()).toBe('1–8 of 10');
    });

    it.each(['partial', 'unavailable'] as const)(
      'says the omitted number is unknown when %s coverage has no total, and never invents one', async (state) => {
        const user = userEvent.setup();
        render(<ControlledSquad model={squad({ actors: crowd(32), coverage: coverage(state) })} />);

        expect(summary()).toBe('1–8 of 32 · more may exist');
        await user.type(roster().getByRole('searchbox'), 'agent-1');
        expect(summary()).toBe('1–8 of 11 matching · 21 filtered out · more may exist');
        expect(summary()).not.toMatch(/\b0 omitted/);
      });

    it('reports nothing about counts when no agent was observed', () => {
      render(<ControlledSquad model={squad({ coverage: coverage('partial') })} />);
      expect(roster().queryByText(counted)).toBeNull();
      expect(roster().getByText('No agents yet.')).toBeTruthy();
    });

    it('keeps partial coverage visible on the map when the roster is filtered', async () => {
      const user = userEvent.setup();
      render(<ControlledSquad model={squad({
        actors: crowd(10), coverage: coverage('partial'),
      })} />);

      expect(board().getByText('10 shown · 0 grouped · more may exist')).toBeTruthy();
      expect(summary()).toBe('1–8 of 10 · more may exist');
      await user.type(roster().getByRole('searchbox'), 'agent-10');
      expect(summary()).toBe('1 of 1 matching · 9 filtered out · more may exist');
      expect(board().getByText('10 shown · 0 grouped · more may exist')).toBeTruthy();
    });
  });

  it('shows partial and unavailable observations without turning absent observations into zero', () => {
    const model = squad();
    render(<ControlledSquad model={squad({
      actors: [actor('Artifact', { status: null, retained: true, link: 'missing_parent', parentId: 'missing' })],
      coverage: {
        ...model.coverage,
        actors: 'partial',
        operations: 'unavailable',
        requests: 'unavailable',
        reasons: ['The session tree was truncated.'],
      },
    })} initial="Artifact" />);

    fireEvent.click(screen.getByText('Some activity may be missing', { selector: 'summary' }));
    const observed = within(screen.getByLabelText('What is shown'));
    expect(observed.getByText('May be more')).toBeTruthy();
    expect(observed.getAllByText('Unknown')).toHaveLength(2);
    expect(observed.queryByText('0')).toBeNull();
    expect(screen.getByText('The session tree was truncated.')).toBeTruthy();
    expect(board().getByRole('button', { name: 'Artifact' })).toBeTruthy();
    expect(selected().getByText('An agent that is no longer listed')).toBeTruthy();
    expect(selected().getByText('Activity can’t be read right now.')).toBeTruthy();
    expect(attention().getByText('Requests cannot be read now.')).toBeTruthy();
  });

  it('says on the card what the agent did last, from the evidence that places it in the world', () => {
    const at = '2027-01-02T12:22:19.670Z', checkout = { id: 'work', name: 'work', branch: 'main' };
    const edit = (path: string, details: Partial<FileObservation> = {}): FileObservation => ({ id: path, kind: 'file_change', path, status: 'completed', at, checkoutId: 'work', ...details });
    const card = (details: Partial<Actor>, operations: Operation[] = []) => {
      const { unmount } = render(<ControlledSquad model={squad({ actors: [actor('Worker', { checkout, ...details })], operations })} initial="Worker" />);
      const activity = selected().getByRole('heading', { name: 'Activity' }).nextElementSibling!;
      const text = [...activity.querySelectorAll('strong, small')].map(part => part.textContent);
      const words = text.length ? text : [activity.textContent];
      unmount();
      return words;
    };
    expect(card({ files: [edit('src/a.ts')] })).toEqual(['Last edit', 'src/a.ts']);
    // A file is known, but not where the agent is now. That is not the same as no activity.
    expect(card({ files: [edit('src/a.ts')], editsIncomplete: true })).toEqual(['Work location unknown.']);
    expect(card({ files: [edit('src/a.ts', { kind: 'checkpoint', checkoutId: null })] })).toEqual(['Work location unknown.']);
    expect(card({})).toEqual(['No activity yet.']);
    expect(card({ files: [edit('src/a.ts')] }, [{ id: 'call', actorId: 'Worker', kind: 'file_change', label: 'Editing files', status: 'running',
      target: { path: 'src/b.ts', checkoutId: 'work', at } }])).toEqual(['Editing src/b.ts · not finished']);
  });

  it('counts as working now whoever the roster calls Working', () => {
    render(<ControlledSquad model={squad({
      // Between two calls an agent works without a running one. One that waits for a person does not.
      actors: [actor('Thinking', { status: 'running' }), actor('Calling', { status: 'running' }), actor('agent-50', { status: 'running' }), actor('Idle')],
      operations: [operation('call-1', 'Calling', 'Check types')], requests: [approval],
      coverage: { ...squad().coverage, operations: 'partial' },
    })} />);
    fireEvent.click(screen.getByText('Some activity may be missing', { selector: 'summary' }));
    const count = within(screen.getByLabelText('What is shown')).getByText('Working now').nextElementSibling!.textContent;
    const roster = openRoster();
    expect(roster.getAllByRole('button', { name: /, Working$/ })).toHaveLength(2);
    expect(count).toMatch(/^2/);
  });

  it('opens an unresolved exact request only on explicit action and reports safe errors', async () => {
    const user = userEvent.setup();
    const open = vi.fn().mockRejectedValue(new Error('host route details'));
    render(<ControlledSquad model={squad({
      requests: [{ ...approval, implicated: { actorId: 'missing', precision: 'exact' } }],
    })} onOpenRequest={open} />);

    expect(attention().getByText('An agent outside this view')).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    await user.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(owner);
    expect((await attention().findByRole('alert')).textContent).toMatch(/Could not open this request/);
    expect(attention().queryByText('host route details')).toBeNull();

    const button = attention().getByRole('button', { name: 'Open request' });
    open.mockRejectedValueOnce(new NavigationRefusal('permission-denied'));
    await user.click(button);
    expect((await attention().findByRole('alert')).textContent).toMatch(/do not have permission/);
    open.mockRejectedValueOnce(new NavigationRefusal('inactive'));
    await user.click(button);
    expect((await attention().findByRole('alert')).textContent).toMatch(/interrupted/);
    open.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
    await user.click(button);
    expect(attention().queryByRole('alert')).toBeNull();
  });

  it('suppresses an old rejection after the request becomes stale and can open the refreshed request', async () => {
    const user = userEvent.setup();
    let rejectOpen!: (error: Error) => void;
    const open = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectOpen = reject; }))
      .mockResolvedValue(undefined);
    const model = squad({ requests: [approval] });
    const { rerender } = render(<ControlledSquad model={model} onOpenRequest={open} />);

    await user.click(attention().getByRole('button', { name: 'Open request' }));
    await user.click(attention().getByRole('button', { name: 'Opening…' }));
    expect(open).toHaveBeenCalledTimes(1);
    rerender(<ControlledSquad model={{ ...model, coverage: { ...model.coverage, stale: true } }} onOpenRequest={open} />);
    expect(document.activeElement).toBe(attention().getByRole('heading', { name: 'Needs you' }));
    expect(attention().queryByRole('button', { name: 'Open request' })).toBeNull();
    expect(attention().getByText('Opening is paused until the request is refreshed.')).toBeTruthy();
    rerender(<ControlledSquad model={model} onOpenRequest={open} />);

    await act(async () => rejectOpen(new Error('obsolete failure')));
    expect(attention().queryByRole('alert')).toBeNull();
    await user.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('opens the host unavailable controls without answering a non-resumable request', async () => {
    const open = vi.fn();
    render(<ControlledSquad onOpenRequest={open} model={squad({
      requests: [{
        ...approval,
        implicated: null,
        response: { type: 'not_resumable', reason: 'The owning run ended.' },
      }],
    })} />);
    expect(attention().getByText('An agent outside this view')).toBeTruthy();
    expect(attention().getByText('The owning run ended.')).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledWith(approval.owner);
  });

  it('leads with the requests of the agent at the door, whoever is selected', async () => {
    vi.stubGlobal('IntersectionObserver', class {});
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    try {
      const user = userEvent.setup();
      const alder = actor('Alder', { threadId: 'thread-alder' });
      const birch = actor('Birch', { threadId: 'thread-birch' });
      const pending = (resident: Actor, precision: 'exact' | 'ancestor'): AttentionRequest => ({
        ...approval,
        owner: { ...owner, threadId: resident.threadId! },
        implicated: { actorId: resident.id, precision },
      });
      const model = squad({ actors: [alder, birch], requests: [pending(alder, 'exact'), pending(birch, 'ancestor')] });
      for (const selectedId of [alder.id, null]) {
        const open = vi.fn().mockResolvedValue(undefined);
        const onSelect = vi.fn();
        const view = render(<SquadView model={model} selectedId={selectedId} onSelect={onSelect} onOpenRequest={open}
          projectWork={{ startOnFoot: true }} />);
        if (selectedId) {
          await user.click(screen.getByRole('button', { name: 'Close details' }));
          await user.click(screen.getByRole('button', { name: 'Walk Bramblewick' }));
        }
        onSelect.mockClear();
        await user.click(await screen.findByRole('button', { name: 'Show requests at Birch' }));
        const [first, second] = attention().getAllByRole('listitem');
        expect(first!.textContent).toMatch(/^Birch/);
        expect(second!.textContent).toMatch(/^Alder/);
        const request = within(first!).getByRole('button', { name: 'Open request' });
        expect(document.activeElement).toBe(request);
        expect(onSelect).not.toHaveBeenCalled();
        expect(fireEvent.keyDown(request, { key: 'Enter', repeat: true })).toBe(false);
        expect(open).not.toHaveBeenCalled();
        await user.keyboard('{Enter}');
        expect(open).toHaveBeenCalledExactlyOnceWith(pending(birch, 'ancestor').owner);
        await user.click(screen.getByRole('button', { name: 'Close details' }));
        await user.click(screen.getByRole('button', { name: 'Requests' }));
        expect(attention().getAllByRole('listitem')[0]!.textContent).toMatch(/^Alder/);
        view.unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
