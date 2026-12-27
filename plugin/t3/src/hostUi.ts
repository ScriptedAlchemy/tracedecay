import { NavigationRefusal } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import * as T3 from '@t3tools/plugin-api/ui';
import type { WorkspaceActionResult, WorkspacePanelProps } from '@t3tools/plugin-api/ui';

type OpenSource = NonNullable<WorkspacePanelProps['actions']['openSource']>;
export interface HostActions {
  readonly openSource?: OpenSource | undefined;
  readonly openRuntimeRequest: (request: {
    readonly kind: 'runtime-request'; readonly environmentId: string; readonly threadId: string;
    readonly requestId: string; readonly projectId?: string;
  }) => Promise<Awaited<ReturnType<OpenSource>> | WorkspaceActionResult>;
}
// The pinned SDK predates this hook. A host that has it also opens other listed projects' files and requests.
const { usePluginActions } = T3 as { readonly usePluginActions?: () => HostActions | undefined };

/** Undefined on an older host, whose own props reach only the current project. */
export const useHostActions: () => HostActions | undefined = usePluginActions ?? (() => undefined);

// An inactive result can also mean the session disappeared. Only the caller knows if a later choice won.
export function requireOpened(result: Awaited<ReturnType<OpenSource>> | WorkspaceActionResult) {
  if (result.status === 'refused') throw new NavigationRefusal(result.reason);
  if (result.status !== 'completed') throw new NavigationRefusal('failed');
  return result;
}
