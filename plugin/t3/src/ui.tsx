import type { UiPlugin } from '@t3tools/plugin-api/ui';
import { lazyContribution } from './lazyContribution.tsx';
import type { identity } from './schema.ts';

// The build fills this in. Importing the schema for it would bring every operation's schema into the entry.
declare const __TRACEDECAY_IDENTITY__: typeof identity;

// T3 waits for this entry before it starts its own app, so it only registers. Each view brings its code when it mounts.
export const uiPlugin = {
  ...__TRACEDECAY_IDENTITY__, target: 'web',
  contributions: [
    { kind: 'view.contribution', surface: 'file.preview.actions', localId: 'file-relationships',
      Component: lazyContribution(async () => (await import('./FileRelationships.tsx')).FileRelationships) },
    { kind: 'search.source', localId: 'decision-search',
      search: async request => (await import('./decisionSearchSource.ts')).searchDecisions(request) },
  ],
  views: { bramblewick: { Component: lazyContribution(async () => (await import('./client.tsx')).Bramblewick) } },
} satisfies UiPlugin;
