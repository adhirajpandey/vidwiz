// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharesApi } from '../../api';
import { SESSION_EXPIRED_EVENT } from '../../api/session';
import type { Share } from '../../api';
import { cueSecond, markLabel, parseApiDate, sharedLine, shareUrl, youtubeShareUrl } from './shareLinks';

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('share links', () => {
  it('cues five seconds early, never before the start', () => {
    expect(cueSecond(754)).toBe(749);
    expect(cueSecond(754.9)).toBe(749);
    expect(cueSecond(3)).toBe(0);
  });

  it('builds the page link from the current origin', () => {
    expect(shareUrl('AbC_12-xYz9')).toBe(`${window.location.origin}/s/AbC_12-xYz9`);
  });

  it('opens YouTube at the lead-in', () => {
    expect(youtubeShareUrl('dQw4w9WgXcQ', 754)).toBe('https://youtu.be/dQw4w9WgXcQ?t=749');
    expect(youtubeShareUrl('dQw4w9WgXcQ', 2)).toBe('https://youtu.be/dQw4w9WgXcQ?t=0');
    expect(youtubeShareUrl('dQw4w9WgXcQ')).toBe('https://youtu.be/dQw4w9WgXcQ');
  });
});

describe('share dates and counts', () => {
  const share = (overrides: Partial<Share>): Share => ({
    token: 'AbC_12-xYz9', kind: 'moment', moment_id: 7, video_id: 'dQw4w9WgXcQ', include_notes: false, view_count: 0,
    created_at: '2026-12-01T09:00:00+0000', shared_at: null, ...overrides,
  });

  it('reads API offsets written without a colon', () => {
    expect(parseApiDate('2026-12-09T01:18:33+0530').toISOString()).toBe('2026-12-08T19:48:33.000Z');
    expect(parseApiDate('2026-12-09T01:18:33-0130').toISOString()).toBe('2026-12-09T02:48:33.000Z');
    expect(parseApiDate('2026-12-09T01:18:33+05:30').toISOString()).toBe('2026-12-08T19:48:33.000Z');
    expect(parseApiDate('2026-12-09T01:18:33.120Z').toISOString()).toBe('2026-12-09T01:18:33.120Z');
  });

  it('says when the link was shared and how often it was opened', () => {
    // Local noon, so the day doesn't depend on the time zone the tests run in.
    const noon = (month: number, day: number) => new Date(2026, month, day, 12).toISOString();
    expect(sharedLine(share({ shared_at: noon(11, 4), view_count: 3 }))).toBe('Shared 4 Dec · opened 3 times');
    expect(sharedLine(share({ shared_at: noon(8, 15), view_count: 1 }))).toBe('Shared 15 Sep · opened 1 time');
    expect(sharedLine(share({ created_at: noon(0, 2) }))).toBe('Shared 2 Jan · opened 0 times');
  });

  it('labels the link mark with the open count', () => {
    expect(markLabel(share({ view_count: 1 }))).toBe('Shared · opened 1 time');
    expect(markLabel(share({ view_count: 12 }))).toBe('Shared · opened 12 times');
  });
});

describe('sharesApi.save', () => {
  it('leaves an expired session to the page instead of the global redirect', async () => {
    const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 }));
    localStorage.setItem('token', `header.${payload}.signature`);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
    const expired = vi.fn();
    window.addEventListener(SESSION_EXPIRED_EVENT, expired);
    await expect(sharesApi.save('AbC_12-xYz9')).rejects.toMatchObject({ response: { status: 401 } });
    expect(expired).not.toHaveBeenCalled();
    window.removeEventListener(SESSION_EXPIRED_EVENT, expired);
  });
});
