import { FeatureClientProvider, useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { OpenWorkspaceSource } from '@t3tools/plugin-api/ui';
import { Activity, useLayoutEffect, useRef, type Ref, type RefObject } from 'react';
import { providerName, type Actor, type ProjectWork } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { FactsPanel } from './FactsPanel.tsx';
import type { Hand } from './hand.ts';
import { ImpactPanel } from './ImpactPanel.tsx';
import { ProjectSummaries } from './ProjectSummaries.tsx';

const waiting = {
  elsewhere: 'These tools belong to this thread’s project. They wait, with what you typed, until you return to it.',
  returning: 'Reading this thread’s project. Its tools return after that.',
  refused: 'This thread’s project can’t be read now, so its tools are closed.',
};

/**
 * The tools of the thread in hand. During a visit they stay mounted but hidden, without effects, so typed text
 * survives and nothing is asked of T3. They keep the client they last worked with, because the visit's client
 * has no thread and would answer every availability check with a refusal. Key this by thread.
 */
export function ToolsDrawer({ ref, hand, openSource, ready, refused, work, compaction, inspectFile, origin }: {
  ref: RefObject<HTMLDetailsElement | null>;
  hand: Exclude<Hand, { at: 'none' }>;
  /** Opens a file of this place over the world. */
  openSource: OpenWorkspaceSource | undefined;
  /** This stay has read its roster, so T3 has admitted the place. */
  ready: boolean;
  refused: boolean;
  work: Actor['work'];
  compaction: Actor['compaction'];
  inspectFile: Ref<NonNullable<ProjectWork['inspectPath']>>;
  /** What had focus when an inspection opened the drawer. Closing gives it back. */
  origin: RefObject<HTMLElement | null>;
}) {
  const client = useFeatureClient();
  const live = hand.at === 'here' && ready ? { client, work, scope: hand.tools.scope, actions: { ...(openSource && { openSource }) } } : undefined;
  // Nothing read from a project stays once T3 refuses it.
  const closed = hand.at !== 'elsewhere' && (refused || hand.at === 'here');
  const last = useRef(live);
  useLayoutEffect(() => { if (live || closed) last.current = live; });
  const shown = live ?? (closed ? undefined : last.current);
  return <details className="td-world-tools" ref={ref}
    onToggle={event => {
      const drawer = event.currentTarget;
      if (event.target !== drawer || drawer.open) return;
      const from = origin.current;
      origin.current = null;
      const { activeElement, body } = drawer.ownerDocument;
      if (from?.isConnected && (drawer.contains(activeElement) || activeElement === body))
        from.focus({ preventScroll: true });
    }}>
    <summary>Tools</summary>
    <div className="td-world-tools-content">
      {hand.at !== 'here' && <p role="status" className="td-world-tools-note">
        {waiting[hand.at === 'returning' && refused ? 'refused' : hand.at]}
      </p>}
      {shown && <Activity mode={live ? 'visible' : 'hidden'}>
        <FeatureClientProvider client={shown.client}>
          <ImpactPanel scope={shown.scope} actions={shown.actions} inspectFile={inspectFile} work={shown.work ?? []} />
          <ProjectSummaries scope={shown.scope} />
          <FactsPanel scope={shown.scope} />
        </FeatureClientProvider>
      </Activity>}
      {live && compaction && <p role="status" className="td-world-tools-note">
        Context compaction {compaction.status} · {compaction.provider ? providerName(compaction.provider) : 'provider not recorded'} · <time dateTime={compaction.updatedAt}>
          {new Date(compaction.updatedAt).toLocaleString()}
        </time>
      </p>}
    </div>
  </details>;
}
