import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import type { PortableSquad } from './bramblewickScreen.ts';
import './squadVisual.css';

declare global {
  interface Window {
    __T3_PLUGIN_DATA__?: PortableSquad;
    ReactNativeWebView?: { postMessage(message: string): void };
  }
  interface WindowEventMap {
    't3-plugin-view': CustomEvent<PortableSquad>;
  }
}

const sent = new Set<string>();
function report(message: 't3-visual-ready' | 't3-visual-error') {
  // The host shows its list after an error, so a later scene must not claim to be ready.
  if (sent.has(message) || sent.has('t3-visual-error')) return;
  sent.add(message);
  window.ReactNativeWebView?.postMessage(message);
}

function SquadVisual({ model, container }: { model: PortableSquad; container: Element }) {
  const [selectedId, select] = useState<string | null>(null);
  useEffect(() => {
    // The controls mount before the GPU presents the first picture.
    function check() {
      if (container.querySelector('.td-squad[data-display="fallback"]')) report('t3-visual-error');
      else if (container.querySelector('.td-town canvas[data-scene]')) report('t3-visual-ready');
    }
    const observer = new MutationObserver(check);
    observer.observe(container, { subtree: true, attributeFilter: ['data-display', 'data-scene'] });
    check();
    return () => observer.disconnect();
  }, [container]);
  return <SquadView model={model} selectedId={selectedId}
    {...(model.residentSurvey && { projectWork: { residentSurvey: model.residentSurvey } })}
    onSelect={id => select(current => current === id ? null : id)} />;
}

function start() {
  const container = document.getElementById('root');
  const initial = window.__T3_PLUGIN_DATA__;
  if (!container || !initial) return report('t3-visual-error');
  const root = createRoot(container, {
    onUncaughtError(error) {
      console.error(error);
      report('t3-visual-error');
    },
  });
  const render = (model: PortableSquad) => root.render(<SquadVisual model={model} container={container} />);
  window.addEventListener('t3-plugin-view', event => render(event.detail));
  render(initial);
}

try {
  start();
} catch (error) {
  console.error(error);
  report('t3-visual-error');
}
