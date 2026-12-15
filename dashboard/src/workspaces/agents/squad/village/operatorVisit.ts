import type { Actor, OperatorVisit } from '../model.ts';
import { validPath } from './worldmap.ts';
import type { OperatorAction } from './operator.ts';

export const operatorLabels: Record<OperatorAction, string> = {
  focused: 'You’re here',
  composing: '✎ You’re composing',
  sent: 'You sent a message',
  subagent: 'You’re visiting a subagent',
  pr: 'You’re reviewing a pull request',
  issue: 'You’re reading an issue',
  file: 'You’re reading a file',
  diff: 'You’re comparing changes',
  terminal: 'You’re at the terminal',
  preview: 'You’re viewing a preview',
  history: 'You’re reading history',
  request: 'You’re reviewing a request',
  approved: 'You approved a request',
  repository: 'You’re exploring the repository',
  plan: 'You’re reading a plan',
  device: 'You’re using a device',
};

function isAction(value: unknown): value is OperatorAction {
  return typeof value === 'string' && Object.hasOwn(operatorLabels, value);
}

export function operatorVisit(
  owner: Actor,
  actors: readonly Actor[],
  workspace: { scope: { threadId: string } },
): OperatorVisit | undefined {
  if (!owner.threadId || owner.threadId !== workspace.scope.threadId) return;
  const signal = 'operatorActivity' in workspace ? workspace.operatorActivity : undefined;
  if (!signal || typeof signal !== 'object' || !('kind' in signal) || !isAction(signal.kind)) {
    const state = 'operatorPresence' in workspace && workspace.operatorPresence;
    if (state === 'focused' || state === 'composing') return { actorId: owner.id, state };
    return;
  }

  const state = signal.kind;
  const visit = { actorId: owner.id, state };
  if (state === 'file' && 'path' in signal && typeof signal.path === 'string' &&
      signal.path.length <= 360 && validPath(signal.path))
    return { ...visit, path: signal.path };
  if (state === 'subagent' && 'targetThreadId' in signal && typeof signal.targetThreadId === 'string') {
    const targets = actors.filter(a => a.threadId && a.threadId === signal.targetThreadId && a.id !== owner.id);
    if (targets.length === 1) return { ...visit, targetActorId: targets[0]!.id };
  }
  if ((state === 'pr' || state === 'issue') && 'number' in signal &&
    typeof signal.number === 'number' && Number.isSafeInteger(signal.number) && signal.number > 0) {
    const items = owner.work?.filter(item => item.kind === state &&
      (item.kind === 'pr' && item.linkKey ? item.linkKey.number === signal.number : item.key === '#' + signal.number));
    if (items?.length === 1) return { ...visit, destinationId: items[0]!.id };
  }
  return visit;
}
