// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { forwardRef } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { sharesApi } from '../../api';
import type { PublicShare } from '../../api';
import AppShell from '../../app/AppShell';
import ToastProvider from '../../components/ToastProvider';
import { TooltipProvider } from '../../components/ui/Tooltip';
import SharedPage from './SharedPage';

// Real auth and the real shell, which swaps to the public shell when the session ends.
vi.mock('../../hooks/useProfile', () => ({ useProfile: () => ({ data: { name: 'Test', credits_balance: 100 } }) }));
vi.mock('../../app/CommandPalette', () => ({ default: () => null }));
vi.mock('../../components/PageTitle', () => ({ default: () => null }));
vi.mock('../../components/wiz/YouTubePlayer', () => ({ default: forwardRef(function FakePlayer() { return null; }) }));

const TOKEN = 'AbC_12-xYz9';
const share: PublicShare = {
  kind: 'moment',
  sharer_name: 'Riya',
  viewer_is_owner: false,
  created_at: '2026-12-09T01:18:33+0530',
  video: { video_id: 'dQw4w9WgXcQ', title: 'How UPI settles a payment', channel: null, duration_seconds: 1800.0, overview: null },
  moments: [{ at_seconds: 754, quote: null, quote_start_seconds: null, ai_text: 'Settlement runs in batches', note: null }],
  preview: { title: '12:34 · How UPI settles a payment', description: '', image_url: '', image_width: 1280, image_height: 720 },
};

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('sends a session that ran out while the page was open to log in and back to the save', async () => {
  const now = Date.now();
  localStorage.setItem('token', `header.${btoa(JSON.stringify({ user_id: 1, exp: Math.floor(now / 1000) + 60 }))}.signature`);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(sharesApi, 'getPublic').mockResolvedValue(share);
  vi.spyOn(sharesApi, 'view').mockResolvedValue(undefined);
  // The save itself is real, so an expired token is dropped as it goes out.
  const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[`/s/${TOKEN}`]}>
          <ToastProvider>
            <AppShell><Routes><Route path="/s/:token" element={<SharedPage />} /><Route path="*" element={null} /></Routes></AppShell>
          </ToastProvider>
          <Location />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const save = await screen.findByRole('button', { name: 'Save to VidWiz' });
  expect(screen.getByRole('button', { name: 'Account menu' })).toBeTruthy();

  // The token expires with nothing on the page re-rendering in the meantime.
  vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
  fireEvent.click(save);

  await vi.waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/login?next=${encodeURIComponent(`/s/${TOKEN}?save=1`)}`));
  expect(localStorage.getItem('token')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});
