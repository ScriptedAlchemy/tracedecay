import { useState } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import type { Actor, AttentionRequest, Operation, Squad, SquadViewProps } from './model.ts';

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

function ControlledSquad({ initial = null, ...props }: Pick<SquadViewProps, 'model' | 'onOpenRequest'> & {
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
  return within(screen.getByRole('region', { name: 'Attention' }));
}

describe('SquadView', () => {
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

    const roster = within(screen.getByRole('region', { name: 'Agent roster' }));
    expect(roster.getByRole('button', { name: 'worker · ingest-01, codex, idle' })).toBeTruthy();
    expect(roster.getByRole('button', { name: 'worker · ingest-02, codex, idle' })).toBeTruthy();
    expect(roster.getByText('codex · ingest-01')).toBeTruthy();
    expect(roster.getByText('codex · ingest-02')).toBeTruthy();

    await user.click(roster.getByRole('button', { name: 'worker · ingest-02, codex, idle' }));
    expect(selected().getByRole('heading', { name: 'worker · ingest-02' })).toBeTruthy();

    await user.type(roster.getByRole('searchbox'), 'ingest-01');
    expect(roster.getAllByRole('listitem')).toHaveLength(1);
    expect(roster.getByRole('button', { name: 'worker · ingest-01, codex, idle' })).toBeTruthy();
  });

  it('returns focus to the exact request or to Attention after settlement', () => {
    const other = { ...approval, owner: { ...owner, threadId: 'other-thread' } };
    const props = { selectedId: null, onSelect: vi.fn(), onOpenRequest: vi.fn(), returnToRequest: owner };
    const first = render(<SquadView {...props} model={squad({ requests: [other, approval] })} />);
    expect(document.activeElement).toBe(attention().getAllByRole('button', { name: 'Open request' })[1]);
    first.unmount();
    render(<SquadView {...props} model={squad({ requests: [other] })} />);
    expect(document.activeElement).toBe(attention().getByRole('heading', { name: 'Attention' }));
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

    expect(board().getByRole('button', { name: 'Lead, idle' })).toBeTruthy();
    expect(board().getByRole('button', { name: 'Worker, running, 2 active operations' })).toBeTruthy();
    expect(board().getByText('Check types')).toBeTruthy();
    expect(board().getByText('Read session')).toBeTruthy();

    const roster = within(screen.getByRole('region', { name: 'Agent roster' }));
    const worker = roster.getByRole('button', { name: 'Worker, codex, running' });
    worker.focus();
    await user.keyboard('{Enter}');
    expect(worker.getAttribute('aria-pressed')).toBe('true');
    expect(selected().getByRole('heading', { name: 'Worker' })).toBeTruthy();
    expect(selected().getByRole('button', { name: 'Lead' })).toBeTruthy();
    expect(selected().getByText('Check types')).toBeTruthy();
    expect(selected().getByText('Read session')).toBeTruthy();

    await user.keyboard('{Enter}');
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    expect(worker.getAttribute('aria-pressed')).toBe('false');
  });

  it('retains the visible map slot through insertion, reorder, scope switch, and resume', () => {
    const worker = actor('Worker');
    const root = actor('Lead');
    const original = squad({ actors: [worker, root] });
    const { rerender } = render(<ControlledSquad model={original} />);
    const marker = () => board().getByRole('button', { name: /Worker,/ }).parentElement;
    const initial = marker()?.getAttribute('style');
    expect(initial).toMatch(/left: .+%; top: .+%/);

    const arrival = actor('A new agent');
    rerender(<ControlledSquad model={squad({ actors: [arrival, root, worker] })} />);
    expect(marker()?.getAttribute('style')).toBe(initial);
    rerender(<ControlledSquad model={squad({ scope: 'other-project', actors: [worker] })} />);
    rerender(<ControlledSquad model={squad({ actors: [root, arrival] })} />);
    expect(board().queryByRole('button', { name: /Worker,/ })).toBeNull();
    rerender(<ControlledSquad model={squad({ actors: [root, arrival, { ...worker, status: 'running' }] })} />);
    expect(marker()?.getAttribute('style')).toBe(initial);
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
    expect(board().getByRole('button', { name: /1 request/ })).toBeTruthy();
    expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();
    expect(selected().getByText('Review change')).toBeTruthy();
    expect(attention().getByText('Review the pending workspace change.')).toBeTruthy();
    expect(attention().getByText(/Ancestor match/)).toBeTruthy();
    expect(attention().getByText('Live response')).toBeTruthy();
    for (const value of Object.values(owner)) expect(attention().getByText(value)).toBeTruthy();
    expect(open).not.toHaveBeenCalled();

    await user.click(selected().getByRole('button', { name: 'Locate on map' }));
    expect(board().getByRole('button', { name: /agent-50, idle, 1 active operations/ })).toBeTruthy();
    expect(board().getAllByRole('button').length).toBeLessThanOrEqual(10);
    await user.click(board().getByRole('button', { name: 'All sectors' }));
    expect(board().getAllByRole('button')).toHaveLength(4);
    expect(selected().getByRole('heading', { name: 'agent-50' })).toBeTruthy();

    await user.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(owner);

    const roster = within(screen.getByRole('region', { name: 'Agent roster' }));
    const exceptions = roster.getByRole('button', { name: 'Exceptions' });
    await user.click(exceptions);
    expect(roster.getByRole('button', { name: 'agent-50, codex, idle' })).toBeTruthy();
    expect(roster.getAllByRole('listitem')).toHaveLength(1);
    await user.click(exceptions);
    await user.type(roster.getByRole('searchbox'), `agent-${size}`);
    expect(roster.getAllByRole('listitem')).toHaveLength(1);
    expect(roster.getByRole('button', { name: `agent-${size}, codex, idle` })).toBeTruthy();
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

    const observed = within(screen.getByLabelText('Squad observations'));
    expect(observed.getByText('Partial')).toBeTruthy();
    expect(observed.getAllByText('Unavailable')).toHaveLength(2);
    expect(observed.queryByText('0')).toBeNull();
    expect(screen.getByText('The session tree was truncated.')).toBeTruthy();
    expect(board().getByRole('button', { name: 'Artifact, Retained session' })).toBeTruthy();
    expect(selected().getByText('Parent unavailable')).toBeTruthy();
    expect(selected().getByText('Operation observations are unavailable.')).toBeTruthy();
    expect(attention().getByText('Request observations are unavailable.')).toBeTruthy();
  });

  it('opens an unresolved exact request only on explicit action and reports safe errors', async () => {
    const user = userEvent.setup();
    const open = vi.fn().mockRejectedValue(new Error('host route details'));
    render(<ControlledSquad model={squad({
      requests: [{ ...approval, implicated: { actorId: 'missing', precision: 'exact' } }],
    })} onOpenRequest={open} />);

    expect(attention().getByText(/Exact actor match.*Actor unavailable/)).toBeTruthy();
    expect(attention().getByText('Live response')).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    await user.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(owner);
    expect((await attention().findByRole('alert')).textContent).toMatch(/Could not open this request/);
    expect(attention().queryByText('host route details')).toBeNull();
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
    expect(document.activeElement).toBe(attention().getByRole('heading', { name: 'Attention' }));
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
    expect(attention().getByText('Actor attribution unavailable')).toBeTruthy();
    expect(attention().getByText('Not resumable')).toBeTruthy();
    expect(attention().getByText('The owning run ended.')).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(attention().getByRole('button', { name: 'Open request' }));
    expect(open).toHaveBeenCalledWith(approval.owner);
  });
});
