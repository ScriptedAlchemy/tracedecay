import { createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { PluginHostProvider } from '@t3tools/plugin-api/ui';

const none = Object.freeze([]);
const noProjects = { getSnapshot: () => none, subscribe: () => () => {} };
const quiet = { subscribe: () => () => {} };
const refuse = async () => ({ status: 'refused', reason: 'unavailable' });

/** @import { ScreenViewProps, ScreenViewThread, ScreenViewThreadTools } from '@t3tools/plugin-api/ui' */
/**
 * @typedef {{
 *   scope: { environmentId: string, projectId: string, threadId?: string }, stay?: string,
 *   actions?: object, projects?: ScreenViewProps['travel']['projects'], go?: ScreenViewProps['travel']['go'],
 *   movingTo?: string | null, ready?: () => void, activity?: object, followFile?: string,
 *   operatorPresence?: ScreenViewThreadTools['operatorPresence'], operatorActivity?: ScreenViewThreadTools['operatorActivity'],
 *   resultKey?: string, closeResult?: () => void, away?: ScreenViewThread, back?: () => Promise<object>, returning?: boolean,
 * }} ViewState
 */
/**
 * The props that T3's StagedScreenView gives the live view of a screen, from a short description of its state.
 * `scope` is the place. It names a thread while that thread is at hand there, with what T3 then offers for it.
 * `away` names a thread whose own project is another one, and `returning` says that T3 is on the way back to it.
 * @param {ViewState} state
 * @returns {ScreenViewProps}
 */
export function viewProps({
  scope: { environmentId, projectId, threadId }, stay = projectId, actions, projects = noProjects, go = refuse, movingTo = null, ready = () => {},
  activity = quiet, followFile, operatorPresence, operatorActivity, resultKey, closeResult = () => {}, away, back = refuse, returning = false,
}) {
  const thread = { threadId, projectId };
  const hand = threadId !== undefined ? {
    at: 'here', thread, tools: { scope: { environmentId, ...thread }, activity, actions: {}, parts: {}, labels: {},
      followFile, operatorPresence, operatorActivity },
    ...(resultKey !== undefined && { result: { key: resultKey, close: closeResult } }),
  } : !away ? { at: 'none' } : returning ? { at: 'returning', thread: away } : { at: 'elsewhere', thread: away, back };
  return { environmentId, place: { projectId, stay, ...(actions && { actions }) }, hand, travel: { projects, movingTo, go }, ready };
}

/** Mounts the world as T3 does, inside the surface that its hooks read. One of these stays mounted while its state changes.
 * @returns {(state: ViewState) => import('react').ReactNode} */
export function worldOf({ views: { bramblewick: { Component } } }) {
  return function World(state) {
    const { scope, actions } = state;
    return createElement(PluginHostProvider, { surface: { scope, actions } }, createElement(Component, viewProps(state)));
  };
}

export function createPanelRenderer(container) {
  const opening = [];
  const root = createRoot(container, {
    onUncaughtError(error) {
      for (const pending of opening.splice(0)) pending.reject(error);
      window.reportError(error);
    },
  });
  function Opened({ children }) {
    // React can combine several rapid reconnects into a single commit.
    useLayoutEffect(() => { for (const pending of opening.splice(0)) pending.resolve(); });
    return children;
  }
  return {
    render: panel => new Promise((resolve, reject) => {
      opening.push({ resolve, reject });
      root.render(createElement(Opened, null, panel));
    }),
    dispose: () => root.unmount(),
  };
}
