import { createBrowserRouter } from 'react-router';
import { RouteChunkBoundary } from './RouteChunkBoundary';
import { Shell } from './shell/Shell';
import { INDEX_WORKSPACE, WORKSPACES } from './workspaceCatalog.ts';

/**
 * The dashboard router, built once at startup from the catalog. The index route
 * shares Brain's loader, so `/` and `/brain` reuse one lazy chunk.
 */
export function createDashboardRouter() {
  return createBrowserRouter([
    {
      path: '/',
      element: <Shell />,
      children: [
        {
          index: true,
          element: <RouteChunkBoundary load={INDEX_WORKSPACE.load} />,
        },
        ...WORKSPACES.map(({ path, load }) => ({
          path,
          element: <RouteChunkBoundary load={load} />,
        })),
      ],
    },
  ]);
}
