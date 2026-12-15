import { useEffect, type ReactNode } from 'react';
import { Command, Folder, Moon, Search, Sun, X } from 'lucide-react';
import {
  projectRegistryPayload,
  registryAnnotation,
  registryReading,
  useProjectEntry,
  useProjectRegistry,
} from '../../data/query/projectRegistry.ts';
import { launchBindingCaption, useScope } from '../../data/scope/store.ts';
import { workspaceNumber, type Workspace } from '../workspaceCatalog.ts';

function toggleTheme() {
  const root = document.documentElement;
  const next = root.dataset['theme'] === 'light' ? 'dark' : 'light';
  root.dataset['theme'] = next;
  localStorage.setItem('td-theme', next);
}

export function Channel({ channel }: { channel: Pick<Workspace, 'path' | 'label'> | null }) {
  return channel ? (
    <span aria-label="Active channel" data-active-channel={channel.path} className="td-shell-channel">
      <span className="td-value text-2xs text-accent" data-cell="numeric">
        {workspaceNumber(channel.path)}
      </span>
      <span>{channel.label}</span>
    </span>
  ) : null;
}

export function ScopeBar({
  channel,
  navigation,
  monitor,
  onOpenPalette,
}: {
  channel?: Pick<Workspace, 'path' | 'label'> | null;
  navigation?: ReactNode;
  monitor?: (annotation: string | null) => ReactNode;
  onOpenPalette?: (from: HTMLElement) => void;
}) {
  const scope = useScope((s) => s.scope);
  const selectAllProjects = useScope((s) => s.selectAllProjects);
  const reconcileScope = useScope((s) => s.reconcileScope);
  const registry = useProjectRegistry({ enabled: scope.kind === 'all' });
  const listing = projectRegistryPayload(registry.data);
  const bindingCaption = scope.kind === 'all' ? launchBindingCaption(listing) : null;
  // The bounded registry read: one project by id, rather than a search through
  // a truncated listing that cannot distinguish "not registered" from "past the
  // end of the page". Its key is rooted at the registry prefix the daemon's
  // `project_registry_changed` invalidation names, so a rename or an
  // active-project switch re-runs the reconciliation below instead of leaving
  // this, the read every write control depends on, stale until a reload.
  const entry = useProjectEntry(scope.kind === 'project' ? scope.projectId : null);

  // The one place a selected project is reconciled against the registry, for
  // both its activation and its label. Every entry into a project scope, deep
  // link, command palette, Remote Brain, this bar, arrives `unresolved` with
  // an unverified label, and this read is what settles both. Controls consult
  // `scopeWritable`, so until this lands they report writability as unknown
  // rather than offering a write the gateway would refuse.
  useEffect(() => {
    reconcileScope(registryReading(entry.data));
  }, [entry.data, reconcileScope]);

  // The label is the reconciled one from the store, not a second lookup: the
  // bar has to call the project what the write-target prose calls it, and two
  // lookups over the same payload are two things to keep in agreement. What
  // the bar adds is why the name may not be canonical yet.
  const annotation = scope.kind === 'project' ? registryAnnotation(entry.data) : null;
  return (
    <header className="td-shell-bar">
      {navigation ?? <Channel channel={channel ?? null} />}
      <div className="td-shell-scope" aria-label="Active scope">
        <Folder aria-hidden size={15} />
        {scope.kind === 'project' ? (
          <>
            <div className="td-shell-project">
              <span data-scope-label title={scope.label}>{scope.label}</span>
              {annotation ? (
                <span data-scope-label-annotation={annotation} title={annotation}>{annotation}</span>
              ) : null}
              <span className="td-value" data-scope-id title={scope.projectId}>{scope.projectId}</span>
            </div>
            <button
              type="button"
              onClick={selectAllProjects}
              aria-label={`Clear project scope ${scope.label}${annotation ? ' · ' + annotation : ''}`}
              className="td-shell-key td-shell-clear"
              title="Clear project scope"
            >
              <X aria-hidden size={14} />
            </button>
          </>
        ) : (
          <div className="td-shell-project">
            <span><span>Project:</span> <span>all</span></span>
            {bindingCaption && (
              <span data-launch-binding title={bindingCaption}>{bindingCaption}</span>
            )}
            {listing?.active_project_id && (
              <span className="td-value" data-launch-binding-id title={listing.active_project_id}>
                {listing.active_project_id}
              </span>
            )}
          </div>
        )}
      </div>
      {monitor?.(annotation)}
      <button
        type="button"
        onClick={(event) => onOpenPalette?.(event.currentTarget)}
        className="td-shell-key td-shell-search"
        aria-label="Open command palette"
        aria-keyshortcuts="Meta+k Control+k"
        title="Find a workspace or project (⌘K / Ctrl+K)"
      >
        <Search aria-hidden size={16} />
        <kbd><Command aria-hidden size={11} />K</kbd>
      </button>
      <button type="button" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme" className="td-shell-key">
        <Sun aria-hidden size={16} className="hidden [[data-theme=light]_&]:block" />
        <Moon aria-hidden size={16} className="[[data-theme=light]_&]:hidden" />
      </button>
    </header>
  );
}
