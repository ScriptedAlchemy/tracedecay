import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const presenceScope = Object.freeze({
  environmentId: 'presence-environment',
  projectId: 'presence-project',
  threadId: 'presence-thread-31',
});

export const harborScope = Object.freeze({
  ...presenceScope,
  projectId: 'harbor-project',
});

export async function presenceRemote() {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  if (store) {
    const selectionText = await readFile(join(store, 'selection.json'), 'utf8');
    const selection = JSON.parse(selectionText);
    const plugins = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins;
    const plugin = plugins.find(row => row.enabled && row.release.pluginId === 'tracedecay/workspace');
    if (!plugin) throw new Error('The installed store does not contain tracedecay/workspace.');
    return dirname(join(store, '..', 'public', plugin.release.artifacts.web.entry));
  }
  const remote = process.env.TRACEDECAY_WEB_DIST ?? resolve(import.meta.dirname, '../dist/web');
  return existsSync(join(remote, 'mf-manifest.json')) ? remote : undefined;
}

export function presenceRoster() {
  const actors = Array.from({ length: 32 }, (_, number) => {
    const threadId = `presence-thread-${number}`;
    return {
      type: 'thread', threadId, revision: '1', watermark: 1, gaps: [], operations: [], requests: [],
      actors: [{
        id: JSON.stringify(['thread', threadId]), name: `Orchard resident ${number}`, provider: 'codex',
        parentId: null, link: 'root', status: number === 0 ? 'running' : 'idle', startedAt: null, endedAt: null,
        // The map homes the residents of the checkout of the thread in hand, which is the last one's.
        checkout: { id: `checkout-${number || 31}`, name: `Checkout ${number || 31}`, branch: 'main' },
        files: [{
          id: `file-${number}`, kind: 'file_change', path: `src/${number}.ts`, status: 'completed',
          checkoutId: null, at: `2026-12-13T06:00:${String(number).padStart(2, '0')}.000Z`,
        }],
      }],
    };
  });
  const harborThreads = [{
    ...actors[31],
    actors: [{ ...actors[31].actors[0], name: 'Harbor resident' }],
  }];
  return { first: presenceScope, harbor: harborScope, actors, harborThreads };
}

export function installPresencePage(page) {
  return page.evaluate(roster => {
    window.presenceRoster = roster;
    const { first, harbor } = roster;
    const subscribers = new Set();
    const activity = {
      subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
      },
    };
    const actions = { openRuntimeRequest: async () => ({ status: 'refused', reason: 'unavailable' }) };
    window.presenceState = 'complete';
    window.presenceRevision = 1;
    const client = {
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation, input, options) {
        if (operation.localId !== 'roster' || window.presenceState === 'denied')
          return { ok: false, code: 'forbidden', retryable: false };
        if (window.presenceState === 'updating')
          return { ok: true, value: { revision: window.presenceRevision, state: 'updating', next: null, threads: [] } };
        // The roster saved before T3 archived resident 5.
        if (window.presenceState === 'saved')
          return { ok: true, value: { revision: window.presenceRevision, state: 'updating', next: null,
            threads: roster.actors.filter((_, index) => index !== 5) } };
        if (window.presenceState === 'unchanged' && input.knownRevision === window.presenceRevision)
          return { ok: true, value: { revision: window.presenceRevision, state: 'unchanged', next: null, threads: [] } };
        const threads = options.scope.projectId === harbor.projectId
          ? roster.harborThreads
          : window.presenceState === 'missing'
            ? roster.actors.slice(0, -1)
            : window.presenceState === 'stale'
              ? roster.actors.map((thread, index) => index === 31 ? { ...thread, watermark: undefined } : thread)
              : roster.actors;
        return { ok: true, value: { revision: window.presenceRevision, state: 'ready', next: null, threads } };
      },
    };
    window.presenceShow = (scopes = [first], generation = 'reconnect', hidden = false) =>
      window.mountPresence(client, scopes.map(scope => ({ scope, activity, actions })), generation, hidden);
    window.presenceShowAbsent = (scope = first) =>
      window.mount(client, { scope, activity, actions });
    window.presenceEvidence = (state, sameRevision = false) => {
      window.presenceState = state;
      if (!sameRevision) window.presenceRevision += 1;
      for (const refresh of subscribers) refresh();
    };
  }, presenceRoster());
}
