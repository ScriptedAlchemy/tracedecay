import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Search, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  DashboardEnvelopeV1Schema,
  SettingsPayloadV1Schema,
  type DashboardEnvelopeV1,
  type SettingsPayloadV1,
} from '../../contracts/generated.ts';
import { transportFailure } from '../../data/query/transportFailure.ts';
import { usePayload } from '../../data/query/usePayload.ts';
import type { PayloadResult } from '../../data/query/payload.ts';
import {
  scopeWritable,
  scopedQueryKey,
  scopedUrl,
  useScope,
  type ScopeWritability,
} from '../../data/scope/store.ts';
import { cn } from '../../ui/cn';
import { ReadFailure } from '../../ui/ReadFailure.tsx';
import { PayloadBoundary } from '../../ui/ReadSection.tsx';
import { WorkspaceHeader } from '../../ui/instrument.tsx';
import { EffectiveConfigTable, type SectionGroup } from './EffectiveConfigTable.tsx';
import { useSettingsEditor } from './SettingsEditorController.tsx';
import {
  settingsApplied,
  settingsRejection,
  settingsScopeDirty,
  type SettingsEditorState,
  type SettingsRoutes,
} from './settingsEditorMachine.ts';
import { writableScopes } from './settingsGates.ts';
import { SettingsInspector } from './SettingsInspector.tsx';
import {
  buildSettingsModel,
  settingsPayloadWithAppliedScope,
  type SettingsModel,
  type SettingsScope,
} from './settingsModel.ts';
import { effectiveRows, filterEffectiveRows, type EffectiveRow } from './settingsRows.ts';
import { SectionsRail } from './SettingsSections.tsx';

type SettingsRead = PayloadResult<DashboardEnvelopeV1<SettingsPayloadV1>>;

/**
 * Settings: effective configuration with direct, revision-checked editing.
 *
 * `/api/settings` reports effective values. It does not attribute individual
 * keys to the layer that set them, and its groups do not address a shared key
 * namespace, so this surface draws no override stack. What it draws is real:
 *
 *   - one row per served key with its effective value;
 *   - PROVENANCE exactly as far as the wire carries it, `explicit`/`default`
 *     for process-environment overrides, `unserved` for everything else, plus
 *     `edited` for this reader's own unapplied proposal;
 *   - ORIGIN per group: the file path or endpoint the payload names, or a
 *     stated absence;
 *  - WRITE per key: editable when authorized, locked
 *     by a named gate, or without any write path at all.
 *
 * Hover and focus inspect; click selects and opens the editor under the row.
 * The effective value stays authoritative until the write authority validates,
 * persists against the held revision, and reports its value and apply requirement.
 */
export function SettingsPage() {
  const scope = useScope((state) => state.scope);
  const client = useQueryClient();
  const settings = usePayload(
    ['settings'],
    '/api/settings',
    DashboardEnvelopeV1Schema(SettingsPayloadV1Schema),
  );
  const readUrl = scopedUrl(scope, '/api/settings');
  // The editor holds unsaved drafts and unresolved writes, and it lives as long
  // as the settings are drawn. A daemon that did not answer says nothing about
  // them, so the last reading stays. Any answer replaces it, including a
  // refusal: settings this reader may no longer see must not stay on screen.
  const [lastAnswer, setLastAnswer] = useState<{
    readUrl: string;
    result: SettingsRead;
  } | null>(null);
  const failure = transportFailure(settings.data);
  if (
    settings.data !== undefined &&
    failure === null &&
    (lastAnswer?.readUrl !== readUrl || lastAnswer.result !== settings.data)
  ) {
    setLastAnswer({ readUrl, result: settings.data });
  }
  const lastReading =
    lastAnswer?.readUrl === readUrl && lastAnswer.result.outcome === 'ok'
      ? lastAnswer.result
      : null;
  const held = failure === null ? null : lastReading;
  const queryKey = useMemo(() => scopedQueryKey(scope, ['settings'], '/api/settings'), [scope]);
  const publishApplied = useCallback(
    async (savedScope: SettingsScope, payload: SettingsPayloadV1) => {
      // A read started before PATCH may still carry the prior value. Cancel it
      // before publishing the response; the normal post-save read follows.
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData<SettingsRead>(queryKey, (current) => {
        const shown = transportFailure(current) === null ? current : lastReading;
        if (shown?.outcome !== 'ok') return current;
        return {
          ...shown,
          data: {
            ...shown.data,
            payload: settingsPayloadWithAppliedScope(shown.data.payload, payload, savedScope),
          },
        };
      });
    },
    [client, queryKey, lastReading],
  );
  // Project and ordinary user writes are addressed through the project gateway.
  // The ProfileSessions worker resource deliberately is not.
  const writability = scopeWritable(scope);
  const routes = useMemo<SettingsRoutes>(
    () => ({
      readUrl,
      codeIndexWorkerReadUrl: '/api/settings',
      projectPatchUrl: scopedUrl(scope, '/api/settings/project'),
      userPatchUrl: scopedUrl(scope, '/api/settings/user'),
      codeIndexWorkerPatchUrl: '/api/settings/user/code-index-workers',
    }),
    [readUrl, scope],
  );
  const refetch = settings.refetch;
  const refresh = useCallback(async () => {
    const result = await refetch();
    return !result.isError && result.data?.outcome === 'ok'
      ? result.data.data.payload
      : null;
  }, [refetch]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {held ? (
        <ReadFailure
          band
          label="Settings could not be read again, so these are the last values read"
          detail={failure}
        />
      ) : null}
      <PayloadBoundary title="Settings" pending={settings.isPending} result={held ?? settings.data}>
        {(envelope) => (
          <SettingsSurface
            key={readUrl}
            envelope={envelope}
            writability={writability}
            routes={routes}
            refresh={refresh}
            publishApplied={publishApplied}
          />
        )}
      </PayloadBoundary>
    </div>
  );
}

/**
 * The rendered block for one configuration section, matched by comparing the
 * attribute's value rather than by interpolating it into a selector.
 *
 * `[data-section="${id}"]` is safe only for as long as every id is a bare
 * identifier. Today it is: `SettingsPayloadV1Schema` is a plain `z.object`, so
 * zod strips every key the contract does not name and the groups that survive
 * are all identifiers. But `buildSettingsModel` takes ids straight from the
 * payload's top-level keys and is written to accept `unknown` precisely so a
 * group the daemon starts reporting appears rather than vanishes, so the
 * safety rests on a parse step outside this function. Comparison is preferred
 * to `CSS.escape` because there is no escaping to get right, it costs one pass
 * over a handful of headings, and it stays exercisable under jsdom.
 */
export function findConfigSection(
  container: ParentNode,
  id: string,
): HTMLElement | undefined {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-section]')).find(
    (section) => section.dataset['section'] === id,
  );
}

function SettingsSurface({
  envelope,
  writability,
  routes,
  refresh,
  publishApplied,
}: {
  envelope: DashboardEnvelopeV1<SettingsPayloadV1>;
  writability: ScopeWritability;
  routes: SettingsRoutes;
  refresh: () => Promise<SettingsPayloadV1 | null>;
  publishApplied: (scope: SettingsScope, payload: SettingsPayloadV1) => Promise<void>;
}) {
  const payload = envelope.payload;
  const model = useMemo(() => buildSettingsModel(payload), [payload]);
  const gates = useMemo(
    () => writableScopes(envelope.legal_actions, writability),
    [envelope.legal_actions, writability],
  );
  const editor = useSettingsEditor({ payload, routes, writability, refresh, publishApplied });

  const [query, setQuery] = useState('');
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const rows = useMemo(() => effectiveRows(model), [model]);
  const filtered = useMemo(() => filterEffectiveRows(rows, query), [rows, query]);
  const groups = useMemo(() => groupBySection(model, filtered), [model, filtered]);

  const rowByKey = useCallback(
    (key: string | null) => (key === null ? null : rows.find((row) => row.key === key) ?? null),
    [rows],
  );
  // The inspector follows the last row the pointer or focus rested on, the
  // Brain precedent, so it does not flicker on pointer leave, and falls back
  // to the selected row until any row has been inspected.
  const inspectedRow = rowByKey(inspectedKey) ?? rowByKey(selectedKey);

  const jumpTo = useCallback((id: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const target = findConfigSection(container, id);
    if (!target) return;
    // The column header row is the grid's first child and sticks at the top,
    // so a section scrolled to `offsetTop` would land underneath it. Its
    // measured height is zero where the stacked layout hides it.
    const header = container.firstElementChild;
    const stuck = header instanceof HTMLElement ? header.offsetHeight : 0;
    container.scrollTo({ top: target.offsetTop - stuck - 4, behavior: 'auto' });
  }, []);

  return (
    <>
      <WorkspaceHeader
        // `workspaceCatalog.ts` keys its workspace list on unprefixed paths, so a
        // leading slash here silently falls through to the `--` fallback.
        path="settings"
        title="Settings"
        note="effective configuration"
      />

      <SettingsRegister
        query={query}
        onQuery={setQuery}
        searchRef={searchRef}
        shown={filtered.length}
        total={rows.length}
        writability={writability}
        state={editor.state}
      />

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <SectionsRail
          entries={groups.map(({ section, rows: sectionRows }) => ({
            section,
            count: sectionRows.length,
          }))}
          total={model.sections.length}
          activeId={inspectedRow?.section.id ?? null}
          onJump={jumpTo}
        />

        <section
          aria-label="Effective settings"
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {filtered.length === 0 ? (
            <div
              ref={scrollRef}
              role="status"
              className="td-graticule flex min-h-[var(--pane-min-height)] flex-1 items-center justify-center p-8"
            >
              <p className="border border-dashed border-edge-strong px-4 py-3 text-center text-xs text-text-muted">
                no key or value matches "{query}"
              </p>
            </div>
          ) : (
            <EffectiveConfigTable
              groups={groups}
              query={query}
              gates={gates}
              editor={editor}
              workerStatus={payload.user.code_index_worker_status}
              inspectedKey={inspectedKey}
              selectedKey={selectedKey}
              onInspect={setInspectedKey}
              onSelect={setSelectedKey}
              scrollRef={scrollRef}
            />
          )}
          <p className="shrink-0 border-t border-edge-subtle px-3 py-1.5 text-sm leading-relaxed text-text-muted">
            Showing effective configuration only. Origins are shown only when the server names
            them; otherwise a key's provenance is <span className="td-value">unserved</span>. Hover
            or focus a row to inspect it; Enter or click opens its editor; Escape closes.
          </p>
        </section>

        {/* Stacked below `lg` the inspector takes a fixed band and scrolls
          * inside it, the same bound the split archetype uses: left to its
          * content height it took ~900px, squeezed the table to its floor,
          * and the page scrolled past the rows a reader came for. */}
        <aside
          aria-label="Inspector"
          tabIndex={0}
          className="w-full shrink-0 overflow-auto border-t border-edge-subtle bg-surface-1 max-lg:h-64 lg:w-80 lg:border-l lg:border-t-0 xl:w-[22rem]"
        >
          <SettingsInspector
            envelope={envelope}
            model={model}
            row={inspectedRow}
            gates={gates}
            state={editor.state}
            readUrl={routes.readUrl}
            writability={writability}
            workerStatus={payload.user.code_index_worker_status}
          />
        </aside>
      </div>
    </>
  );
}

/** Filtered rows regrouped under their sections, in the model's origin order. */
function groupBySection(model: SettingsModel, rows: readonly EffectiveRow[]): SectionGroup[] {
  const bySection = new Map<string, EffectiveRow[]>();
  for (const row of rows) {
    const bucket = bySection.get(row.section.id);
    if (bucket) bucket.push(row);
    else bySection.set(row.section.id, [row]);
  }
  return model.sections.flatMap((section) => {
    const sectionRows = bySection.get(section.id);
    return sectionRows ? [{ section, rows: sectionRows }] : [];
  });
}

/**
 * The register under the header: the search over key, value, and served
 * description, and the three readings a reader needs before touching a row , 
 * what the scope permits, that this is the effective-only mode, and where the
 * the current save status.
 */
function SettingsRegister({
  query,
  onQuery,
  searchRef,
  shown,
  total,
  writability,
  state,
}: {
  query: string;
  onQuery: (query: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  shown: number;
  total: number;
  writability: ScopeWritability;
  state: SettingsEditorState;
}) {
  const save = saveReading(state);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-edge-subtle bg-surface-1 px-3 py-2">
      <div className="relative min-w-0 flex-1 basis-64 md:max-w-md">
        <Search
          aria-hidden
          size={13}
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-text-muted"
        />
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query !== '') {
              event.stopPropagation();
              onQuery('');
            }
          }}
          placeholder="Search effective settings (key or value)…"
          aria-label="Filter configuration"
          className="h-[calc(var(--touch-target-min)+2px)] w-full rounded-[var(--radius-chip)] border border-edge-subtle bg-surface-0 pl-7 pr-7 font-mono text-xs text-text-primary outline-none placeholder:font-sans placeholder:text-text-muted focus-visible:border-accent"
        />
        {query !== '' ? (
          <button
            type="button"
            onClick={() => {
              onQuery('');
              searchRef.current?.focus();
            }}
            aria-label="Clear filter"
            className="td-hit absolute right-0 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
          >
            <X aria-hidden size={12} />
          </button>
        ) : null}
      </div>
      <p className="td-value shrink-0 text-xs text-text-muted" aria-live="polite">
        {query === '' ? `${total} settings` : `${shown} of ${total} settings`}
      </p>
      <dl className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1">
        <Register label="scope" tone={writability.state === 'writable' ? 'text-text-primary' : 'text-state-locked'}>
          {writability.state === 'writable' ? 'writable' : writability.state.replace('_', '-')}
        </Register>
        <Register label="mode">effective-only</Register>
        <Register label="save" tone={save.tone} data-save-status={save.value}>
          {save.value}
        </Register>
      </dl>
    </div>
  );
}

function Register({
  label,
  tone = 'text-text-secondary',
  children,
  ...data
}: {
  label: string;
  tone?: string;
  children: ReactNode;
  'data-save-status'?: string;
}) {
  return (
    <div className="flex items-baseline gap-2" {...data}>
      <dt className="td-legend">{label}</dt>
      <dd className={cn('td-value text-sm', tone)}>{children}</dd>
    </div>
  );
}

/** The current save outcome, as one word the register can carry. */
function saveReading(state: SettingsEditorState): { value: string; tone: string } {
  switch (state.status) {
    case 'editor_unavailable':
      return { value: 'unavailable', tone: 'text-state-error' };
    case 'editing': {
      // A refusal describes the current draft; a fresh change outranks the
      // receipt of the last write, which remains visible in the editor.
      if (settingsRejection(state)) return { value: 'rejected', tone: 'text-state-error' };
      const dirty = (['project', 'user', 'code_index_workers'] as const).some((scope) =>
        settingsScopeDirty(state, scope),
      );
      if (dirty) return { value: 'unsaved', tone: 'text-accent' };
      if (settingsApplied(state)) return { value: 'applied', tone: 'text-state-ready' };
      return { value: 'none', tone: 'text-text-muted' };
    }
    case 'submitting':
      return { value: 'saving', tone: 'text-state-loading' };
    case 'conflicted':
      return { value: 'conflict', tone: 'text-state-conflicting' };
    case 'authority_withdrawn':
      return { value: 'unavailable', tone: 'text-state-offline' };
    case 'submit_failed':
      return { value: 'uncertain', tone: 'text-state-error' };
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
