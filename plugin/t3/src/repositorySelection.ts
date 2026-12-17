import type { FeatureClient, FeatureScope } from '@t3tools/plugin-api/feature-client';
import { readRepositories } from './codeQueryDefinition.ts';
import { identity } from './schema.ts';
import { bindWorldReaders, type WorldReaders } from './worldReaders.ts';

/** A Git repository T3 registered for the mounted thread. The ID is opaque and names no path. */
interface Repository {
  readonly id: string;
  readonly name: string;
}

interface RepositoryChoice {
  readonly offered: readonly Repository[];
  /** An ID from the latest listing. Absent means the thread's own checkout. */
  readonly selected?: string;
  /** T3 stopped listing the selected repository and the world returned to the thread checkout. */
  readonly withdrawn: boolean;
}

export const noRepositories: RepositoryChoice = { offered: [], withdrawn: false };

// Only an ID carries a choice. A repository that replaces one of the same name is a new
// choice, and a single remaining repository is never selected on the user's behalf.
function listed(state: RepositoryChoice, offered: readonly Repository[]): RepositoryChoice {
  const { selected } = state;
  if (selected !== undefined && offered.some(row => row.id === selected)) return { offered, selected, withdrawn: false };
  return { offered, withdrawn: state.withdrawn || selected !== undefined };
}

function chosen(state: RepositoryChoice, id: string | undefined): RepositoryChoice {
  const { offered } = state;
  if (id === undefined) return { offered, withdrawn: false };
  return offered.some(row => row.id === id) ? { offered, selected: id, withdrawn: false } : { offered, withdrawn: true };
}

export const projectFolderLabel = 'Project folder';

export function repositoryLabels(offered: readonly Repository[]): ReadonlyMap<string, string> {
  const reserved = new Set(offered.map(({ name }) => name));
  const used = new Set([projectFolderLabel]);
  const nextSuffix = new Map<string, number>();
  return new Map(offered.map(({ id, name }) => {
    let label = name;
    if (used.has(label)) {
      let suffix = nextSuffix.get(name) ?? 2;
      do { label = `${name} (${suffix++})`; } while (reserved.has(label) || used.has(label));
      nextSuffix.set(name, suffix);
    }
    used.add(label);
    return [id, label];
  }));
}

const rootListingInterval = 30_000;
const refusalListingInterval = 5_000;

/** One thread's explicit choice among the repositories T3 registered for it. */
export function createRepositorySelection(client: FeatureClient, scope: FeatureScope, now: () => number = Date.now) {
  let state = noRepositories;
  let listing: AbortController | undefined;
  let listedAt = -Infinity;
  let lifetime = 0;
  let selection = 0;
  let activeReaders: WorldReaders | undefined;
  const listeners = new Set<() => void>();
  function update(next: RepositoryChoice) {
    if (next.selected !== state.selected) {
      selection++;
      activeReaders = undefined;
    }
    state = next;
    for (const listener of listeners) listener();
  }

  async function list(controller: AbortController) {
    try {
      const result = await client.invoke(identity, readRepositories, {}, { scope, signal: controller.signal, deadlineMs: 20000 });
      if (listing !== controller || controller.signal.aborted) return;
      if (result.ok) update(listed(state, result.value.repositories));
      // A refusal ends the choice. A cancelled or retryable read says nothing about access.
      else if (!result.retryable && result.code !== 'cancelled') update(listed(state, []));
    } finally {
      if (listing === controller) {
        listing = undefined;
        if (!controller.signal.aborted) listedAt = now();
      }
    }
  }

  /** Listing resolves every registered checkout, so reads share one and typing never starts one. */
  function refresh(interval = 0) {
    if (listing || now() - listedAt < interval) return;
    listing = new AbortController();
    // A failed transport leaves the choice as it was. T3 still checks every read.
    void list(listing).catch(() => {});
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    choose(id: string | undefined) { update(chosen(state, id)); },
    close() {
      lifetime++;
      const pending = listing;
      listing = undefined;
      listedAt = -Infinity;
      pending?.abort();
    },
    /** Readers for one choice. T3 checks the ID on every read. */
    readers(repository: string | undefined): WorldReaders {
      if (repository === state.selected && activeReaders) return activeReaders;
      const bound = bindWorldReaders(client, scope, repository);
      const choice = selection;
      const current = (started: number) =>
        started === lifetime && choice === selection && repository === state.selected;
      const abandon = () => new DOMException('The repository choice changed.', 'AbortError');
      const refused = (signal: AbortSignal) => {
        if (repository !== undefined && !signal.aborted) refresh(refusalListingInterval);
      };
      async function settle<A>(read: () => Promise<A>, signal: AbortSignal, accept: (value: A) => void) {
        const started = lifetime;
        if (!current(started)) throw abandon();
        const reply = await read().then(value => ({ value }), (error: unknown) => ({ error }));
        if (!current(started)) throw abandon();
        if ('value' in reply) {
          accept(reply.value);
          return reply.value;
        }
        refused(signal);
        throw reply.error;
      }
      const readers: WorldReaders = {
        readMap(query, signal) {
          return settle(() => bound.readMap(query, signal), signal, value => {
            if (repository === undefined && value.source === 'workspace') refresh(rootListingInterval);
          });
        },
        async readPlaces(query, signal) {
          const started = lifetime;
          if (!current(started)) return { state: 'unavailable' };
          const value = await bound.readPlaces(query, signal);
          if (!current(started)) return { state: 'unavailable' };
          if (value.state === 'unavailable') refused(signal);
          return value;
        },
        readGraph(query, signal) {
          return settle(() => bound.readGraph(query, signal), signal, value => {
            if (value.state === 'unavailable') refused(signal);
          });
        },
      };
      if (repository === state.selected) activeReaders = readers;
      return readers;
    },
  };
}
