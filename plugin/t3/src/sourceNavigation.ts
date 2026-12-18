import type { WorkspaceActionResult } from '@t3tools/plugin-api/ui';

// Optional until the host advertises checkout-bound workspace source navigation.
export type SourceActions = {
  readonly openSource?: (source: {
    kind: 'workspace'; environmentId: string; projectId: string; threadId: string; checkoutDigest: string;
    path: string; line?: number; sha256?: string;
  }) => Promise<WorkspaceActionResult | { status: 'refused'; reason: 'source-changed' }>;
};

type NavigationResult = WorkspaceActionResult | { status: 'refused'; reason: 'source-changed' };

// Older hosts return an immediate outcome for every workspace action.
export function navigationResult(action: NavigationResult | { status: 'pending'; result: Promise<NavigationResult> }) {
  return action.status === 'pending' ? action.result : action;
}
