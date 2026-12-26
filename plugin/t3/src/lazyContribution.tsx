import { useLayoutEffect, useState, type ComponentType } from 'react';

// A chunk from the browser cache arrives sooner, and a message for a few frames would only flicker.
const quietMs = 300;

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
    const [phase, setPhase] = useState<'quiet' | 'loading' | 'failed'>('quiet');
    const waiting = !module && phase !== 'failed';
    useLayoutEffect(() => {
      if (!waiting) return;
      let active = true;
      const timer = setTimeout(() => setPhase('loading'), quietMs);
      void load().then(result => {
        loaded = result;
        if (active) setModule(result);
      }, (error: unknown) => {
        console.warn('Could not load a TraceDecay view.', error);
        if (active) setPhase('failed');
      });
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }, [waiting]);
    if (module) {
      const Component = pick(module);
      return <Component {...props} />;
    }
    if (phase === 'quiet') return null;
    // The plugin's styles arrive with its code.
    return <p role="status" style={{ padding: 8 }}>{phase === 'loading' ? 'Loading TraceDecay…' : <>
      TraceDecay could not load this view. Check the connection and try again, or reload T3 Code.{' '}
      <button type="button" style={{ textDecoration: 'underline' }} onClick={() => setPhase('loading')}>Try again</button>
    </>}</p>;
  };
}
