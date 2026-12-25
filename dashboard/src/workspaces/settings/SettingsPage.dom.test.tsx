import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import settingsWire from '../../test/fixtures/settings-patch.json';
import { FIXTURES } from '../../../stories/fixtures/data.ts';
import { scopedQueryKey, useScope, type ScopeWritability } from '../../data/scope/store.ts';
import { SettingsPage, findConfigSection } from './SettingsPage.tsx';
import { applySettingsMutation } from './settingsMutation.ts';

/** The dashboard pointed at the project the daemon has active, the scope every
 * case below is about something other than. */
const ACTIVE_SCOPE: ScopeWritability = { state: 'writable', target: 'tracedecay' };

const MAX_FILE_SIZE = 'project.config.max_file_size';
const TELEMETRY_TIMINGS = 'project.config.telemetry.timings';
const WATCHER_DEBOUNCE = 'user.watcher_debounce';
const WORKERS = 'user.code_index_workers';

/** Every effective key the `/api/settings` fixture serves, by section, in page order. */
const FIXTURE_SETTINGS: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    'project',
    [
      'project.config.context_scout',
      'project.config.exclude',
      'project.config.extract_docstrings',
      'project.config.include',
      'project.config.max_file_size',
      'project.config.telemetry.timings',
      'project.config.track_call_sites',
      'project.configuration_revision_id',
      'project.configuration_snapshot_id',
    ],
  ],
  [
    'user',
    [
      'user.code_index_worker_configuration_revision_id',
      'user.code_index_worker_configuration_snapshot_id',
      'user.code_index_worker_status.available_logical_cpus',
      'user.code_index_worker_status.configured.mode',
      'user.code_index_worker_status.effective_workers',
      'user.code_index_worker_status.environment_override_workers',
      'user.code_index_worker_status.limiting_reason',
      'user.code_index_worker_status.memory_safe_workers',
      'user.code_index_workers',
      'user.configuration_revision_id',
      'user.configuration_snapshot_id',
      'user.extraction_timeout_secs',
      'user.installed_agents',
      'user.watcher_debounce',
    ],
  ],
  [
    'environment',
    [
      'environment.global_accounting_enabled',
      'environment.global_accounting_mode',
      'environment.pricing_offline',
      'environment.variables.TRACEDECAY_DISABLE_GLOBAL_DB',
      'environment.variables.TRACEDECAY_DATA_DIR',
    ],
  ],
  [
    'automation',
    [
      'automation.availability.available',
      'automation.availability.reason',
      'automation.availability.required_authority',
      'automation.backend',
      'automation.config_endpoint',
      'automation.enabled',
      'automation.host_mode',
    ],
  ],
  [
    'storage',
    [
      'storage.dashboard_root',
      'storage.graph_db',
      'storage.lcm_db',
      'storage.lcm_scope',
      'storage.memory_db',
      'storage.project_id',
      'storage.project_root',
      'storage.savings_db',
      'storage.storage_mode',
      'storage.store_root',
    ],
  ],
  ['version', ['version.cached_latest_version', 'version.channel', 'version.version']],
];

function projectPatchResponse(current: unknown) {
  return {
    application_outcome: structuredClone(settingsWire.changed.body.application_outcome),
    current,
  };
}

/**
 * These suites assert the exact request sequence the settings write protocol
 * performs: initial read, preflight read, patch, and refresh. The page also
 * reads `/api/capabilities` and `/api/remote/status` for the inspector, which
 * are neither part of that protocol nor able to affect it, so the recorders
 * below keep only settings traffic.
 */
function isSettingsRoute(url: string): boolean {
  const pathname = new URL(url, 'http://localhost').pathname;
  return pathname === '/api/settings' || pathname.startsWith('/api/settings/');
}

/** The table row for one full key. Rows are `role="row"` with `data-key`. */
function row(key: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-key="${key}"]`);
  if (!found) throw new Error(`no row for ${key}`);
  return found;
}

async function findRow(key: string): Promise<HTMLElement> {
  return waitFor(() => row(key));
}

/** Select a row and wait for its editor to open under it. */
async function openEditor(user: ReturnType<typeof userEvent.setup>, key: string) {
  await user.click(await findRow(key));
  return waitFor(() => {
    const panel = document.querySelector<HTMLElement>(`[data-settings-editor="${key}"]`);
    if (!panel) throw new Error(`no editor open for ${key}`);
    return panel;
  });
}

const proposal = (key: string) => screen.getByLabelText(`Edit ${key}`);
const saveReadout = () => document.querySelector('[data-save-status]')?.getAttribute('data-save-status');

describe('SettingsPage direct settings editing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useScope.getState().selectAllProjects();
  });

  it('inspects a row on hover and focus without selecting it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    renderSettings();

    const target = await findRow(MAX_FILE_SIZE);
    expect(document.querySelector('[data-inspected-key]')).toBeNull();
    fireEvent.pointerEnter(target);

    const inspection = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-inspected-key]');
      if (!found) throw new Error('nothing inspected');
      return found;
    });
    expect(inspection.dataset['inspectedKey']).toBe(MAX_FILE_SIZE);
    expect(within(inspection).getByText('1,048,576')).toBeTruthy();
    expect(within(inspection).getByText('reported on apply')).toBeTruthy();
    // Inspecting is not selecting: no review opened, the row is not pressed.
    expect(target.getAttribute('aria-selected')).toBe('false');
    expect(document.querySelector('[data-settings-editor]')).toBeNull();

    // Focus is the keyboard's hover.
    act(() => row(TELEMETRY_TIMINGS).focus());
    expect(document.querySelector('[data-inspected-key]')?.getAttribute('data-inspected-key')).toBe(
      TELEMETRY_TIMINGS,
    );
  });

  it('states provenance exactly as far as the wire serves it', async () => {
    const envelope = settings();
    const environment = settingsBody(envelope)['environment'] as Record<string, unknown>;
    environment['variables'] = [
      {
        name: 'TRACEDECAY_DATA_DIR',
        active: true,
        value: '/srv/tracedecay',
        description: 'Pins the user-level TraceDecay data directory.',
      },
      { name: 'TRACEDECAY_DISABLE_GLOBAL_DB', active: false, value: null, description: 'd' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(envelope)));
    renderSettings();

    expect((await findRow(MAX_FILE_SIZE)).dataset['provenance']).toBe('unserved');
    expect(row('environment.variables.TRACEDECAY_DATA_DIR').dataset['provenance']).toBe('explicit');
    expect(row('environment.variables.TRACEDECAY_DISABLE_GLOBAL_DB').dataset['provenance']).toBe(
      'default',
    );
    expect(
      within(row('environment.variables.TRACEDECAY_DATA_DIR')).getByText('/srv/tracedecay'),
    ).toBeTruthy();
    // Every other key says `unserved`: the surface never infers a layer.
    const served = [...document.querySelectorAll('[role="row"][data-key]')].filter(
      (element) => element.getAttribute('data-provenance') !== 'unserved',
    );
    expect(served.map((element) => element.getAttribute('data-key'))).toEqual([
      'environment.variables.TRACEDECAY_DATA_DIR',
      'environment.variables.TRACEDECAY_DISABLE_GLOBAL_DB',
    ]);
    // Origin is the group's stated location, or a stated absence.
    expect(within(row(MAX_FILE_SIZE)).getByText('origin not served')).toBeTruthy();
    expect(within(row('storage.store_root')).getByText('origin not served')).toBeTruthy();
  });

  it('saves current project settings without offering retired PR tracking controls', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    let applied = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (isSettingsRoute(url)) calls.push({ url, method, body });
        if (url === '/api/settings' && method === 'GET') {
          return jsonResponse(applied ? updatedSettings('rev-43') : settings());
        }
        if (url === '/api/settings/project' && method === 'PATCH') {
          applied = true;
          const envelope = updatedSettings('rev-43');
          settingsBody(envelope)['resync_recommended'] = true;
          return jsonResponse(projectPatchResponse(envelope));
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    const panel = await openEditor(user, MAX_FILE_SIZE);
    expect(screen.queryByText(/auto_track_pr_branches|auto_track_pr_poll_secs|pr_autotrack/)).toBeNull();
    expect(screen.queryByLabelText(/auto_track_pr_branches|auto_track_pr_poll_secs|pr_autotrack/)).toBeNull();
    expect(saveReadout()).toBe('none');
    expect(within(panel).getByText('applies to the active project')).toBeTruthy();

    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.paste('2097152');
    // The proposal is a proposal: the effective value stands beside it.
    expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('edited');
    expect(within(row(MAX_FILE_SIZE)).getByText('1,048,576')).toBeTruthy();
    expect(within(row(MAX_FILE_SIZE)).getByText('2,097,152')).toBeTruthy();
    expect(document.querySelector('[data-settings-validation]')?.getAttribute('data-settings-validation')).toBe('ready');
    expect(saveReadout()).toBe('unsaved');
    expect(within(panel).queryByRole('checkbox')).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Review/ })).toBeNull();
    const save = within(panel).getByRole('button', { name: 'Save' });
    save.focus();
    await user.keyboard('{Enter}');

    expect(await screen.findByText('Project settings saved')).toBeTruthy();
    expect(screen.getByText('Receipt reconciliation pending')).toBeTruthy();
    expect(screen.getByText('Resync recommended')).toBeTruthy();
    expect(saveReadout()).toBe('applied');
    // The effective value is the read-back, and the proposal is gone.
    await waitFor(() => expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('unserved'));
    expect(within(row(MAX_FILE_SIZE)).getByText('2,097,152')).toBeTruthy();
    expect(within(panel).getByText('revision now rev-43')).toBeTruthy();
    // Focus returns to the edited row after the save resolves.
    expect(document.activeElement).toBe(row(MAX_FILE_SIZE));
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /api/settings',
      'GET /api/settings',
      'PATCH /api/settings/project',
      'GET /api/settings',
    ]);
    expect(calls[2]?.body).toEqual({
      expected_revision_id: 'rev-42',
      idempotency_key: expect.any(String),
      max_file_size: 2_097_152,
    });
  });

  it('keeps the applied value visible while the follow-up read is pending', async () => {
    const before = settings();
    (settingsBody(before)['automation'] as Record<string, unknown>)['configuration_revision_id'] = 'rev-42';
    const after = updatedSettings('rev-43');
    (settingsBody(after)['automation'] as Record<string, unknown>)['configuration_revision_id'] = 'rev-43';
    let applied = false;
    let finishRead: ((response: Response) => void) | undefined;
    const readback = new Promise<Response>((resolve) => { finishRead = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/project' && init?.method === 'PATCH') {
        applied = true;
        return jsonResponse(projectPatchResponse(after));
      }
      if (url === '/api/settings') return applied ? readback : jsonResponse(before);
      return jsonResponse(FIXTURES[url]);
    }));
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Project settings saved')).toBeTruthy();
    expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('unserved');
    expect(within(row(MAX_FILE_SIZE)).getByText('2,097,152')).toBeTruthy();
    expect(within(row(MAX_FILE_SIZE)).queryByText('1,048,576')).toBeNull();
    expect(within(row('project.configuration_revision_id')).getByText('rev-43')).toBeTruthy();
    expect(within(row('automation.configuration_revision_id')).getByText('rev-43')).toBeTruthy();
    expect(within(row('automation.configuration_revision_id')).queryByText('rev-42')).toBeNull();
    await act(async () => { finishRead?.(jsonResponse(after)); });
  });

  it('preserves another scope\'s proposal and original CAS revision after a save and refresh', async () => {
    const current = settings();
    const writes: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        writes.push({ url, body });
        if (url === '/api/settings/project') {
          settingsBody(current)['project'] = settingsBody(updatedSettings('rev-43'))['project'];
          return jsonResponse(projectPatchResponse(current));
        }
        if (url === '/api/settings/user') {
          const savedUser = settingsBody(current)['user'] as Record<string, unknown>;
          savedUser['configuration_revision_id'] = 'user-rev-8';
          savedUser['watcher_debounce'] = body['watcher_debounce'];
          return jsonResponse(current);
        }
      }
      if (url === '/api/settings') return jsonResponse(current);
      return jsonResponse(FIXTURES[url]);
    }));
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, WATCHER_DEBOUNCE);
    await user.clear(proposal(WATCHER_DEBOUNCE));
    await user.type(proposal(WATCHER_DEBOUNCE), '15s');
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Project settings saved')).toBeTruthy();
    await waitFor(() => expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('unserved'));
    expect(row(WATCHER_DEBOUNCE).dataset['provenance']).toBe('edited');

    await openEditor(user, WATCHER_DEBOUNCE);
    expect((proposal(WATCHER_DEBOUNCE) as HTMLInputElement).value).toBe('15s');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('User settings saved')).toBeTruthy();
    expect(writes).toEqual([
      { url: '/api/settings/project', body: {
        expected_revision_id: 'rev-42', idempotency_key: expect.any(String), max_file_size: 2_097_152,
      } },
      { url: '/api/settings/user', body: {
        expected_revision_id: 'user-rev-7', idempotency_key: expect.any(String), watcher_debounce: '15s',
      } },
    ]);
  });

  it('takes fresh values and revision for a clean scope while another scope remains edited', async () => {
    const current = settings();
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/user' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        writes.push(body);
        const savedUser = settingsBody(current)['user'] as Record<string, unknown>;
        savedUser['configuration_revision_id'] = 'user-rev-9';
        savedUser['watcher_debounce'] = body['watcher_debounce'];
      }
      return jsonResponse(url.startsWith('/api/settings') ? current : FIXTURES[url]);
    }));
    const user = userEvent.setup();
    const { client } = renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');

    const refreshedUser = settingsBody(current)['user'] as Record<string, unknown>;
    refreshedUser['configuration_revision_id'] = 'user-rev-8';
    refreshedUser['watcher_debounce'] = '20s';
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await openEditor(user, WATCHER_DEBOUNCE);
    expect((proposal(WATCHER_DEBOUNCE) as HTMLInputElement).value).toBe('20s');
    await user.clear(proposal(WATCHER_DEBOUNCE));
    await user.type(proposal(WATCHER_DEBOUNCE), '25s');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('User settings saved')).toBeTruthy();
    expect(writes).toEqual([{
      expected_revision_id: 'user-rev-8', idempotency_key: expect.any(String), watcher_debounce: '25s',
    }]);
    expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('edited');
    await openEditor(user, MAX_FILE_SIZE);
    expect((proposal(MAX_FILE_SIZE) as HTMLInputElement).value).toBe('2097152');
  });

  it('publishes a completing save only to the project where it was submitted', async () => {
    const selectedScope = {
      kind: 'project', projectId: 'proj_other', label: 'Other project', activation: 'selected',
    } as const;
    const selected = settings();
    const selectedProject = settingsBody(selected)['project'] as Record<string, unknown>;
    selectedProject['configuration_revision_id'] = 'other-rev-1';
    (selectedProject['config'] as Record<string, unknown>)['max_file_size'] = 4096;
    let finishPatch: ((response: Response) => void) | undefined;
    const patch = new Promise<Response>((resolve) => { finishPatch = resolve; });
    let patchStarted = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/project' && init?.method === 'PATCH') {
        patchStarted = true;
        return patch;
      }
      if (url === '/api/settings') return jsonResponse(settings());
      if (url === '/api/projects/proj_other/settings') return jsonResponse(selected);
      return jsonResponse(FIXTURES[url]);
    }));
    const user = userEvent.setup();
    const { client } = renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patchStarted).toBe(true));

    await act(async () => {
      client.setQueryData(scopedQueryKey(selectedScope, ['settings'], '/api/settings'), {
        outcome: 'ok', data: selected,
      });
      useScope.setState({ scope: selectedScope });
    });
    expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy();
    expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('unserved');
    await act(async () => {
      finishPatch?.(jsonResponse(projectPatchResponse(updatedSettings('rev-43'))));
    });
    await waitFor(() => expect(client.getQueryData(
      scopedQueryKey({ kind: 'all' }, ['settings'], '/api/settings'),
    )).toMatchObject({ data: { payload: { project: {
      configuration_revision_id: 'rev-43', config: { max_file_size: 2_097_152 },
    } } } }));
    expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy();
    expect(screen.queryByText('Project settings saved')).toBeNull();
  });

  it('saves a worker selection through its profile revision and refreshes it', async () => {
    useScope.setState({
      scope: {
        kind: 'project',
        projectId: 'proj_other',
        label: 'Other project',
        activation: 'selected',
      },
    });
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const selected = settings();
    const selectedProject = settingsBody(selected)['project'] as Record<string, unknown>;
    (selectedProject['config'] as Record<string, unknown>)['max_file_size'] = 4096;
    (settingsBody(selected)['user'] as Record<string, unknown>)['watcher_debounce'] = '20s';
    let finishRead: ((response: Response) => void) | undefined;
    const readback = new Promise<Response>((resolve) => { finishRead = resolve; });
    let applied = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url.includes('/settings')) calls.push({ url, method, body });
        if (url === '/api/projects/proj_other/settings' && method === 'GET') {
          return applied ? readback : jsonResponse(selected);
        }
        if (url === '/api/settings' && method === 'GET') {
          return jsonResponse(applied ? updatedWorkerSettings('profile-worker-rev-8') : settings());
        }
        if (url === '/api/settings/user/code-index-workers' && method === 'PATCH') {
          applied = true;
          return jsonResponse(updatedWorkerSettings('profile-worker-rev-8'));
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    // The admitted plan is served as its own read-only keys.
    expect(within(await findRow('user.code_index_worker_status.effective_workers')).getByText('4')).toBeTruthy();
    expect(within(row('user.code_index_worker_status.limiting_reason')).getByText('automatic_all_cores')).toBeTruthy();
    expect(within(row(WORKERS)).getByText('automatic')).toBeTruthy();

    const panel = await openEditor(user, WORKERS);
    expect(within(panel).getByText('daemon restart')).toBeTruthy();
    expect(within(panel).getByText('applies to your TraceDecay profile')).toBeTruthy();
    await user.click(screen.getByLabelText('Exact number of cores'));
    const workers = screen.getByLabelText('Code-index worker count');
    await user.clear(workers);
    await user.type(workers, '4');
    expect(within(row(WORKERS)).getByText('exact · 4 workers')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Code-index worker selection saved')).toBeTruthy();
    expect(screen.getByText('Restart recommended')).toBeTruthy();
    // The profile PATCH returns the active project's snapshot. While the
    // selected-project read is pending, only its worker resource may advance.
    expect(row(WORKERS).dataset['provenance']).toBe('unserved');
    expect(within(row(WORKERS)).getByText('exact · 4 workers')).toBeTruthy();
    expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy();
    expect(within(row(WATCHER_DEBOUNCE)).getByText('20s')).toBeTruthy();
    expect(calls).toEqual([
      { method: 'GET', url: '/api/projects/proj_other/settings', body: null },
      { method: 'GET', url: '/api/settings', body: null },
      {
        method: 'PATCH',
        url: '/api/settings/user/code-index-workers',
        body: {
          expected_revision_id: 'profile-worker-rev-7',
          idempotency_key: expect.stringMatching(/^idempotency\.dashboard-settings\./),
          code_index_workers: { mode: 'exact', workers: 4 },
        },
      },
      { method: 'GET', url: '/api/projects/proj_other/settings', body: null },
    ]);
    const selectedUser = settingsBody(selected)['user'] as Record<string, unknown>;
    selectedUser['code_index_workers'] = { mode: 'exact', workers: 4 };
    selectedUser['code_index_worker_configuration_revision_id'] = 'profile-worker-rev-8';
    await act(async () => { finishRead?.(jsonResponse(selected)); });
  });

  it('states when TRACEDECAY_INDEX_WORKERS overrides the persisted worker selection', async () => {
    const overridden = settings();
    const user = settingsBody(overridden)['user'] as Record<string, unknown>;
    user['code_index_worker_status'] = {
      configured: { mode: 'exact', workers: 3 },
      environment_override_workers: 7,
      effective_workers: 7,
      available_logical_cpus: 12,
      memory_safe_workers: 10,
      limiting_reason: 'environment_override',
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(overridden)));
    const events = userEvent.setup();
    renderSettings();

    expect(within(await findRow('user.code_index_worker_status.environment_override_workers')).getByText('7')).toBeTruthy();
    await openEditor(events, WORKERS);
    expect(
      screen.getByText(
        'TRACEDECAY_INDEX_WORKERS=7 overrides the persisted worker selection for this running daemon.',
      ),
    ).toBeTruthy();
  });

  it('states that an exact selection is judged on restart when admission limits are unavailable', async () => {
    const unavailable = settings();
    const user = settingsBody(unavailable)['user'] as Record<string, unknown>;
    user['code_index_worker_status'] = null;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(unavailable)));
    const events = userEvent.setup();
    renderSettings();

    await openEditor(events, WORKERS);
    expect(
      screen.getByText(
        'Current CPU and memory admission limits are unavailable; an exact count is judged when the daemon restarts.',
      ),
    ).toBeTruthy();
  });

  it('requires a refresh after an uncertain effect without offering to repeat the write', async () => {
    const response = structuredClone(settingsWire.changed.body);
    response.application_outcome.value.execution.termination = 'effect_unknown';
    let dispatched = false;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        dispatched = true;
        return jsonResponse(response);
      }
      return jsonResponse(dispatched ? updatedSettings('rev-43') : settings());
    });
    vi.stubGlobal('fetch', fetch);
    const user = userEvent.setup();
    renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/The settings change may have been applied/)).toBeTruthy();
    expect(screen.queryByText('Project settings saved')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry project settings' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Load current values' }));
    await waitFor(() => expect(within(row(MAX_FILE_SIZE)).getByText('2,097,152')).toBeTruthy());
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    expect(screen.queryByText('Project settings saved')).toBeNull();
  });

  it('requires readback after an incomplete PATCH response without repeating the write', async () => {
    let applied = false;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        applied = true;
        return jsonResponse({});
      }
      return jsonResponse(applied ? updatedSettings('rev-43') : settings());
    });
    vi.stubGlobal('fetch', fetch);
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/the change may have been applied/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry project settings' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Load current values' }));
    await waitFor(() => expect(within(row(MAX_FILE_SIZE)).getByText('2,097,152')).toBeTruthy());
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    expect(screen.queryByText('Project settings saved')).toBeNull();
  });

  it('blocks a stale project change before sending the patch', async () => {
    let getCount = 0;
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (isSettingsRoute(url)) methods.push(`${method} ${url}`);
        if (url === '/api/settings' && method === 'GET') {
          getCount += 1;
          if (getCount === 1) return jsonResponse(settings());
          const current = updatedSettings('rev-43');
          const project = settingsBody(current)['project'] as Record<string, unknown>;
          const config = project['config'] as Record<string, unknown>;
          config['max_file_size'] = 4096;
          return jsonResponse(current);
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.type(input, '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText(
        'Settings changed since you loaded them. Your save was not applied. Load the current values, review your changes, and save again.',
      ),
    ).toBeTruthy();
    expect(saveReadout()).toBe('conflict');
    await user.click(screen.getByRole('button', { name: 'Load current values' }));
    expect(await screen.findByDisplayValue('4096')).toBeTruthy();
    expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy();
    expect(methods).toEqual(['GET /api/settings', 'GET /api/settings', 'GET /api/settings']);
  });

  it('loads a conflict revision already observed while the draft was dirty', async () => {
    let current = settings();
    const patches: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/project' && init?.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)));
        current = updatedSettings('rev-44');
        return jsonResponse(projectPatchResponse(current));
      }
      return jsonResponse(current);
    }));
    const user = userEvent.setup();
    const { client } = renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');

    current = updatedSettings('rev-43');
    const project = settingsBody(current)['project'] as Record<string, unknown>;
    (project['config'] as Record<string, unknown>)['max_file_size'] = 4096;
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy());
    expect((proposal(MAX_FILE_SIZE) as HTMLInputElement).value).toBe('2097152');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/Settings changed since you loaded them/);
    await user.click(screen.getByRole('button', { name: 'Load current values' }));
    expect(await screen.findByDisplayValue('4096')).toBeTruthy();

    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Project settings saved');
    expect(patches).toEqual([expect.objectContaining({ expected_revision_id: 'rev-43' })]);
  });

  it('keeps an uncertain write locked until its requested reload completes', async () => {
    let patchAttempted = false;
    let finishReload!: (response: Response) => void;
    const reloadResponse = new Promise<Response>((resolve) => { finishReload = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/project' && init?.method === 'PATCH') {
        patchAttempted = true;
        throw new TypeError('connection lost');
      }
      if (url === '/api/settings' && patchAttempted) return reloadResponse;
      return jsonResponse(settings());
    }));
    const user = userEvent.setup();
    renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/The connection was lost while saving/);
    await user.click(screen.getByRole('button', { name: 'Load current values' }));

    expect(screen.getByText(/The connection was lost while saving/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await act(async () => { finishReload(jsonResponse(updatedSettings('rev-43'))); });
    expect(await screen.findByDisplayValue('2097152')).toBeTruthy();
    expect(screen.queryByText(/The connection was lost while saving/)).toBeNull();
    expect(saveReadout()).toBe('none');
  });

  it('keeps an unsaved edit on screen while the daemon cannot be read', async () => {
    let reply: () => Response = () => jsonResponse(settings());
    vi.stubGlobal('fetch', vi.fn(async () => reply()));
    const user = userEvent.setup();
    const { client } = renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');

    for (const [fail, reason] of [
      [() => { throw new TypeError('connection refused'); }, /the daemon is unreachable/],
      [() => jsonResponse({}, 502), /HTTP 502/],
    ] as const) {
      reply = fail;
      await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
      expect((await screen.findByText(/these are the last values read/)).textContent).toMatch(reason);
      expect((proposal(MAX_FILE_SIZE) as HTMLInputElement).value).toBe('2097152');
    }

    reply = () => jsonResponse(settings());
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(screen.queryByText(/these are the last values read/)).toBeNull());
    expect((proposal(MAX_FILE_SIZE) as HTMLInputElement).value).toBe('2097152');
    expect(saveReadout()).toBe('unsaved');
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'denied'],
  ] as const)('removes the settings after HTTP %i, and a later outage does not bring them back', async (status, state) => {
    let reply: () => Response = () => jsonResponse(settings());
    vi.stubGlobal('fetch', vi.fn(async () => reply()));
    const { client } = renderSettings();
    await findRow(MAX_FILE_SIZE);

    reply = () => jsonResponse({}, status);
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(document.querySelector(`[data-state="${state}"]`)).toBeTruthy());
    expect(document.querySelector('[role="row"][data-key]')).toBeNull();

    reply = () => { throw new TypeError('connection refused'); };
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(document.querySelector('[data-state="offline"]')).toBeTruthy());
    expect(document.querySelector('[role="row"][data-key]')).toBeNull();
  });

  it('keeps an uncertain write unresolved when the requested reload fails', async () => {
    let reachable = true;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') reachable = false;
      if (!reachable) throw new TypeError('connection lost');
      return jsonResponse(settings());
    }));
    const user = userEvent.setup();
    renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/The connection was lost while saving/);

    await user.click(screen.getByRole('button', { name: 'Load current values' }));
    await screen.findByText(/these are the last values read/);
    expect(screen.getByText(/The connection was lost while saving/)).toBeTruthy();
    expect(saveReadout()).toBe('uncertain');
  });

  it('takes the current values when an edit made against older ones is discarded', async () => {
    let current = settings();
    const patches: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)));
        current = updatedSettings('rev-44');
        return jsonResponse(projectPatchResponse(current));
      }
      return jsonResponse(current);
    }));
    const user = userEvent.setup();
    const { client } = renderSettings();
    await openEditor(user, MAX_FILE_SIZE);
    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '8192');

    current = updatedSettings('rev-43');
    const project = settingsBody(current)['project'] as Record<string, unknown>;
    (project['config'] as Record<string, unknown>)['max_file_size'] = 4096;
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(within(row(MAX_FILE_SIZE)).getByText('4,096')).toBeTruthy());

    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect((proposal(MAX_FILE_SIZE) as HTMLInputElement).value).toBe('4096');

    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Project settings saved');
    expect(patches).toEqual([expect.objectContaining({ expected_revision_id: 'rev-43' })]);
  });

  it('locks both configuration_batch scopes when the effect is withdrawn, and says why', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isSettingsRoute(String(input)))
          calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        return jsonResponse(settingsWithout('configuration_batch'));
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(MAX_FILE_SIZE)).dataset['write']).toBe('locked');
    expect(row(WATCHER_DEBOUNCE).dataset['write']).toBe('locked');
    // The worker resource keeps its distinct ProfileSessions authority.
    expect(row(WORKERS).dataset['write']).toBe('writable');

    const panel = await openEditor(user, MAX_FILE_SIZE);
    expect(within(panel).getByText(/cannot change project settings\. Ask an administrator/)).toBeTruthy();
    expect(panel.querySelector('[data-settings-gate="unauthorized"]')).toBeTruthy();
    expect(screen.queryByLabelText(`Edit ${MAX_FILE_SIZE}`)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(calls).toEqual(['GET /api/settings']);
  });

  it('reports a withdrawn authority as unavailable rather than a failed write', async () => {
    const patchKeys: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/settings' && method === 'GET') return jsonResponse(settings());
        if (url === '/api/settings/project' && method === 'PATCH') {
          const body = JSON.parse(String(init?.body)) as { idempotency_key: string };
          patchKeys.push(body.idempotency_key);
          return jsonResponse(
            {
              code: 'configuration_authority_unavailable',
              detail: 'configuration authority is unavailable',
            },
            503,
          );
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.type(input, '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('Nothing was applied: configuration authority is unavailable.'),
    ).toBeTruthy();
    expect(saveReadout()).toBe('unavailable');
    expect(screen.getByRole('button', { name: 'Retry project settings' })).toBeTruthy();
    expect(screen.queryByText('Project settings saved')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry project settings' }));
    await waitFor(() => expect(patchKeys).toHaveLength(2));
    expect(patchKeys[1]).toBe(patchKeys[0]);
  });

  it('shows client validation live and never sends an invalid patch', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isSettingsRoute(String(input)))
          calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        return jsonResponse(settings());
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const maxFileSize = proposal(MAX_FILE_SIZE);
    await user.clear(maxFileSize);
    await user.type(maxFileSize, '0');

    expect(screen.getAllByText('max_file_size must be at least 1 byte').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-settings-validation]')?.getAttribute('data-settings-validation')).toBe('invalid');
    expect(maxFileSize.getAttribute('aria-invalid')).toBe('true');
    const maxFileSizeError = maxFileSize.getAttribute('aria-describedby');
    expect(maxFileSizeError).not.toBeNull();
    expect(document.getElementById(maxFileSizeError ?? '')?.textContent).toBe(
      'max_file_size must be at least 1 byte',
    );
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    expect(calls).toEqual(['GET /api/settings']);
  });

  it('surfaces structured server validation errors for a user patch', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (isSettingsRoute(url)) calls.push({ url, method, body });
        if (url === '/api/settings' && method === 'GET') {
          return jsonResponse(settings());
        }
        if (url === '/api/settings/user' && method === 'PATCH') {
          return jsonResponse(
            {
              detail: 'settings validation failed',
              validation_errors: [
                {
                  field: 'watcher_debounce',
                  message: 'watcher debounce is denied by the active profile policy',
                },
              ],
            },
            400,
          );
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, WATCHER_DEBOUNCE);
    const debounce = proposal(WATCHER_DEBOUNCE);
    await user.clear(debounce);
    await user.type(debounce, '15s');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      (await screen.findAllByText('watcher debounce is denied by the active profile policy')).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/The daemon rejected this user settings change/)).toBeTruthy();
    expect(saveReadout()).toBe('rejected');
    expect(debounce.getAttribute('aria-invalid')).toBe('true');
    const debounceError = debounce.getAttribute('aria-describedby');
    expect(debounceError).not.toBeNull();
    expect(document.getElementById(debounceError ?? '')?.textContent).toBe(
      'watcher debounce is denied by the active profile policy',
    );
    // The draft remains editable after server validation.
    expect(document.querySelector('[data-settings-save]')).toBeNull();
    expect(calls).toEqual([
      { method: 'GET', url: '/api/settings', body: null },
      { method: 'GET', url: '/api/settings', body: null },
      {
        method: 'PATCH',
        url: '/api/settings/user',
        body: {
          expected_revision_id: 'user-rev-7',
          idempotency_key: expect.stringMatching(/^idempotency\.dashboard-settings\./),
          watcher_debounce: '15s',
        },
      },
    ]);
  });

  it('keeps a conflict visible after the editor closes until current values are loaded', async () => {
    let getCount = 0;
    let authorityWithdrawn = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/settings' && method === 'GET') {
          getCount += 1;
          if (getCount === 1) return jsonResponse(settings());
          const current = updatedSettings('rev-43');
          return jsonResponse(
            authorityWithdrawn ? withoutAction(current, 'configuration_batch') : current,
          );
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    const { client } = renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.type(input, '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/Settings changed since you loaded them/);

    // Closing the editor does not hide the conflict from the inspector.
    row(MAX_FILE_SIZE).focus();
    await user.keyboard('{Escape}');
    expect(document.querySelector('[data-settings-editor]')).toBeNull();
    expect(document.querySelector('[data-settings-save-status="conflicted"]')?.textContent).toContain(
      'conflict',
    );

    // The authority may become read-only while the conflict is held. The only
    // available resolution is to load its current values.
    authorityWithdrawn = true;
    await act(() => client.invalidateQueries({ queryKey: ['settings'] }));
    await waitFor(() => expect(row(MAX_FILE_SIZE).dataset['write']).toBe('locked'));
    const locked = await openEditor(user, MAX_FILE_SIZE);
    expect(locked.querySelector('[data-settings-gate="unauthorized"]')).toBeTruthy();
    await user.click(within(locked).getByRole('button', { name: 'Load current values' }));
    expect(document.querySelector('[data-settings-save-status]')).toBeNull();
  });

  it('lets a fresh proposal take over from the last receipt', async () => {
    let applied = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/settings' && method === 'GET') {
          return jsonResponse(applied ? updatedSettings('rev-43') : settings());
        }
        if (url === '/api/settings/project' && method === 'PATCH') {
          applied = true;
          return jsonResponse(projectPatchResponse(updatedSettings('rev-43')));
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.type(input, '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Project settings saved')).toBeTruthy();
    await waitFor(() => expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('unserved'));

    await user.clear(proposal(MAX_FILE_SIZE));
    await user.type(proposal(MAX_FILE_SIZE), '4096');
    expect(screen.queryByText('Project settings saved')).toBeNull();
    expect(saveReadout()).toBe('unsaved');
    expect(row(MAX_FILE_SIZE).dataset['provenance']).toBe('edited');
  });

  it('keeps the pending save visible and prevents edits until it settles', async () => {
    let releasePatch: (() => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/settings' && method === 'GET') return jsonResponse(settings());
        if (url === '/api/settings/project' && method === 'PATCH') {
          await new Promise<void>((resolve) => {
            releasePatch = resolve;
          });
          return jsonResponse(
            { code: 'configuration_authority_unavailable', detail: 'configuration authority is unavailable' },
            503,
          );
        }
        throw new Error(`unexpected request ${method} ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    await openEditor(user, MAX_FILE_SIZE);
    const input = proposal(MAX_FILE_SIZE);
    await user.clear(input);
    await user.type(input, '2097152');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveReadout()).toBe('saving'));

    // Neither the close control, Escape, nor selecting another row may take
    // the panel away while the write is out.
    expect(screen.getByRole('button', { name: 'Close editor' }).hasAttribute('disabled')).toBe(true);
    await user.keyboard('{Escape}');
    await user.click(row(TELEMETRY_TIMINGS));
    expect(document.querySelector(`[data-settings-editor="${MAX_FILE_SIZE}"]`)).toBeTruthy();
    expect(row(TELEMETRY_TIMINGS).getAttribute('aria-selected')).toBe('false');

    act(() => releasePatch?.());
    expect(
      await screen.findByText('Nothing was applied: configuration authority is unavailable.'),
    ).toBeTruthy();
    expect(saveReadout()).toBe('unavailable');
  });

  it('states a key without a write path as read-only rather than locked or denied', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow('storage.store_root')).dataset['write']).toBe('no_write_path');
    const panel = await openEditor(user, 'storage.store_root');
    expect(panel.querySelector('[data-settings-gate="no_write_path"]')).toBeTruthy();
    expect(within(panel).getByText(/not editable here/i)).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(panel).queryByRole('textbox')).toBeNull();
  });

  it('opens the editor from the keyboard and closes it with Escape', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    const first = await findRow('project.config.context_scout');
    act(() => first.focus());
    await user.keyboard('{ArrowDown}');
    const second = document.activeElement as HTMLElement;
    expect(second.getAttribute('role')).toBe('row');
    expect(second.dataset['key']).not.toBe('project.config.context_scout');
    await user.keyboard('{Enter}');
    const key = second.dataset['key'] ?? '';
    expect(document.querySelector(`[data-settings-editor="${key}"]`)).toBeTruthy();
    expect(second.getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{Escape}');
    expect(document.querySelector('[data-settings-editor]')).toBeNull();
    expect(document.activeElement).toBe(row(key));
  });

  it('filters rows by key or value and states a no-match rather than an empty table', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    await findRow(MAX_FILE_SIZE);
    const rowKeys = () =>
      [...document.querySelectorAll('[role="row"][data-key]')].map((element) => element.getAttribute('data-key'));
    const sections = () =>
      [...document.querySelectorAll<HTMLElement>('[role="rowgroup"][data-section]')].map((group) => [
        group.dataset['section'],
        [...group.querySelectorAll('[role="row"][data-key]')].map((element) => element.getAttribute('data-key')),
      ]);
    expect(sections()).toEqual(FIXTURE_SETTINGS);
    const total = FIXTURE_SETTINGS.flatMap(([, keys]) => keys).length;
    expect(screen.getByText(`${total} settings`)).toBeTruthy();

    const filter = screen.getByLabelText('Filter configuration');
    await user.type(filter, 'timings');
    expect(rowKeys()).toEqual([TELEMETRY_TIMINGS]);
    expect(screen.getByText(`1 of ${total} settings`)).toBeTruthy();

    await user.clear(filter);
    await user.type(filter, 'codex_app_server');
    expect(rowKeys()).toEqual(['automation.backend']);

    await user.clear(filter);
    await user.type(filter, 'zzzz-no-such-key');
    expect(screen.getByText('no key or value matches "zzzz-no-such-key"')).toBeTruthy();
    expect(document.querySelector('[role="grid"]')).toBeNull();
  });
});

/**
 * Project and ordinary user writes route through the selected project's
 * gateway. The ProfileSessions worker selection is profile-global and must
 * remain governed by its own advertised operation.
 */
describe('Settings scope authority', () => {
  afterEach(() => useScope.getState().selectAllProjects());

  it('keeps the profile worker key writable in a selected non-active project', async () => {
    useScope.setState({
      scope: {
        kind: 'project',
        projectId: 'proj_other',
        label: 'Other project',
        activation: 'selected',
      },
    });
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isSettingsRoute(String(input)))
          calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        return jsonResponse(settings());
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(MAX_FILE_SIZE)).dataset['write']).toBe('locked');
    expect(row(WATCHER_DEBOUNCE).dataset['write']).toBe('locked');
    expect(row(WORKERS).dataset['write']).toBe('writable');
    expect(document.querySelector('[data-settings-scope="read_only"]')).toBeTruthy();

    const panel = await openEditor(user, MAX_FILE_SIZE);
    const gate = panel.querySelector('[data-settings-gate="read_only"]');
    expect(gate?.textContent).toContain('is not the active project');
    expect(gate?.textContent).toContain('Switch scope to the active project');
    // The permission accusation is the wrong one here and must be absent.
    expect(gate?.textContent).not.toMatch(/not authorized/i);

    // The read is legitimate in any scope; nothing else went out.
    expect(calls.filter((call) => !call.startsWith('GET '))).toEqual([]);
  });

  it('keeps the permission accusation for a scope the daemon does not advertise', async () => {
    useScope.setState({
      scope: {
        kind: 'project',
        projectId: 'proj_active',
        label: 'Active project',
        activation: 'active',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settingsWithout('configuration_batch'))));
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(WATCHER_DEBOUNCE)).dataset['write']).toBe('locked');
    expect(row(WORKERS).dataset['write']).toBe('writable');
    const panel = await openEditor(user, WATCHER_DEBOUNCE);
    expect(panel.querySelector('[data-settings-gate="unauthorized"]')?.textContent).toContain(
      'cannot change',
    );
  });

  it('does not claim a refusal while the scope activation is unresolved', async () => {
    useScope.setState({
      scope: {
        kind: 'project',
        projectId: 'proj_link',
        label: 'Linked project',
        activation: 'unresolved',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(MAX_FILE_SIZE)).dataset['write']).toBe('locked');
    const panel = await openEditor(user, MAX_FILE_SIZE);
    const gate = panel.querySelector('[data-settings-gate="unknown"]');
    expect(gate?.textContent).toContain('not known yet');
    expect(gate?.textContent).not.toMatch(/not authorized|read-only project/i);
    expect(document.querySelector('[data-settings-scope="unknown"]')).toBeTruthy();
  });

  it('names the write target in the active project and the profile for the worker key', async () => {
    useScope.setState({
      scope: {
        kind: 'project',
        projectId: 'proj_active',
        label: 'Active project',
        activation: 'active',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    let panel = await openEditor(user, MAX_FILE_SIZE);
    expect(within(panel).getByText('applies to Active project')).toBeTruthy();
    panel = await openEditor(user, WORKERS);
    expect(within(panel).getByText('applies to your TraceDecay profile')).toBeTruthy();
  });

  /**
   * Project and ordinary user settings take their target from the reconciled
   * scope, so a deep link cannot choose their write target.
   */
  it('names the registry label once the scope is reconciled', async () => {
    useScope.getState().selectProject('proj_active', 'Scratch sandbox', 'unresolved');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(MAX_FILE_SIZE)).dataset['write']).toBe('locked');

    act(() =>
      useScope.getState().reconcileScope({
        state: 'measured',
        label: 'Production',
        isActive: true,
      }),
    );

    await waitFor(() => expect(row(MAX_FILE_SIZE).dataset['write']).toBe('writable'));
    const panel = await openEditor(user, MAX_FILE_SIZE);
    expect(within(panel).getByText('applies to Production')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Scratch sandbox');
  });

  it('locks the worker key only when its ProfileSessions action is absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(settingsWithout('profile_code_index_worker_selection'))),
    );
    const user = userEvent.setup();
    renderSettings();

    expect((await findRow(WORKERS)).dataset['write']).toBe('locked');
    expect(row(MAX_FILE_SIZE).dataset['write']).toBe('writable');
    expect(row(WATCHER_DEBOUNCE).dataset['write']).toBe('writable');
    const panel = await openEditor(user, WORKERS);
    expect(
      within(panel).getByText(/cannot change code-index worker settings\. Ask an administrator/),
    ).toBeTruthy();
  });
});

describe('Settings response authority', () => {
  it('classifies a malformed refresh payload as a settings contract violation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([])));

    const result = await applySettingsMutation({
      writability: ACTIVE_SCOPE,
      scope: 'project',
      expectedRevisionId: 'rev-42',
      idempotencyKey: 'settings-idempotency-fixture',
      readUrl: '/api/settings',
      patchUrl: '/api/settings/project',
      patch: { max_file_size: 2_097_152 },
    });

    expect(result).toEqual({
      outcome: 'protocol_error',
      authority: 'GET /api/settings',
      detail:
        'GET /api/settings violated the settings contract: expected an envelope carrying a payload.',
    });
  });

  it('classifies an incomplete refresh payload as a settings contract violation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ payload: {} })));

    const result = await applySettingsMutation({
      writability: ACTIVE_SCOPE,
      scope: 'project',
      expectedRevisionId: 'rev-42',
      idempotencyKey: 'settings-idempotency-fixture',
      readUrl: '/api/settings',
      patchUrl: '/api/settings/project',
      patch: { max_file_size: 2_097_152 },
    });

    expect(result).toEqual({
      outcome: 'protocol_error',
      authority: 'GET /api/settings',
      detail:
        'GET /api/settings violated the settings contract: the response omitted editable values or revision identity.',
    });
  });

  it('classifies a malformed update payload as a settings contract violation', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(settings()))
        .mockResolvedValueOnce(jsonResponse([])),
    );

    const result = await applySettingsMutation({
      writability: ACTIVE_SCOPE,
      scope: 'project',
      expectedRevisionId: 'rev-42',
      idempotencyKey: 'settings-idempotency-fixture',
      readUrl: '/api/settings',
      patchUrl: '/api/settings/project',
      patch: { max_file_size: 2_097_152 },
    });

    expect(result).toEqual({
      outcome: 'protocol_error',
      authority: 'PATCH /api/settings/project',
      detail:
        'PATCH /api/settings/project violated the settings contract: the response omitted the canonical application effect receipt or current settings.',
    });
  });

  it('names the update authority when required editable fields are omitted', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(settings()))
        .mockResolvedValueOnce(jsonResponse({ payload: {} })),
    );

    const result = await applySettingsMutation({
      writability: ACTIVE_SCOPE,
      scope: 'user',
      expectedRevisionId: 'user-rev-7',
      idempotencyKey: 'settings-idempotency-fixture',
      readUrl: '/api/settings',
      patchUrl: '/api/settings/user',
      patch: { watcher_debounce: '15s' },
    });

    expect(result).toEqual({
      outcome: 'protocol_error',
      authority: 'PATCH /api/settings/user',
      detail:
        'PATCH /api/settings/user violated the settings contract: the response omitted editable values or revision identity.',
    });
  });

  it('names the read authority when the daemon returns non-JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json')));

    const result = await applySettingsMutation({
      writability: ACTIVE_SCOPE,
      scope: 'project',
      expectedRevisionId: 'rev-42',
      idempotencyKey: 'settings-idempotency-fixture',
      readUrl: '/api/settings',
      patchUrl: '/api/settings/project',
      patch: { max_file_size: 2_097_152 },
    });

    expect(result).toEqual({
      outcome: 'protocol_error',
      authority: 'GET /api/settings',
      detail: 'GET /api/settings violated the settings contract: expected JSON.',
    });
  });

  it('withdraws editing when the read names no revision, and says so on the row', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // A revision the contract admits as a string but that names no
        // revision, so the editor has nothing to compare and set against.
        const envelope = settings();
        const project = settingsBody(envelope)['project'] as Record<string, unknown>;
        project['configuration_revision_id'] = '';
        return jsonResponse(envelope);
      }),
    );
    const user = userEvent.setup();
    renderSettings();

    expect(saveReadout()).toBeUndefined();
    await findRow(MAX_FILE_SIZE);
    expect(saveReadout()).toBe('unavailable');
    // Every bound key is locked, by the read rather than by a scope gate; an
    // unbound key still has no write path.
    expect(row(MAX_FILE_SIZE).dataset['write']).toBe('locked');
    expect(row(WORKERS).dataset['write']).toBe('locked');
    expect(row('storage.store_root').dataset['write']).toBe('no_write_path');
    const panel = await openEditor(user, MAX_FILE_SIZE);
    expect(panel.querySelector('[data-settings-gate="editor_unavailable"]')?.textContent).toContain(
      'Current settings are unavailable, so editing is paused. Reload settings before trying again.',
    );
    expect(screen.queryByLabelText(`Edit ${MAX_FILE_SIZE}`)).toBeNull();
    // The inspector prints the empty revision as a stated absence.
    expect(screen.getAllByText('not stated').length).toBeGreaterThan(0);
  });

  it('refuses a response that omits a field the settings contract requires', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const envelope = settings();
        const project = settingsBody(envelope)['project'] as Record<string, unknown>;
        delete project['configuration_revision_id'];
        return jsonResponse(envelope);
      }),
    );

    renderSettings();

    // A payload that does not satisfy the generated contract is an unsupported
    // schema, not settings to render with one group quietly missing.
    expect(await screen.findByText('Unsupported schema')).toBeTruthy();
  });

  it('renders automation source failure without presenting a global fallback as effective', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const envelope = settings();
        settingsBody(envelope)['automation'] = {
          config_endpoint: '/api/plugins/holographic/curation/config',
          availability: {
            available: false,
            reason: 'project automation configuration could not be read',
            required_authority: 'project automation configuration',
          },
          source_coverage: {
            global: 'available',
            project: 'error',
            effective: 'unavailable',
          },
        };
        return jsonResponse(envelope);
      }),
    );

    renderSettings();

    expect(await screen.findByText('Automation configuration unavailable')).toBeTruthy();
    expect(screen.getByText('project automation configuration could not be read')).toBeTruthy();
    expect(screen.queryByText('Effective automation config, merged daemon-side')).toBeNull();
  });
});

/**
 * The section rail's jump, against ids this dashboard does not choose.
 *
 * `buildSettingsModel` takes a section's id straight from the payload's
 * top-level key, including keys no `GROUP_META` entry names, which is
 * deliberate, so a group the daemon starts reporting appears rather than
 * vanishes. Those keys reached a `[data-section="${id}"]` selector, so one
 * double quote closed the attribute early and `querySelector` threw
 * `SyntaxError` from inside a click handler: the index stopped navigating, with
 * nothing on screen to say why.
 */
describe('Settings section navigation', () => {
  const AWKWARD = ['odd"group', 'back\\slash', 'has space', "single'quote", '#hash.dot'];

  function sectionsFixture(ids: readonly string[]): HTMLDivElement {
    const container = document.createElement('div');
    for (const id of ids) {
      const section = document.createElement('section');
      section.dataset['section'] = id;
      container.append(section);
    }
    return container;
  }

  it('resolves a section id that no selector could carry unescaped', () => {
    const container = sectionsFixture(AWKWARD);

    for (const id of AWKWARD) {
      const found = findConfigSection(container, id);
      expect(found, `no section resolved for ${id}`).toBeDefined();
      expect(found?.dataset['section']).toBe(id);
    }
  });

  it('resolves nothing for an id no section carries, rather than the first one', () => {
    expect(findConfigSection(sectionsFixture(AWKWARD), 'odd"group')?.dataset['section']).toBe(
      'odd"group',
    );
    expect(findConfigSection(sectionsFixture(AWKWARD), 'absent')).toBeUndefined();
    // Not a prefix or substring match either: `project` must not answer for
    // `project.sync`.
    expect(findConfigSection(sectionsFixture(['project']), 'project.sync')).toBeUndefined();
  });

  it('jumps to the section the rail names and marks the inspected row\'s section', async () => {
    const user = userEvent.setup();
    const scrollTo = vi.fn();
    vi.spyOn(Element.prototype, 'scrollTo').mockImplementation(scrollTo);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));

    renderSettings();
    const navigation = await screen.findByRole('navigation', { name: 'Configuration groups' });
    await findRow(MAX_FILE_SIZE);

    await user.click(within(navigation).getByRole('button', { name: /Storage/ }));
    // Called rather than skipped: `jumpTo` returns without scrolling when the
    // lookup finds nothing, so this separates "resolved the section" from
    // "silently found nothing".
    expect(scrollTo).toHaveBeenCalledTimes(1);

    fireEvent.pointerEnter(row('storage.store_root'));
    expect(within(navigation).getByRole('button', { name: /Storage/ }).getAttribute('aria-current')).toBe('true');
    expect(within(navigation).getByRole('button', { name: /Project/ }).getAttribute('aria-current')).toBeNull();
  });
});

describe('Settings responsive controls', () => {
  it('keeps configuration group navigation available below desktop widths', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(settings())));

    renderSettings();

    const navigation = await screen.findByRole('navigation', {
      name: 'Configuration groups',
    });
    expect(navigation.className.split(/\s+/)).not.toContain('hidden');
    expect(within(navigation).getByRole('button', { name: /Project/ })).toBeTruthy();
    expect(within(navigation).getByRole('button', { name: /User/ })).toBeTruthy();
    expect(within(navigation).getByRole('button', { name: /Environment/ })).toBeTruthy();
  });
});

function renderSettings() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const rendered = render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
  return { ...rendered, client };
}

/** The envelope `/api/settings` answers with, as the route serves it. */
function settings(): Record<string, unknown> {
  return structuredClone(FIXTURES['/api/settings']) as Record<string, unknown>;
}

/** The settings groups inside an envelope this test is about to edit. */
function settingsBody(envelope: Record<string, unknown>): Record<string, unknown> {
  return envelope['payload'] as Record<string, unknown>;
}

function updatedSettings(revision: string): Record<string, unknown> {
  const value = settings();
  const project = settingsBody(value)['project'] as Record<string, unknown>;
  const config = project['config'] as Record<string, unknown>;
  project['configuration_revision_id'] = revision;
  config['max_file_size'] = 2_097_152;
  return value;
}

function updatedWorkerSettings(revision: string): Record<string, unknown> {
  const value = settings();
  const user = settingsBody(value)['user'] as Record<string, unknown>;
  user['code_index_worker_configuration_revision_id'] = revision;
  user['code_index_workers'] = { mode: 'exact', workers: 4 };
  settingsBody(value)['restart_recommended'] = true;
  return value;
}

/** The same envelope with one write scope withdrawn, as a dashboard without
 * that scope's authority receives it. */
function settingsWithout(operation: string): Record<string, unknown> {
  return withoutAction(settings(), operation);
}

function withoutAction(envelope: Record<string, unknown>, operation: string): Record<string, unknown> {
  envelope['legal_actions'] = (
    envelope['legal_actions'] as Array<{ kind: string; operation: string }>
  ).filter((action) => action.operation !== operation);
  return envelope;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
