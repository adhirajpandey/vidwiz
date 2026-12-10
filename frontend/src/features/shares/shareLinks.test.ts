// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharesApi } from '../../api';
import { SESSION_EXPIRED_EVENT } from '../../api/session';
import { cueSecond, shareUrl, youtubeShareUrl } from './shareLinks';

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
