/** Whether the selected project is the one the daemon is serving. */
export type ProjectActivation = 'active' | 'selected' | 'unresolved' | 'absent';

/** Dashboard-wide scope: the all-projects aggregate or one selected project. */
export type DashboardScope =
  | { kind: 'all' }
  | {
      kind: 'project';
      projectId: string;
      label: string;
      activation: ProjectActivation;
    };

/** Cache-key token for the current scope. Activation is deliberately absent:
 * it says what the gateway will do with a write, not which project's rows come
 * back, so folding it in here would discard every cached read the moment the
 * registry resolved. */
export function scopeKey(
  scope: { kind: 'all' } | { kind: 'project'; projectId: string },
): string {
  return scope.kind === 'project' ? `project:${scope.projectId}` : 'all';
}
