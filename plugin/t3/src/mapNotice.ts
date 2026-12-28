import type { Survey } from './schema.ts';

type Unkept = NonNullable<typeof Survey.Type['unkept']>;
type Answer = { readonly ok: true; readonly value: typeof Survey.Type } |
  { readonly ok: false; readonly pluginError?: { readonly reason: string } | { readonly state: 'unavailable' | 'forbidden' } | undefined };
const messages: Record<Unkept | 'refused', string> = {
  refused: 'A newer TraceDecay saved this map. Update TraceDecay to open its streets. The saved map is unchanged.',
  newer: 'A newer TraceDecay saves this project’s maps, so new places are not kept. Update TraceDecay. Saved places are unchanged.',
  storage: 'T3 could not save new places on this map. New buildings can move until it can. Saved buildings stay where they are.',
  damaged: 'The saved map of this project can’t be read, so buildings stand in temporary places. The saved map is unchanged.',
  limit: 'This map is too large to save, so new places are not kept. Saved places are unchanged.',
};

// Every street of a project answers for the same saved maps, whichever panel read it.
const notices = new Map<string, string>();
const listeners = new Set<() => void>();
export const mapNotice = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  get: (scope: string) => notices.get(scope),
};
export const noticeScope = (environmentId: string, projectId: string) => JSON.stringify([environmentId, projectId]);

/** Say it once places are not being kept, and stop once they are. */
export function noteMap(scope: string, answer: Answer) {
  const refused = !answer.ok && answer.pluginError && 'reason' in answer.pluginError && answer.pluginError.reason === 'incompatible';
  const problem = answer.ok ? answer.value.unkept : refused ? 'refused' as const : undefined;
  if (!answer.ok && !problem) return;
  const message = problem && messages[problem];
  if (message === notices.get(scope)) return;
  if (message) notices.set(scope, message);
  else notices.delete(scope);
  for (const listener of listeners) listener();
}
