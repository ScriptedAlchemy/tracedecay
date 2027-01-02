import { useLayoutEffect, useState, type ComponentType } from 'react';

// A chunk from the browser cache arrives sooner, and a message for a few frames would only flicker.
const quietMs = 300;

/**
 * A component whose code is fetched when it first mounts.
 * State mounts it instead of Suspense, which can hold its fallback for 300 ms after the code arrives.
 * T3 replaces a contribution that throws until the page is reloaded, so a failed fetch is shown here.
 */
export function lazyContribution<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let loaded: ComponentType<Props> | undefined;
  return function LazyContribution(props: Props) {
    const [Component, setComponent] = useState(() => loaded);
    const [phase, setPhase] = useState<'quiet' | 'loading' | 'failed'>('quiet');
    const waiting = !Component && phase !== 'failed';
    useLayoutEffect(() => {
      if (!waiting) return;
      let active = true;
      const timer = setTimeout(() => setPhase('loading'), quietMs);
      void load().then(component => {
        loaded = component;
        if (active) setComponent(() => component);
      }, (error: unknown) => {
        console.warn('Could not load a TraceDecay view.', error);
        if (active) setPhase('failed');
      });
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }, [waiting]);
    if (Component) return <Component {...props} />;
    if (phase === 'quiet') return null;
    // The plugin's styles arrive with its code.
    return <p role="status" style={{ padding: 8 }}>{phase === 'loading' ? 'Loading TraceDecay…' : <>
      TraceDecay could not load this view. Check the connection and try again, or reload T3 Code.{' '}
      <button type="button" style={{ textDecoration: 'underline' }} onClick={() => setPhase('loading')}>Try again</button>
    </>}</p>;
  };
}
