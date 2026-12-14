import { scopedThreadKey, scopeThreadRef } from '@t3tools/client-runtime/environment';
import { createActivityController } from '@t3tools/plugin-api/ui';
import { derivePluginActivity, resolveWorkspaceRuntimeRequest } from '@t3tools/client-runtime/state/plugin-activity';
import { derivePendingThreadRequests } from '@t3tools/client-runtime/state/thread-requests';
import { OrchestrationV2ThreadProjectionJson, sessionGrantsScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { AsyncResult, Atom } from 'effect/reactivity';
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { TimelinePendingApprovalRow } from '~/components/chat/TimelinePendingApprovalRow';
import { TimelineRowCtx } from '~/components/chat/timelineRowContext';
import { I18nProvider } from '~/i18n/I18nProvider';
import { initializeI18n } from '~/i18n/initializeI18n';
import { startWorkspaceFocusIn } from '~/lib/workspaceFocus';
import { AppAtomRegistryProvider } from '~/rpc/atomRegistry';

export const connectionAtomRuntime = null;
export const createEnvironmentRpcCommand = (_, { tag }) => ({
  run: (_, { input }) => Effect.promise(() => window.villageRpc(tag, input)),
});
export const readProject = () => window.project;
export const threadPopoutWindow = () => null;
export const serverEnvironment = { configValueAtom: () => window.config };
export const environmentSession = { transportSessionAtom: () => window.session };
export const readEnvironmentScope = (_, permission) =>
  sessionGrantsScope({ authenticated: true, permissions: window.permissions }, permission);
export const useEnvironmentScope = readEnvironmentScope;
// The walk opens an ordinary workspace file. No linked review is in scope.
export const readThreadShell = () => undefined;
export const useQuietThreadShell = readThreadShell;
export const environmentThreadDetails = {
  quietThreadAtom: () => Atom.make({ projection: window.owner }),
  stateAtom: () => Atom.make({ status: 'live' }),
  statusAtom: () => Atom.make('live'),
};

window.startVillage = async ({ scope, entry, workspaceRoot, permissions, projection }) => {
  const { createWorkspaceSourceAction } = await import('~/components/plugins/workspaceSource');
  const { WorkspaceSourceDialog } = await import('~/components/plugins/WorkspaceSourceDialog');
  const { focusRuntimeRequest } = await import('~/components/plugins/workspaceRuntimeRequests');
  const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadProjectionJson);
  const { environmentId, projectId, threadId } = scope;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const config = { environment: { environmentId }, featurePlugins: [entry] };
  window.config = Atom.make(config);
  window.replaceSession = () => {
    window.session = Atom.make(AsyncResult.success(Option.some({ initialConfig: Effect.succeed(config) })));
  };
  window.replaceSession();
  window.project = { workspaceRoot };
  window.owner = decode(projection);
  const activity = sequence => derivePluginActivity({ scope, sequence, projection: window.owner, status: 'live' });
  let sequence = 1;
  const feed = createActivityController(activity(sequence));
  window.permissions = permissions;
  window.sources = [];
  window.destinations = [];
  initializeI18n();
  startWorkspaceFocusIn(document);
  const outlet = document.createElement('div');
  document.body.append(outlet);
  const host = createRoot(outlet);
  const render = child => host.render(h(I18nProvider, null, h(AppAtomRegistryProvider, null, child)));
  const navigation = { current: null };
  const source = createWorkspaceSourceAction({
    environmentId, projectId, entry, parent: threadRef, view: window,
    allowed: target => target.threadId === threadId,
    hostIsCurrent: () => true, originIsCurrent: () => true,
    navigation: () => navigation, reveal() {},
  });
  const client = {
    commandAvailability: () => ({ available: false }),
    invoke: (identity, operation, input, options) =>
      window.villageRead(identity, operation.localId, input, options.scope),
  };
  const props = {
    scope,
    activity: feed.controller,
    actions: {
      async openSource(location) {
        const result = await source.openSource(location);
        window.sources.push({ location, result });
        return result;
      },
      openResource(resource) {
        const resolve = () => resolveWorkspaceRuntimeRequest({
          scope, resource, sourceThreadIds: [threadId], root: window.owner, owner: window.owner,
          rootStatus: 'live', ownerStatus: 'live',
        });
        const request = resolve();
        if (!request) return { status: 'refused', reason: 'unavailable' };
        const { approvals } = derivePendingThreadRequests(window.owner);
        window.destinations.push(resource);
        const result = focusRuntimeRequest({
          target: threadRef, request, document,
          isAvailable: () => resolve() !== null,
          onUnavailable() { throw new Error('T3 could not focus the pending request'); },
          open() {
            window.unmount();
            render(h('section', { 'data-workspace-area': 'conversation' },
              h('div', { 'data-chat-thread-key': scopedThreadKey(threadRef) },
                h(TimelineRowCtx, { value: { respondingRequestIds: [], canOperateThread: false } },
                  approvals.map(approval => h(TimelinePendingApprovalRow, { key: approval.requestId, approval }))))));
          },
        });
        return { status: 'pending', result };
      },
    },
  };
  window.updateOwner = value => {
    window.owner = decode(value);
    feed.publish(activity(++sequence));
    return feed.controller.getSnapshot().entries.map(entry => [entry.kind, entry.status]);
  };
  window.returnToPanel = () => {
    render(h(WorkspaceSourceDialog, { threadRef, projectId, cwd: workspaceRoot }));
    return window.mount(client, props);
  };
  await window.returnToPanel();
};
