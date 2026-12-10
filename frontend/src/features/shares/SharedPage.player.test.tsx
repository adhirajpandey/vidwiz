// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharesApi } from '../../api';
import type { PublicShare } from '../../api';
import type { PlayerOptions } from '../../components/wiz/YouTubePlayer';
import { TooltipProvider } from '../../components/ui/Tooltip';
import SharedPage from './SharedPage';

// The real player against a fake YouTube API, so these check where playback actually starts.
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => false }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('../../components/PageTitle', () => ({ default: () => null }));

let options: PlayerOptions;
const seekTo = vi.fn();
const playVideo = vi.fn();
beforeEach(() => {
  window.YT = { Player: class {
    seekTo = seekTo; playVideo = playVideo; getPlayerState = () => 2; destroy = vi.fn();
    constructor(_element: HTMLElement, value: PlayerOptions) { options = value; }
  } };
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(sharesApi, 'view').mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); delete window.YT; vi.restoreAllMocks(); seekTo.mockReset(); playVideo.mockReset(); });

const share = (kind: PublicShare['kind']): PublicShare => ({
  kind,
  sharer_name: 'Riya',
  viewer_is_owner: false,
  created_at: '2026-12-09T01:18:33+0530',
  video: { video_id: 'dQw4w9WgXcQ', title: 'How UPI settles a payment', channel: null, duration_seconds: 1800.0, overview: null },
  moments: [{ at_seconds: 754, quote: null, quote_start_seconds: null, ai_text: 'Settlement runs in batches', note: null }],
  preview: { title: '12:34 · How UPI settles a payment', description: '', image_url: '', image_width: 1280, image_height: 720 },
});

async function open(data: PublicShare) {
  vi.spyOn(sharesApi, 'getPublic').mockResolvedValue(data);
  render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
    <MemoryRouter initialEntries={['/s/AbC_12-xYz9']}><Routes><Route path="/s/:token" element={<SharedPage />} /></Routes></MemoryRouter>
  </TooltipProvider></QueryClientProvider>);
  await screen.findByText('Settlement runs in batches');
  await act(async () => {});
  act(() => options.events.onReady());
}

it('cues and plays a moment from five seconds before it', async () => {
  await open(share('moment'));
  expect(options.playerVars.start).toBe(749);
  expect(seekTo).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Play the moment' }));
  expect(seekTo).toHaveBeenLastCalledWith(749, true);
  expect(playVideo).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Play again' }));
  expect(seekTo).toHaveBeenLastCalledWith(749, true);
  fireEvent.click(screen.getByRole('button', { name: 'Play from 12:34' }));
  expect(seekTo).toHaveBeenLastCalledWith(749, true);
});

it('plays a video share’s moments from the same lead-in', async () => {
  await open(share('video'));
  expect(options.playerVars).not.toHaveProperty('start');
  fireEvent.click(screen.getByRole('button', { name: 'Play from 12:34' }));
  expect(seekTo).toHaveBeenCalledExactlyOnceWith(749, true);
});
