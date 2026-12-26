import type { UiPlugin } from '@t3tools/plugin-api/ui';
import { lazyContributions } from './lazyContribution.tsx';
import type { identity } from './schema.ts';

// The build fills this in. Importing the schema for it would bring every operation's schema into the entry.
declare const __TRACEDECAY_IDENTITY__: typeof identity;

// T3 waits for this entry before it starts its own app, so it only registers. Each view brings its code when it mounts.
// The panel and the page share one load: they hand a scene to each other.
const world = lazyContributions(() => import('./client.tsx'));
const fileRelationships = lazyContributions(() => import('./FileRelationships.tsx'));
const summarySettings = lazyContributions(() => import('./SummarySettings.tsx'));

// Newer hosts keep this page across projects and give it the next one in a single update. Older hosts ignore the flag.
const projectPage = {
  kind: 'navigation.page', localId: 'squad', Component: world(module => module.ProjectPage), retainAcrossProjects: true,
} as const;

export const uiPlugin = {
  ...__TRACEDECAY_IDENTITY__, target: 'web',
  contributions: [
    { kind: 'workspace.panel', localId: 'agents', Component: world(module => module.Panel), followActiveThread: true },
    { kind: 'view.contribution', surface: 'file.preview.actions', localId: 'file-relationships',
      Component: fileRelationships(module => module.FileRelationships) },
    projectPage,
    { kind: 'settings.page', localId: 'summaries', Component: summarySettings(module => module.SummarySettings) },
    { kind: 'search.source', localId: 'decision-search',
      search: async request => (await import('./decisionSearchSource.ts')).searchDecisions(request) },
  ],
} satisfies UiPlugin;
