import { NavigationRefusal } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { WorkspaceActionResult, WorkspaceSourceResult } from '@t3tools/plugin-api/ui';

// An inactive result can also mean the session disappeared. Only the caller knows if a later choice won.
export function requireOpened(result: WorkspaceSourceResult | WorkspaceActionResult) {
  if (result.status === 'refused') throw new NavigationRefusal(result.reason);
  if (result.status !== 'completed') throw new NavigationRefusal('failed');
  return result;
}
