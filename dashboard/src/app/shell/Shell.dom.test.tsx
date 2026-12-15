import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { useScope } from '../../data/scope/store';
import { Shell } from './Shell';

function mount(entry = '/loom?session=run-7#replay') {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}><Shell /></MemoryRouter>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useScope.getState().selectAllProjects();
});

it('previews a bearing with the keyboard and travels through the same scoped links in list mode', async () => {
  const user = mount('/loom?scope=p7&scopeLabel=Alpha&session=run-7#replay');
  const opener = screen.getByRole('button', { name: /Open workspaces, currently Loom/ });
  expect(screen.queryByRole('navigation')).toBeNull();
  await user.click(opener);
  const nav = within(screen.getByRole('navigation', { name: 'Workspaces' }));
  const loom = nav.getByRole('link', { name: 'Loom' });
  expect(loom.getAttribute('href')).toBe('/loom?scope=p7&scopeLabel=Alpha&session=run-7#replay');
  await waitFor(() => expect(document.activeElement).toBe(loom));
  await user.keyboard('{End}{ArrowRight}');
  expect(document.activeElement).toBe(nav.getByRole('link', { name: 'Brain' }));
  expect(loom.getAttribute('aria-current')).toBe('page');
  await user.click(nav.getByRole('button', { name: 'List' }));
  const code = nav.getByRole('link', { name: 'Code' });
  expect(code.getAttribute('href')).toBe('/code?scope=p7&scopeLabel=Alpha');
  const workspace = screen.getByRole('main', { hidden: true });
  workspace.scrollTop = 720;
  await user.click(code);
  expect(workspace.scrollTop).toBe(0);
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(opener.getAttribute('aria-label')).toContain('Code');
});

it('opens the chosen workspace from the dial and returns focus on Escape', async () => {
  const user = mount();
  const opener = screen.getByRole('button', { name: /Open workspaces/ });
  await user.click(opener);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(opener));
  await user.click(opener);
  await user.keyboard('{ArrowRight}{Enter}');
  expect(opener.getAttribute('aria-label')).toContain('Sessions');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps a registry refusal visible without counting a failed transport as captured data', async () => {
  const user = mount();
  const trigger = await screen.findByRole('button', { name: /no source.*denied/i });
  await user.click(trigger);
  const readings = within(screen.getByRole('contentinfo', { name: 'Status' }));
  expect(readings.getByText('denied')).toBeTruthy();
  expect(readings.getByText('no source')).toBeTruthy();
  expect(readings.getByText('no stream')).toBeTruthy();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('returns keyboard and button palette requests to their own invokers', async () => {
  const user = mount();
  const theme = screen.getByRole('button', { name: 'Toggle theme' });
  theme.focus();
  await user.keyboard('{Control>}k{/Control}');
  await screen.findByRole('combobox');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(theme));
  const search = screen.getByRole('button', { name: 'Open command palette' });
  await user.click(search);
  await screen.findByRole('combobox');
  await user.keyboard('Settings{Enter}');
  await waitFor(() => expect(document.activeElement).toBe(search));
  expect(screen.getByRole('button', { name: /currently Settings/ })).toBeTruthy();
});

it('replaces the compass with the palette when the global shortcut is used during travel', async () => {
  const user = mount();
  const opener = screen.getByRole('button', { name: /Open workspaces/ });
  await user.click(opener);
  await user.keyboard('{Meta>}k{/Meta}');
  const input = await screen.findByRole('combobox');
  await waitFor(() => expect(document.activeElement).toBe(input));
  await user.keyboard('Code{Enter}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(opener.getAttribute('aria-label')).toContain('Code');
  await waitFor(() => expect(document.activeElement).toBe(opener));
});
