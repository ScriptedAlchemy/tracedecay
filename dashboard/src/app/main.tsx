import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import '../theme/tailwind.css';
import { installDashboardAuthentication } from '../data/auth/install.ts';
import { createDashboardQueryClient } from './queryClient.ts';
import { createDashboardRouter } from './router.tsx';
import { ScopedEventsProvider } from './runtime.tsx';

const queryClient = createDashboardQueryClient();

installDashboardAuthentication();

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('missing #root');

// Theme boot: explicit user choice wins; otherwise follow the OS.
const storedTheme = localStorage.getItem('td-theme');
if (storedTheme === 'light' || storedTheme === 'dark') {
  document.documentElement.dataset['theme'] = storedTheme;
}

const router = createDashboardRouter();

createRoot(rootEl).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ScopedEventsProvider>
        <RouterProvider router={router} />
      </ScopedEventsProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
