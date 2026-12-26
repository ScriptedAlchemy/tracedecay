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

/** T3 answers `inactive` when a later call or a closed page overtakes an open. The user moved on, so nothing failed. */
export const overtaken = (result: { readonly status: string; readonly reason?: string }) =>
  result.status === 'refused' && result.reason === 'inactive';
