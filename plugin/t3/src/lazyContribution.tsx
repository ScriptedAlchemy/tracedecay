import { useLayoutEffect, useState, type ComponentType } from 'react';

// A chunk from the browser cache arrives sooner, and a message for a few frames would only flicker.
const quietMs = 300;
// A stalled script fails only after two minutes and a stalled stylesheet never does. Asking for either again joins the
// same request, so from here on the view offers a reload. The download goes on, because it may only be slow.
const patienceMs = 10_000;

function Action(props: { onClick: () => void; children: string }) {
  return <button type="button" style={{ textDecoration: 'underline' }} {...props} />;
}

/**
 * Code that is fetched when the first of its contributions mounts, and shared by all of them.
 * State mounts it instead of Suspense, which can hold its fallback for 300 ms after the code arrives.
 * T3 replaces a contribution that throws until the page is reloaded, so a failed fetch is shown here.
 */
export function lazyContributions<Module>(load: () => Promise<Module>) {
  let loaded: Module | undefined;
  return <Props extends object>(pick: (module: Module) => ComponentType<Props>) => function LazyContribution(props: Props) {
    // Once loaded, a contribution mounts in its first render. A scene handed between surfaces depends on that.
    const [module, setModule] = useState(() => loaded);
    const [phase, setPhase] = useState<'quiet' | 'loading' | 'slow' | 'failed'>('quiet');
    const waiting = !module && phase !== 'failed';
    useLayoutEffect(() => {
      if (!waiting) return;
      let active = true;
      const timers = [setTimeout(() => setPhase('loading'), quietMs), setTimeout(() => setPhase('slow'), patienceMs)];
      void load().then(result => {
        loaded = result;
        if (active) setModule(result);
      }, (error: unknown) => {
        console.warn('Could not load a TraceDecay view.', error);
        if (active) setPhase('failed');
      });
      return () => {
        active = false;
        timers.forEach(clearTimeout);
      };
    }, [waiting]);
    if (module) {
      const Component = pick(module);
      return <Component {...props} />;
    }
    if (phase === 'quiet') return null;
    // The plugin's styles arrive with its code.
    return <p role="status" style={{ padding: 8 }}>
      {phase === 'loading' ? 'Loading TraceDecay…' : phase === 'slow' ? 'TraceDecay is still loading. If your connection dropped, reload T3 Code. '
        : 'TraceDecay could not load this view. Try again, or reload T3 Code if TraceDecay was updated. '}
      {phase === 'failed' && <><Action onClick={() => setPhase('loading')}>Try again</Action>{' '}</>}
      {phase !== 'loading' && <Action onClick={() => window.location.reload()}>Reload</Action>}
    </p>;
  };
}
