import type { FeatureClient, FeatureReadScope } from '@t3tools/plugin-api/feature-client';
import type { BranchTip, WorktreeListing, WorktreeSearch } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { readRepositories } from './codeQueryDefinition.ts';
import { identity, projectRepositories, projectWorktrees } from './schema.ts';
import { bindWorldReaders, type WorldReaders } from './worldReaders.ts';

type Repository = typeof projectRepositories.output.Type.repositories[number];

export interface RepositoryChoice {
  readonly offered: readonly Repository[];
  /** An ID from the latest listing. Absent means the owner's default checkout. */
  readonly selected?: string;
  /** Set while `selected` is a linked worktree. The project reads it, even for a thread. */
  readonly worktree?: { readonly id: string; readonly label: string };
  /** T3 stopped listing the selected checkout and the world returned to the default one. */
  readonly withdrawn: false | 'repository' | 'worktree';
}

// Only an ID carries a choice. A repository that replaces one of the same name is a new
// choice, and a single remaining repository is never selected on the user's behalf.
function listed(state: RepositoryChoice, offered: readonly Repository[]): RepositoryChoice {
  const { selected, worktree } = state;
  if (worktree) return { ...state, offered };
  if (selected !== undefined && offered.some(row => row.id === selected)) return { offered, selected, withdrawn: false };
  return { offered, withdrawn: selected === undefined ? state.withdrawn : 'repository' };
}

function chosen(state: RepositoryChoice, id: string | undefined): RepositoryChoice {
  const { offered } = state;
  if (id === undefined) return { offered, withdrawn: false };
  return offered.some(row => row.id === id) ? { offered, selected: id, withdrawn: false } : { offered, withdrawn: 'repository' };
}

const abandoned = ({ offered }: RepositoryChoice): RepositoryChoice => ({ offered, withdrawn: 'worktree' });
const denied = (result: { ok: boolean; code?: string }) =>
  !result.ok && (result.code === 'forbidden' || result.code === 'invalid-scope');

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

/** `chosenBefore` is the choice made in this place for its last thread. T3 checks it again for this one on every read. */
export function createRepositorySelection(client: FeatureClient, scope: FeatureReadScope, now: () => number = Date.now,
  chosenBefore: RepositoryChoice = { offered: [], withdrawn: false }) {
  let state = chosenBefore;
  let listing: AbortController | undefined;
  let listedAt = -Infinity;
  const thread = 'threadId' in scope;
  const { environmentId, projectId } = scope;
  const project = { type: 'project', environmentId, projectId } as const;
  let activeReaders: WorldReaders | undefined;
  const listeners = new Set<() => void>();
  function update(next: RepositoryChoice) {
    if (next.selected !== state.selected) activeReaders = undefined;
    state = next;
    for (const listener of listeners) listener();
  }

  async function list(controller: AbortController) {
    try {
      const { signal } = controller;
      if (state.worktree) {
        const result = await client.invoke(identity, projectWorktrees, {}, { scope: project, signal, deadlineMs: 20000 });
        if (listing !== controller || signal.aborted || !state.worktree) return;
        const { id } = state.worktree;
        // An incomplete or failed list says nothing about what it leaves out.
        if (denied(result) || (result.ok && (result.value.state !== 'listed' ||
            (!result.value.incomplete && !result.value.worktrees.some(row => row.id === id))))) update(abandoned(state));
        return;
      }
      const options = { scope, signal, deadlineMs: 20000 };
      const result = thread
        ? await client.invoke(identity, readRepositories, {}, options)
        : await client.invoke(identity, projectRepositories, {}, options);
      if (listing !== controller || controller.signal.aborted) return;
      if (result.ok) {
        const { repositories = [], partial } = result.value;
        // A partial host response cannot prove a selection was withdrawn.
        if (partial && state.selected && !repositories.some(row => row.id === state.selected)) return;
        update(listed(state, repositories));
      }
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

  function close() {
    activeReaders = undefined;
    const pending = listing;
    listing = undefined;
    listedAt = -Infinity;
    pending?.abort();
  }

  function revoke() {
    close();
    update(listed(state.worktree ? abandoned(state) : state, []));
  }

  /** A thread has no worktree read of its own, so its project lists them. T3 can need 20 seconds for a large repository. */
  async function readWorktrees(repository: string, signal: AbortSignal): Promise<WorktreeListing> {
    const result = await client.invoke(identity, projectWorktrees, { repository }, { scope: project, signal, deadlineMs: 30000 });
    signal.throwIfAborted();
    if (result.ok) return result.value;
    if (denied(result)) return { state: 'denied' };
    throw new Error('Linked worktrees unavailable', { cause: result });
  }

  /** Only a survey read through T3's ID proves which landing a listed worktree is. */
  async function findWorktree(tip: BranchTip, signal: AbortSignal): Promise<WorktreeSearch> {
    const result = await client.invoke(identity, projectWorktrees, {}, { scope: project, signal, deadlineMs: 20000 });
    signal.throwIfAborted();
    if (!result.ok) return { state: denied(result) ? 'missing' : 'unknown' };
    if (result.value.state === 'unsupported') return { state: 'unsupported' };
    let unknown = result.value.incomplete;
    for (const { id, name, branch } of result.value.worktrees) {
      if (name !== tip.worktree || branch !== tip.name) continue;
      const survey = await bindWorldReaders(client, project, { worktree: id })
        .readMap({ directory: '', offset: 0, branches: false }, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!survey) unknown = true;
      else if (survey.checkoutId === tip.checkoutId) return { state: 'found', enter() {
        close();
        update({ offered: state.offered, selected: id, worktree: { id, label: [name, branch].filter(Boolean).join(' · ') },
          withdrawn: false });
      } };
    }
    return { state: unknown ? 'unknown' : 'missing' };
  }

  return {
    close, revoke, readWorktrees, findWorktree,
    isCurrent: (readers: WorldReaders) => activeReaders === readers,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    choose(id: string | undefined) {
      const next = chosen(state, id);
      if (!thread && next.selected !== state.selected) close();
      update(next);
    },
    /** Readers for one choice. T3 checks the ID on every read. */
    readers(repository: string | undefined): WorldReaders {
      if (repository === state.selected && activeReaders) return activeReaders;
      const current = () => activeReaders === readers;
      const worktree = state.worktree?.id === repository ? state.worktree : undefined;
      const bound = bindWorldReaders(client, worktree ? project : scope,
        worktree ? { worktree: worktree.id } : repository === undefined ? undefined : { repository }, () => {
        if ((!thread || worktree) && current() && (repository !== undefined || listing || state.offered.length)) revoke();
      });
      const abandon = () => new DOMException('The repository choice changed.', 'AbortError');
      const refused = (signal: AbortSignal) => {
        if (repository !== undefined && !signal.aborted) refresh(thread ? refusalListingInterval : 0);
      };
      async function settle<A>(read: () => Promise<A>, signal: AbortSignal, accept: (value: A) => void) {
        if (!current()) throw abandon();
        const reply = await read().then(value => ({ value }), (error: unknown) => ({ error }));
        if (!current()) throw abandon();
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
          if (!current()) return { state: 'unavailable' };
          const value = await bound.readPlaces(query, signal).catch((error: unknown) => {
            if (current()) throw error;
            return { state: 'unavailable' } as const;
          });
          if (!current()) return { state: 'unavailable' };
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
