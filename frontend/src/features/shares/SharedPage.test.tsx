// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, sharesApi } from '../../api';
import type { PublicShare, ShareSaveResult } from '../../api';
import { TooltipProvider } from '../../components/ui/Tooltip';
import { removeToken } from '../../lib/authUtils';
import SharedPage from './SharedPage';

const state = vi.hoisted(() => ({
  signedIn: false,
  wide: true,
  watch: vi.fn(),
  player: undefined as undefined | { videoId: string; start?: number; onUnavailable?: (code: number) => void },
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => state.signedIn }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ success: state.success, error: state.error }) }));
vi.mock('../../lib/authUtils', async original => ({
  ...await original<typeof import('../../lib/authUtils')>(),
  removeToken: vi.fn(),
  isAuthenticated: () => state.signedIn,
}));
vi.mock('../../components/PageTitle', () => ({
  default: ({ title }: { title: string | string[] }) => <output data-testid="title">{[title].flat().join(' · ')}</output>,
}));
vi.mock('../../components/wiz/YouTubePlayer', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    default: forwardRef<unknown, NonNullable<typeof state.player>>(function FakePlayer(props, ref) {
      state.player = props;
      useImperativeHandle(ref, () => ({ watch: state.watch, currentTime: () => null }));
      return <div data-testid="player" />;
    }),
  };
});
vi.stubGlobal('matchMedia', () => ({ matches: state.wide, addEventListener: vi.fn(), removeEventListener: vi.fn() }));

const TOKEN = 'AbC_12-xYz9';
const momentShare = (overrides: Partial<PublicShare> = {}): PublicShare => ({
  kind: 'moment',
  sharer_name: 'Riya',
  viewer_is_owner: false,
  created_at: '2026-12-09T01:18:33+0530',
  video: { video_id: 'dQw4w9WgXcQ', title: 'How UPI settles a payment', channel: 'Money Talks', duration_seconds: 1800.0, overview: null },
  moments: [{ at_seconds: 754, quote: 'The bank settles it in batches.', quote_start_seconds: 750, ai_text: 'Settlement runs in batches', note: null }],
  preview: { title: '12:34 · How UPI settles a payment', description: 'Settlement runs in batches', image_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg', image_width: 1280, image_height: 720 },
  ...overrides,
});
const videoShare = (overrides: Partial<PublicShare> = {}): PublicShare => momentShare({
  kind: 'video',
  moments: [
    { at_seconds: 120, quote: 'First quote', quote_start_seconds: 118, ai_text: 'First line', note: null },
    { at_seconds: 754, quote: 'Second quote', quote_start_seconds: 750, ai_text: null, note: 'Mine' },
  ],
  video: {
    video_id: 'dQw4w9WgXcQ', title: 'How UPI settles a payment', channel: 'Money Talks', duration_seconds: 1800.5,
    overview: { summary: 'Payments settle in batches.', key_points: [{ text: 'Batches', start_seconds: 300, end_seconds: 330 }] },
  },
  ...overrides,
});

let navigate: NavigateFunction;
function Location() {
  const location = useLocation();
  navigate = useNavigate();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function setup(share: PublicShare | Error | ((token: string) => PublicShare), path = `/s/${TOKEN}`, { strict = false } = {}) {
  if (share instanceof Error) vi.spyOn(sharesApi, 'getPublic').mockRejectedValue(share);
  else if (typeof share === 'function') vi.spyOn(sharesApi, 'getPublic').mockImplementation(async token => share(token));
  else vi.spyOn(sharesApi, 'getPublic').mockResolvedValue(share);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes><Route path="/s/:token" element={<SharedPage />} /><Route path="*" element={null} /></Routes>
          <Location />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const location = () => screen.getByTestId('location').textContent;
const notFound = () => new ApiError(new Response(null, { status: 404 }), undefined);

beforeEach(() => {
  vi.spyOn(sharesApi, 'view').mockResolvedValue(undefined);
  vi.spyOn(sharesApi, 'save').mockResolvedValue({ kind: 'moment', moment: { id: 5 }, merged: false } as ShareSaveResult);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  sessionStorage.clear();
  state.signedIn = false;
  state.wide = true;
  state.player = undefined;
});

describe('a shared moment', () => {
  it('cues the player five seconds early and plays the moment from the card', async () => {
    setup(momentShare());
    expect(await screen.findByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    expect(state.player).toMatchObject({ videoId: 'dQw4w9WgXcQ', start: 749 });
    expect(state.watch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Play the moment' }));
    // The same request as the time chip; the player's own lead-in takes it to the cue.
    expect(state.watch).toHaveBeenLastCalledWith(751);
    fireEvent.click(screen.getByRole('button', { name: 'Play again' }));
    expect(state.watch).toHaveBeenCalledTimes(2);
  });

  it('seeks with the workspace lead-in from the time chip', async () => {
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Play from 12:34' }));
    expect(state.watch).toHaveBeenCalledExactlyOnceWith(751);
  });

  it('shows the title, channel, YouTube link and the actions in order', async () => {
    setup(momentShare());
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    expect(screen.getByRole('heading', { name: 'How UPI settles a payment' })).toBeTruthy();
    expect(screen.getByText('Money Talks')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Watch on YouTube' }).getAttribute('href')).toBe('https://youtu.be/dQw4w9WgXcQ?t=749');
    expect(screen.getByRole('button', { name: 'Save to VidWiz' }).className).toContain('bg-saved');
    expect(screen.getByText('Free to sign up. You’ll come back to this page.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ask about this video' }).getAttribute('href')).toBe('/v/dQw4w9WgXcQ?t=751&tab=ask');
    expect(screen.getByTestId('title').textContent).toBe('How UPI settles a payment · Shared moment');
  });

  it('renders the note as plain text with its line breaks', async () => {
    const note = 'Read this first\nthen https://example.com/phish';
    setup(momentShare({ moments: [{ at_seconds: 754, quote: null, quote_start_seconds: null, ai_text: null, note }] }));
    const text = await screen.findByText((_, element) => element?.tagName === 'P' && element.textContent === note);
    expect(text.className).toContain('whitespace-pre-wrap');
    expect(within(text).queryByRole('link')).toBeNull();
    expect(screen.getByText('Riya', { selector: 'p' })).toBeTruthy();
  });

  it('says Saved moment when the moment has no text', async () => {
    setup(momentShare({ moments: [{ at_seconds: 754, quote: null, quote_start_seconds: null, ai_text: null, note: null }] }));
    expect(await screen.findByText('Saved moment')).toBeTruthy();
  });

  it('gives the Ask link a guest ID before it opens for a signed-out visitor', async () => {
    setup(momentShare());
    fireEvent.click(await screen.findByRole('link', { name: 'Ask about this video' }));
    expect(sessionStorage.getItem('guestSessionId')).toMatch(/^[0-9a-f-]{36}$/);
    expect(location()).toBe('/v/dQw4w9WgXcQ?t=751&tab=ask');
  });

  it('keeps an existing guest ID and sets none when signed in', async () => {
    sessionStorage.setItem('guestSessionId', 'guest-1');
    setup(momentShare());
    fireEvent.click(await screen.findByRole('link', { name: 'Ask about this video' }));
    expect(sessionStorage.getItem('guestSessionId')).toBe('guest-1');
    cleanup();
    sessionStorage.clear();
    state.signedIn = true;
    setup(momentShare());
    fireEvent.click(await screen.findByRole('link', { name: 'Ask about this video' }));
    expect(sessionStorage.getItem('guestSessionId')).toBeNull();
  });

  it('offers a Report email with the link', async () => {
    setup(momentShare());
    const report = await screen.findByRole('link', { name: 'Report' });
    const href = report.getAttribute('href')!;
    expect(href.startsWith('mailto:support@vidwiz.online?')).toBe(true);
    const params = new URLSearchParams(href.split('?')[1]);
    expect(params.get('subject')).toBe('Report a shared link');
    expect(params.get('body')).toBe(`${window.location.origin}/s/${TOKEN}`);
  });

  it('lays out the same content on phones with the player pinned', async () => {
    state.wide = false;
    setup(momentShare());
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    expect(screen.getByTestId('player').parentElement!.className).toContain('sticky');
    expect(screen.getByRole('button', { name: 'Play the moment' })).toBeTruthy();
  });
});

describe('a shared video', () => {
  it('lists every moment, each seeking the player, and the overview', async () => {
    setup(videoShare());
    expect(await screen.findByRole('heading', { name: 'Riya shared 2 moments' })).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Shared moments' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(state.player?.start).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Play the moment' })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: 'Play from 12:34' }));
    expect(state.watch).toHaveBeenLastCalledWith(751);
    expect(screen.getByRole('heading', { name: 'Overview' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play from 5:00' }));
    expect(state.watch).toHaveBeenLastCalledWith(300);
    expect(screen.getByRole('button', { name: 'Save to VidWiz' }).className).toContain('bg-accent');
    expect(screen.getByRole('link', { name: 'Watch on YouTube' }).getAttribute('href')).toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(screen.getByRole('link', { name: 'Ask about this video' }).getAttribute('href')).toBe('/v/dQw4w9WgXcQ?tab=ask');
    expect(screen.getByTestId('title').textContent).toBe('How UPI settles a payment · Shared video');
  });

  it('names a video without moments', async () => {
    setup(videoShare({ moments: [] }));
    expect(await screen.findByRole('heading', { name: 'Riya shared a video' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Shared moments' })).toBeNull();
  });

  it('says 1 moment for one', async () => {
    setup(videoShare({ moments: [videoShare().moments[0]] }));
    expect(await screen.findByRole('heading', { name: 'Riya shared 1 moment' })).toBeTruthy();
  });
});

describe('a video that cannot play here', () => {
  it('makes Watch on YouTube the main action and hides Play', async () => {
    setup(momentShare());
    await screen.findByRole('button', { name: 'Play the moment' });
    act(() => state.player!.onUnavailable!(150));
    expect(screen.getByText('This video doesn’t play here. Watch it on YouTube.').getAttribute('role')).toBe('status');
    expect(screen.queryByRole('button', { name: 'Play the moment' })).toBeNull();
    const watch = screen.getAllByRole('link', { name: 'Watch on YouTube' });
    expect(watch).toHaveLength(1);
    expect(watch[0].className).toContain('bg-accent');
    expect(watch[0].getAttribute('href')).toBe('https://youtu.be/dQw4w9WgXcQ?t=749');
    const save = screen.getByRole('button', { name: 'Save to VidWiz' });
    expect(save.className).toContain('bg-card');
    expect(watch[0].compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The moment's text stays.
    expect(screen.getByText('Settlement runs in batches')).toBeTruthy();
  });

  it('shows the times as labels, since the player no longer plays', async () => {
    setup(videoShare());
    await screen.findByRole('button', { name: 'Play from 12:34' });
    act(() => state.player!.onUnavailable!(150));
    expect(screen.queryAllByRole('button', { name: /^Play from / })).toEqual([]);
    const list = screen.getByRole('list', { name: 'Shared moments' });
    expect(within(list).getByText('2:00')).toBeTruthy();
    expect(within(list).getByText('12:34')).toBeTruthy();
    expect(screen.getByText('5:00')).toBeTruthy();
  });

  it('shows the moment’s time as a label too', async () => {
    setup(momentShare());
    await screen.findByRole('button', { name: 'Play from 12:34' });
    act(() => state.player!.onUnavailable!(101));
    expect(screen.queryByRole('button', { name: 'Play from 12:34' })).toBeNull();
    expect(screen.getByText('12:34')).toBeTruthy();
  });
});

describe('links that do not load', () => {
  it('says an ended link is no longer available', async () => {
    setup(notFound());
    expect(await screen.findByRole('heading', { name: 'This link is no longer available' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to VidWiz' }).getAttribute('href')).toBe('/');
    expect(screen.getByTestId('title').textContent).toBe('Link unavailable');
  });

  it('does not ask the API about a malformed token', () => {
    setup(momentShare(), '/s/too-short');
    expect(screen.getByRole('heading', { name: 'This link is no longer available' })).toBeTruthy();
    expect(sharesApi.getPublic).not.toHaveBeenCalled();
  });

  it('offers a retry when the read fails', async () => {
    setup(new TypeError('Failed to fetch'));
    expect(await screen.findByText('The shared moment did not load')).toBeTruthy();
    expect(screen.getByText('Check your connection and try again.')).toBeTruthy();
    expect(screen.getByTestId('title').textContent).toBe('Shared moment');
  });
});

describe('open counts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  // Lets the read resolve without moving the clock.
  const settle = async () => { for (let step = 0; step < 5; step += 1) await act(() => vi.advanceTimersByTimeAsync(0)); };

  it('counts one open after two visible seconds, once per tab', async () => {
    setup(momentShare());
    await settle();
    expect(screen.getByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(1999));
    expect(sharesApi.view).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(sharesApi.view).toHaveBeenCalledExactlyOnceWith(TOKEN);
    cleanup();
    setup(momentShare());
    await settle();
    expect(screen.getByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(5000));
    expect(sharesApi.view).toHaveBeenCalledOnce();
  });

  it('sends nothing when the visitor leaves before two seconds', async () => {
    setup(momentShare());
    await settle();
    expect(screen.getByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(1999));
    cleanup();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(5000); });
    expect(sharesApi.view).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(`share-viewed:${TOKEN}`)).toBeNull();
  });

  it('waits while the tab is hidden and restarts the two seconds when it shows', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    setup(momentShare());
    await settle();
    expect(screen.getByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(5000));
    expect(sharesApi.view).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(1500); });
    visibility.mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(1000); });
    expect(sharesApi.view).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(2000); });
    expect(sharesApi.view).toHaveBeenCalledOnce();
  });

  it('never counts the owner', async () => {
    state.signedIn = true;
    setup(momentShare({ viewer_is_owner: true }));
    await settle();
    expect(screen.getByText('This is your link')).toBeTruthy();
    act(() => vi.advanceTimersByTime(5000));
    expect(sharesApi.view).not.toHaveBeenCalled();
  });
});

describe('the owner', () => {
  it('sees the owner bar instead of Save', async () => {
    state.signedIn = true;
    setup(momentShare({ viewer_is_owner: true }));
    expect(await screen.findByText('This is your link')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save to VidWiz' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Ask about this video' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Play the moment' })).toBeTruthy();
  });

  it('manages the link from the bar and shows the ended page once it stops', async () => {
    state.signedIn = true;
    const link = { token: TOKEN, kind: 'moment' as const, moment_id: 7, video_id: 'dQw4w9WgXcQ', include_notes: false, view_count: 4, created_at: '2026-12-04T01:18:33+0530', shared_at: '2026-12-04T01:18:40+0530' };
    vi.spyOn(sharesApi, 'list').mockResolvedValue({ items: [link] });
    vi.spyOn(sharesApi, 'stop').mockResolvedValue(undefined);
    let ended = false;
    setup(() => { if (ended) throw notFound(); return momentShare({ viewer_is_owner: true }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Manage' }));
    const sheet = await screen.findByRole('dialog', { name: 'Share moment' });
    expect(await within(sheet).findByText(/^Shared \d+ Dec · opened 4 times$/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Stop sharing' }));
    ended = true;
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm stop sharing' })).getByRole('button', { name: 'Stop sharing' }));
    expect(await screen.findByText('This link is no longer available')).toBeTruthy();
    expect(sharesApi.stop).toHaveBeenCalledExactlyOnceWith(TOKEN);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.success).toHaveBeenCalledWith('Link stopped');
    expect(screen.getByTestId('title').textContent).toBe('Link unavailable');
  });

  it('returns focus to Manage when the sheet closes', async () => {
    state.signedIn = true;
    vi.spyOn(sharesApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(sharesApi, 'update').mockResolvedValue({ token: TOKEN, kind: 'moment', moment_id: 7, video_id: 'dQw4w9WgXcQ', include_notes: false, view_count: 0, created_at: '2026-12-04T01:18:33+0530', shared_at: '2026-12-04T01:18:40+0530' });
    setup(momentShare({ viewer_is_owner: true }));
    const manage = await screen.findByRole('button', { name: 'Manage' });
    fireEvent.click(manage);
    const sheet = await screen.findByRole('dialog', { name: 'Share moment' });
    fireEvent.keyDown(sheet, { key: 'Escape' });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The dialog hands focus back after it unmounts.
    await vi.waitFor(() => expect(document.activeElement).toBe(manage));
  });

  it('does not save from a save=1 return, and drops the parameter', async () => {
    state.signedIn = true;
    setup(momentShare({ viewer_is_owner: true }), `/s/${TOKEN}?save=1`);
    await screen.findByText('This is your link');
    expect(sharesApi.save).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(location()).toBe(`/s/${TOKEN}`));
  });

  it('keeps the YouTube link when the video cannot play here', async () => {
    state.signedIn = true;
    setup(momentShare({ viewer_is_owner: true }));
    await screen.findByText('This is your link');
    act(() => state.player!.onUnavailable!(150));
    expect(screen.getByText('This video doesn’t play here. Watch it on YouTube.')).toBeTruthy();
    const watch = screen.getAllByRole('link', { name: 'Watch on YouTube' });
    expect(watch).toHaveLength(1);
    expect(watch[0].getAttribute('href')).toBe('https://youtu.be/dQw4w9WgXcQ?t=749');
    expect(screen.queryByRole('button', { name: 'Save to VidWiz' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Ask about this video' })).toBeNull();
  });
});

describe('saving', () => {
  const next = encodeURIComponent(`/s/${TOKEN}?save=1`);

  it('sends a signed-out visitor to sign up with a next path back to the save', async () => {
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    expect(sharesApi.save).not.toHaveBeenCalled();
    expect(location()).toBe(`/signup?next=${next}`);
  });

  it('saves at once when signed in, then links to the saved moment', async () => {
    state.signedIn = true;
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    await vi.waitFor(() => expect(sharesApi.save).toHaveBeenCalledExactlyOnceWith(TOKEN));
    const saved = await screen.findByRole('link', { name: 'Saved · Open' });
    expect(saved.getAttribute('href')).toBe('/v/dQw4w9WgXcQ?m=5');
    expect(screen.queryByText('Free to sign up. You’ll come back to this page.')).toBeNull();
    expect(state.success).toHaveBeenCalledWith('Saved to your library', '', expect.objectContaining({ label: 'Open' }));
    act(() => state.success.mock.calls[0][2].onClick());
    expect(location()).toBe('/v/dQw4w9WgXcQ?m=5');
  });

  it('opens a saved video at the video', async () => {
    state.signedIn = true;
    vi.mocked(sharesApi.save).mockResolvedValue({ kind: 'video', video_id: 'dQw4w9WgXcQ' });
    setup(videoShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    expect((await screen.findByRole('link', { name: 'Saved · Open' })).getAttribute('href')).toBe('/v/dQw4w9WgXcQ');
  });

  it('saves once on return with save=1 and removes the parameter', async () => {
    state.signedIn = true;
    setup(momentShare(), `/s/${TOKEN}?save=1`, { strict: true });
    expect(await screen.findByRole('link', { name: 'Saved · Open' })).toBeTruthy();
    expect(sharesApi.save).toHaveBeenCalledExactlyOnceWith(TOKEN);
    await vi.waitFor(() => expect(location()).toBe(`/s/${TOKEN}`));
  });

  it('waits for sign-in before a save=1 save', async () => {
    setup(momentShare(), `/s/${TOKEN}?save=1`);
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    expect(sharesApi.save).not.toHaveBeenCalled();
    expect(location()).toBe(`/s/${TOKEN}?save=1`);
  });

  it('sends an expired session to log in and back to the save', async () => {
    state.signedIn = true;
    vi.mocked(sharesApi.save).mockRejectedValue(new ApiError(new Response(null, { status: 401 }), undefined));
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    await vi.waitFor(() => expect(location()).toBe(`/login?next=${next}`));
    expect(removeToken).toHaveBeenCalledOnce();
    expect(state.error).not.toHaveBeenCalled();
  });

  it('reports other failures and keeps Save', async () => {
    state.signedIn = true;
    const failure = new ApiError(new Response(null, { status: 500 }), undefined);
    vi.mocked(sharesApi.save).mockRejectedValue(failure);
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    await vi.waitFor(() => expect(state.error).toHaveBeenCalledWith(failure, 'Not saved', 'The moment could not be saved.'));
    expect(screen.getByRole('button', { name: 'Save to VidWiz' })).toBeTruthy();
    expect(location()).toBe(`/s/${TOKEN}`);
  });

  it('shows the ended state when the link ends while the page is open', async () => {
    state.signedIn = true;
    setup(momentShare());
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    vi.mocked(sharesApi.save).mockRejectedValue(notFound());
    vi.mocked(sharesApi.getPublic).mockRejectedValue(notFound());
    fireEvent.click(screen.getByRole('button', { name: 'Save to VidWiz' }));
    expect(await screen.findByRole('heading', { name: 'This link is no longer available' })).toBeTruthy();
    expect(sharesApi.getPublic).toHaveBeenCalledTimes(2);
    expect(state.error).not.toHaveBeenCalled();
  });

  it('shows the owner bar when the save finds the viewer is the sharer', async () => {
    state.signedIn = true;
    setup(momentShare());
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    const own = { error: { code: 'OWN_SHARE', message: 'This is your own share', details: null } };
    vi.mocked(sharesApi.save).mockRejectedValue(new ApiError(new Response(null, { status: 409 }), own));
    vi.mocked(sharesApi.getPublic).mockResolvedValue(momentShare({ viewer_is_owner: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save to VidWiz' }));
    expect(await screen.findByText('This is your link')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save to VidWiz' })).toBeNull();
    expect(sharesApi.getPublic).toHaveBeenCalledTimes(2);
    expect(state.error).not.toHaveBeenCalled();
  });

  it('reports a conflict that is not the viewer’s own link', async () => {
    state.signedIn = true;
    const unresolved = new ApiError(new Response(null, { status: 409 }), { error: { code: 'MOMENT_UNRESOLVED', message: 'x', details: null } });
    vi.mocked(sharesApi.save).mockRejectedValue(unresolved);
    setup(momentShare());
    fireEvent.click(await screen.findByRole('button', { name: 'Save to VidWiz' }));
    await vi.waitFor(() => expect(state.error).toHaveBeenCalledWith(unresolved, 'Not saved', 'The moment could not be saved.'));
    expect(sharesApi.getPublic).toHaveBeenCalledOnce();
  });
});

describe('moving between shares', () => {
  const OTHER = 'Zz9_xY-87Wv';
  const other = momentShare({
    sharer_name: 'Arjun',
    video: { video_id: 'oHg5SJYRHA0', title: 'Another video', channel: null, duration_seconds: 600.0, overview: null },
    moments: [{ at_seconds: 60, quote: null, quote_start_seconds: null, ai_text: 'Another line', note: null }],
  });
  const byToken = (token: string) => token === OTHER ? other : momentShare();

  it('starts each share fresh, including one loaded from the cache', async () => {
    state.signedIn = true;
    setup(byToken);
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    act(() => { void navigate(`/s/${OTHER}`); });
    await screen.findByRole('heading', { name: 'Arjun shared a moment' });
    fireEvent.click(screen.getByRole('button', { name: 'Save to VidWiz' }));
    await screen.findByRole('link', { name: 'Saved · Open' });
    fireEvent.click(screen.getByRole('button', { name: 'Play the moment' }));
    act(() => state.player!.onUnavailable!(150));
    expect(screen.getByText('This video doesn’t play here. Watch it on YouTube.')).toBeTruthy();

    // Both shares are cached now, so Back shows the first one straight away.
    act(() => { void navigate(-1); });
    expect(screen.getByRole('heading', { name: 'Riya shared a moment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save to VidWiz' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Saved · Open' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Play the moment' })).toBeTruthy();
    expect(screen.queryByText('This video doesn’t play here. Watch it on YouTube.')).toBeNull();
    expect(state.player?.videoId).toBe('dQw4w9WgXcQ');
  });

  it('saves each share returned to with save=1', async () => {
    state.signedIn = true;
    vi.mocked(sharesApi.save).mockImplementation(async token => ({ kind: 'moment', moment: { id: token === OTHER ? 9 : 5 }, merged: false }) as ShareSaveResult);
    setup(byToken);
    await screen.findByRole('heading', { name: 'Riya shared a moment' });
    act(() => { void navigate(`/s/${OTHER}?save=1`); });
    await screen.findByRole('link', { name: 'Saved · Open' });
    await vi.waitFor(() => expect(location()).toBe(`/s/${OTHER}`));
    // The first share is cached, so this reuses the page without a loading state.
    act(() => { void navigate(`/s/${TOKEN}?save=1`); });
    await vi.waitFor(() => expect(sharesApi.save).toHaveBeenCalledTimes(2));
    expect(vi.mocked(sharesApi.save).mock.calls.map(([token]) => token)).toEqual([OTHER, TOKEN]);
    await vi.waitFor(() => expect(location()).toBe(`/s/${TOKEN}`));
    expect((await screen.findByRole('link', { name: 'Saved · Open' })).getAttribute('href')).toBe('/v/dQw4w9WgXcQ?m=5');
  });
});
