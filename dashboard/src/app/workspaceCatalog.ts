import type { RouteChunkLoader } from './RouteChunkBoundary';

/**
 * The dashboard's workspace catalog: the twelve workspaces in their fixed panel
 * order (mockups/ui-concept-v2/NAVIGATION.md "Canonical rail"). It is the one
 * authority for what a workspace is: its route path, rail label, palette task
 * hint and lazy page chunk. A workspace's channel number is part of its
 * identity in this design, the nav rail numbers them, the scope register
 * repeats the active one, every workspace header repeats its own, so the order
 * lives in exactly one place and the router, rail and palette all read it.
 *
 * Importing this module has no side effect: the page chunks are `import()`
 * thunks that run on first navigation, and no router is created here. The
 * shell and the pages can both read it without constructing the router.
 *
 * The rail is one flat register in numeric order with no grouping.
 */
export interface Workspace {
  readonly path: string;
  readonly label: string;
  /** Visible task hint, also searchable from the command palette. */
  readonly taskHint: string;
  /** Each workspace is its own code-split chunk: the shell stays light and a
   * surface loads on first navigation. A surface renders what its contract
   * answered, and never substitutes fixture or browser-owned state for a read
   * that did not land. */
  readonly load: RouteChunkLoader;
}

export const WORKSPACES = [
  {
    path: 'brain',
    label: 'Brain',
    taskHint: 'Project health, scope and relationships',
    load: () =>
      import('../workspaces/brain/BrainPage.tsx').then((m) => ({ default: m.BrainPage })),
  },
  {
    path: 'explorer',
    label: 'Explorer',
    taskHint: 'Search code, sessions and knowledge together',
    load: () =>
      import('../workspaces/explorer/ExplorerPage.tsx').then((m) => ({ default: m.ExplorerPage })),
  },
  {
    path: 'loom',
    label: 'Loom',
    taskHint: 'Agent timelines and temporal replay',
    load: () =>
      import('../workspaces/loom/LoomPage.tsx').then((m) => ({ default: m.LoomPage })),
  },
  {
    path: 'sessions',
    label: 'Sessions',
    taskHint: 'Session transcripts and history',
    load: () =>
      import('../workspaces/sessions/SessionsPage.tsx').then((m) => ({ default: m.SessionsPage })),
  },
  {
    path: 'agents',
    label: 'Agents',
    taskHint: 'Agent identities and activity',
    load: () =>
      import('../workspaces/agents/AgentsPage.tsx').then((m) => ({ default: m.AgentsPage })),
  },
  {
    path: 'code',
    label: 'Code',
    taskHint: 'Source files, symbols and dependencies',
    load: () =>
      import('../workspaces/code/CodePage.tsx').then((m) => ({ default: m.CodePage })),
  },
  {
    path: 'knowledge',
    label: 'Knowledge',
    taskHint: 'Memory facts and citations',
    load: () =>
      import('../workspaces/knowledge/KnowledgePage.tsx').then((m) => ({ default: m.KnowledgePage })),
  },
  {
    path: 'delivery',
    label: 'Delivery',
    taskHint: 'PR reviews, CI checks and releases',
    load: () =>
      import('../workspaces/delivery/DeliveryPage.tsx').then((m) => ({ default: m.DeliveryPage })),
  },
  {
    path: 'automations',
    label: 'Automations',
    taskHint: 'Scheduled jobs, skills and runs',
    load: () =>
      import('../workspaces/automations/AutomationsPage.tsx').then((m) => ({ default: m.AutomationsPage })),
  },
  {
    path: 'observatory',
    label: 'Observatory',
    taskHint: 'Diagnostics, storage health and telemetry',
    load: () =>
      import('../workspaces/observatory/ObservatoryPage.tsx').then((m) => ({ default: m.ObservatoryPage })),
  },
  {
    path: 'costs',
    label: 'Costs',
    taskHint: 'Token usage, savings and spending',
    load: () =>
      import('../workspaces/costs/CostsPage.tsx').then((m) => ({ default: m.CostsPage })),
  },
  {
    path: 'settings',
    label: 'Settings',
    taskHint: 'Configuration, integrations and permissions',
    load: () =>
      import('../workspaces/settings/SettingsPage.tsx').then((m) => ({ default: m.SettingsPage })),
  },
] as const satisfies readonly Workspace[];

/** `/` mounts the first workspace, the same chunk its own route loads. */
export const INDEX_WORKSPACE = WORKSPACES[0];

/** Search the task described by a workspace, rather than only its proper name.
 * The rail continues to use the established label and route unchanged. */
export function workspaceSearchText(workspace: Workspace): string {
  return `${workspace.label} ${workspace.taskHint}`.toLowerCase();
}

/** Match all typed words, regardless of whitespace/case or the order in which
 * the workspace's label and task description supply them. Empty queries show
 * every available entry, including registered projects. */
export function paletteMatchesQuery(searchText: string, query: string): boolean {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((term) => searchText.includes(term));
}

/** Zero-padded channel number for a workspace path (`code` becomes `06`). Unknown
 * paths get `--`: the instrument never invents a channel it does not have. */
export function workspaceNumber(path: string): string {
  const index = WORKSPACES.findIndex((workspace) => workspace.path === path);
  return index < 0 ? '--' : String(index + 1).padStart(2, '0');
}

/**
 * The workspace a router pathname is tuned to, or `null` when the path names no
 * workspace. `/` resolves to Brain, the same surface the index route mounts
 * (`app/router.tsx`), so the register never shows an empty title on the
 * landing route. Only the first segment is consulted: workspace-owned
 * sub-paths, if any arrive, still belong to their workspace.
 */
export function workspaceForPathname(pathname: string): Workspace | null {
  const [first = ''] = pathname.split('/').filter((segment) => segment.length > 0);
  if (first === '') return INDEX_WORKSPACE;
  return WORKSPACES.find((workspace) => workspace.path === first.toLowerCase()) ?? null;
}
