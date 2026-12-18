import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { workspaceForPathname } from '../workspaceCatalog.ts';
import { ScopeBar } from './ScopeBar';
import { ScopeUrlSync } from '../../data/scope/UrlSync.tsx';
import { NavRail } from './NavRail';
import { SourceMonitor } from './StatusStrip';
import './shell.css';

const CommandPalette = lazy(() =>
  import('./CommandPalette').then((m) => ({ default: m.CommandPalette })),
);

export function Shell() {
  const [panel, setPanel] = useState<'stations' | 'status' | 'palette' | null>(null);
  const invoker = useRef<HTMLElement | null>(null);
  const openPalette = useCallback((from: HTMLElement | null) => {
    // Ctrl-K from another shell dialog replaces it. The original trigger
    // survives that transition, the focused control inside the dialog does not.
    if (panel === null) invoker.current = from;
    setPanel('palette');
  }, [panel]);
  function controls(name: 'stations' | 'status') {
    return {
      open: panel === name,
      onCloseAutoFocus(event: Event) {
        // Radix restores focus asynchronously, after a replacement dialog
        // may already have focused its input.
        if (document.activeElement?.closest('[role="dialog"]')) event.preventDefault();
      },
      onOpenChange(open: boolean) {
        if (open && document.activeElement instanceof HTMLElement) {
          invoker.current = document.activeElement;
        }
        setPanel(open ? name : null);
      },
    };
  }
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (panel !== 'palette') {
          openPalette(document.activeElement instanceof HTMLElement ? document.activeElement : null);
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [openPalette, panel]);

  const { pathname } = useLocation();
  const channel = workspaceForPathname(pathname);
  const stage = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const main = stage.current!;
    main.scrollTop = 0;
    main.scrollLeft = 0;
    if (!main.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const arrival = main.animate([
      { opacity: 0.45, transform: 'scale(.985)' },
      { opacity: 1, transform: 'scale(1)' },
    ], { duration: 210, easing: 'cubic-bezier(.16,.74,.24,1)' });
    return () => arrival.cancel();
  }, [pathname]);
  return (
    <div className="td-shell bg-surface-0 text-text-primary">
      <a
        href="#td-main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-surface-3 focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <ScopeUrlSync />
      <ScopeBar
        channel={channel}
        navigation={<NavRail dialog={{ channel, ...controls('stations') }} />}
        monitor={(annotation) => <SourceMonitor annotation={annotation} {...controls('status')} />}
        onOpenPalette={openPalette}
      />
      <main ref={stage} id="td-main" aria-label="Active workspace" tabIndex={-1}>
        <Outlet />
      </main>
      {panel === 'palette' && (
        <Suspense fallback={null}>
          <CommandPalette
            open
            onOpenChange={(open) => setPanel(open ? 'palette' : null)}
            onReturnFocus={() => {
              const target = invoker.current;
              (target?.isConnected && target !== document.body
                ? target
                : document.getElementById('td-main'))?.focus({ preventScroll: true });
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
