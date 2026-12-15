import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { faultHandler, fixtureServer } from '../../../stories/fixtures/handlers.ts';
import { useScope } from '../../data/scope/store.ts';
import { AgentsPage } from './AgentsPage.tsx';
import type { Squad } from './squad/model.ts';

const { decode } = vi.hoisted(() => ({ decode: vi.fn<(file: Blob, signal: AbortSignal) => Promise<Squad>>() }));
vi.mock('./squad/village/CoastalWalk.tsx', () => ({ default: () => null }));
vi.mock('./squad/codexReplay.ts', () => ({ readCodexReplay: decode }));
vi.mock('./squad/village/world.ts', () => ({
  mountWorld: () => ({ visit() {}, update() {}, reset() {}, zoom() {}, close() {} }),
}));

const server = fixtureServer();
const requests: Request[] = [];
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
  server.events.on('request:start', ({ request }) => requests.push(request));
});
beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  useScope.getState().selectAllProjects();
  requests.length = 0;
  server.resetHandlers();
  decode.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterAll(() => server.close());

const treeRoute = '/api/plugins/analytics/subagent-tree';

function Address() {
  const { pathname, search } = useLocation();
  return <output aria-label="Current address">{pathname}{search}</output>;
}

function renderAgents(entry = '/agents') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Address />
        <AgentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function recording(name = 'Codex recording'): Squad {
  return {
    scope: 'codex-replay',
    actors: [{
      id: 'local', name, provider: 'codex', parentId: null, link: 'root', status: null, retained: true,
      startedAt: null, endedAt: null,
      files: [{
        id: 'edit', kind: 'file_change', path: 'src/sample.ts', status: 'completed',
        at: '2026-12-01T12:00:00.000Z', checkoutId: null,
      }],
      tools: [{
        id: 'check', kind: 'test', status: 'failed', exitCode: 1,
        at: '2026-12-01T12:00:01.000Z', checkoutId: null,
      }],
    }],
    operations: [],
    requests: [],
    coverage: { actors: 'partial', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] },
  };
}

function pendingRecording() {
  let resolve!: (squad: Squad) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Squad>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

const button = (name: string) => screen.getByRole('button', { name });
const picker = () => screen.getByLabelText<HTMLInputElement>('Codex JSONL recording');
const roster = () => within(screen.getByRole('region', { name: 'Agent roster' }));

async function openRoster(user: ReturnType<typeof userEvent.setup>) {
  const agents = await screen.findByRole('button', { name: /^(Agents|Residents)$/ });
  expect(agents.getAttribute('aria-expanded')).toBe('false');
  await user.click(agents);
  return roster();
}

describe('local Codex replay in standalone Agents', () => {
  it('opens with no retained tree and plays the decoded file and test in Bramblewick', async () => {
    server.use(faultHandler('*' + treeRoute, 'server_error'));
    const pending = pendingRecording();
    decode.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    renderAgents();
    await screen.findByText(/The read failed and nothing is being invented in its place/);
    const open = button('Open Codex recording');
    const input = picker();
    expect(input.accept).toBe('.jsonl');
    const clickPicker = vi.spyOn(input, 'click');
    open.focus();
    await user.keyboard('{Enter}');
    expect(clickPicker).toHaveBeenCalledOnce();

    const file = new File(['sample'], 'private-session-fixture.jsonl');
    await user.upload(input, file);
    expect(screen.getByText('Reading the local recording…')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Bramblewick village' })).toBeNull();
    await waitFor(() => expect(decode).toHaveBeenCalledWith(file, expect.any(AbortSignal)));
    await act(async () => pending.resolve(recording()));

    const map = within(await screen.findByRole('region', { name: 'Bramblewick village' }));
    expect(map.getByText('Bramblewick')).toBeTruthy();
    expect(button('Return to stored squad')).toBeTruthy();
    expect(screen.queryByText(file.name)).toBeNull();
    expect(input.value).toBe('');
    const enterReplay = map.getByRole<HTMLButtonElement>('button', { name: 'Replay' });
    await waitFor(() => expect(enterReplay.disabled).toBe(false));
    fireEvent.click(enterReplay);
    expect(map.getByText('Replay · 1 of 2')).toBeTruthy();
    expect(map.getByRole('button', { name: 'Exit replay' })).toBeTruthy();
    expect(map.getByText('Recorded activity may have gaps.')).toBeTruthy();
    expect(map.queryByRole('button', { name: /Watch|Back to live/ })).toBeNull();
    expect(map.queryByText(/stay live/)).toBeNull();
    expect(map.getByText('src/sample.ts')).toBeTruthy();
    expect(map.queryByText(/Exit code 1/)).toBeNull();

    vi.useFakeTimers();
    fireEvent.click(map.getByRole('button', { name: 'Play' }));
    expect(map.getByRole('button', { name: 'Pause' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2400));
    expect(map.getByText('Replay · 2 of 2')).toBeTruthy();
    expect(map.getByText(/Test command · failed · Exit code 1/)).toBeTruthy();
    expect(map.queryByText('src/sample.ts')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open request' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Repository' })).toBeNull();
    expect(screen.getByLabelText('Current address').textContent).toBe('/agents');
    expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([['GET', treeRoute]]);
  });

  it('keeps the recording and return action accessible in the map fallback', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    decode.mockResolvedValueOnce(recording());
    const user = userEvent.setup();
    renderAgents();
    const storedMap = await screen.findByRole('region', { name: 'Squad map' });

    await user.upload(picker(), new File(['sample'], 'fallback-fixture.jsonl'));
    const replayRoster = await openRoster(user);
    expect(replayRoster.getByRole('button', { name: 'Codex recording, codex, Retained session' })).toBeTruthy();
    expect(screen.getByText(/Playback requires WebGL/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull();

    await user.click(button('Return to stored squad'));
    expect(screen.getByRole('region', { name: 'Squad map' })).toBe(storedMap);
  });

  it('keeps the stored selection and display while the replay selection stays local', async () => {
    decode.mockResolvedValueOnce(recording());
    const user = userEvent.setup();
    renderAgents();
    const storedRoster = await openRoster(user);
    const stored = storedRoster.getByRole('button', { name: 'Cursor, cursor, Retained session' });
    await user.click(stored);
    const village = screen.getByRole('region', { name: 'Bramblewick village' });
    const address = screen.getByLabelText('Current address').textContent;
    expect(address).toContain('sessionId=session.cursor.solo');
    expect(screen.getByRole('link', { name: 'Open in Sessions' })).toBeTruthy();

    await user.upload(picker(), new File(['sample'], 'isolated-fixture.jsonl'));
    const replayRoster = await openRoster(user);
    await user.click(replayRoster.getByRole('button', { name: 'Codex recording, codex, Retained session' }));
    expect(screen.queryByRole('link', { name: 'Open in Sessions' })).toBeNull();
    expect(screen.getByLabelText('Current address').textContent).toBe(address);
    expect(within(screen.getByRole('region', { name: 'Selected agent' })).getByRole('heading', { name: 'Codex recording' })).toBeTruthy();

    await user.click(button('Return to stored squad'));
    expect(within(screen.getByRole('region', { name: 'Selected agent' })).getByRole('heading', { name: 'Cursor' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Bramblewick village' })).toBe(village);
    expect(screen.getByRole('link', { name: 'Open in Sessions' })).toBeTruthy();
    expect(document.activeElement).toBe(button('Open Codex recording'));
    const returnedRoster = await openRoster(user);
    expect(returnedRoster.getByRole('button', { name: 'Cursor, cursor, Retained session', pressed: true })).toBeTruthy();
  });

  it('aborts replacement and suppresses stale results and private decoder errors', async () => {
    const first = pendingRecording();
    const second = pendingRecording();
    decode.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce(recording());
    const user = userEvent.setup();
    renderAgents();
    const file = new File(['sample'], 'private-error-fixture.jsonl');
    await user.upload(picker(), file);
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    const firstSignal = decode.mock.calls[0]![1];

    await user.upload(picker(), file);
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
    expect(firstSignal.aborted).toBe(true);
    await act(async () => first.resolve(recording('Stale replay')));
    expect(screen.queryByRole('region', { name: 'Bramblewick village' })).toBeNull();
    await act(async () => second.reject(new Error('private-error-fixture.jsonl /path/raw-decoder-error')));
    expect(screen.getByRole('alert').textContent).toContain('This file could not be opened as a Codex recording');
    expect(screen.queryByText(/private-error-fixture|raw-decoder-error/)).toBeNull();

    await user.upload(picker(), file);
    const replayRoster = await openRoster(user);
    expect(replayRoster.getByRole('button', { name: 'Codex recording, codex, Retained session' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['cancel import', 'switch view', 'change project', 'unmount'] as const)(
    'aborts an unfinished import on %s',
    async (reason) => {
      const pending = pendingRecording();
      decode.mockReturnValueOnce(pending.promise);
      const user = userEvent.setup();
      const view = renderAgents();
      await user.upload(picker(), new File(['sample'], 'cancel-fixture.jsonl'));
      await waitFor(() => expect(decode).toHaveBeenCalledOnce());
      const signal = decode.mock.calls[0]![1];
      expect(signal.aborted).toBe(false);

      switch (reason) {
        case 'cancel import':
          await user.click(button('Cancel import'));
          break;
        case 'switch view':
          fireEvent.click(button('Topology'));
          expect(screen.queryByRole('region', { name: 'Local Codex replay' })).toBeNull();
          fireEvent.click(button('Squad'));
          break;
        case 'change project':
          act(() => useScope.getState().selectProject('sample-project', 'Sample project'));
          break;
        case 'unmount':
          view.unmount();
          renderAgents();
          break;
      }

      expect(signal.aborted).toBe(true);
      await act(async () => pending.resolve(recording()));
      expect(button('Open Codex recording')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Return to stored squad' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Codex recording, codex, Retained session' })).toBeNull();
    },
  );
});
