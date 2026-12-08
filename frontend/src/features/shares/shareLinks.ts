import type { Share } from '../../api';
import { plural } from '../../lib/format';

/**
 * Seconds of lead-in before a shared moment: the same second the workspace
 * reaches with `watch(playFrom(moment))`, since `playFrom` subtracts 3 and the
 * player another 2.
 */
export const SHARE_LEAD_SECONDS = 5;

/** The second a shared moment's player is cued at, and its YouTube link starts at. */
export function cueSecond(atSeconds: number): number {
  return Math.max(0, Math.floor(atSeconds) - SHARE_LEAD_SECONDS);
}

/** The public page for a link, on the origin the app is served from. */
export function shareUrl(token: string): string {
  return `${window.location.origin}/s/${token}`;
}

/** Opens the YouTube app on phones, at the moment's lead-in when there is one. */
export function youtubeShareUrl(videoId: string, atSeconds?: number): string {
  const base = `https://youtu.be/${encodeURIComponent(videoId)}`;
  return atSeconds === undefined ? base : `${base}?t=${cueSecond(atSeconds)}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Parses an API datetime. The API writes offsets without a colon
 * (`2026-12-09T01:18:33+0530`), which some browsers reject, so one is added first.
 */
export function parseApiDate(value: string): Date {
  return new Date(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
}

/** "Shared 4 Dec · opened 3 times", on the viewer's calendar. */
export function sharedLine(share: Share): string {
  const date = parseApiDate(share.shared_at ?? share.created_at);
  return `Shared ${date.getDate()} ${MONTHS[date.getMonth()]} · opened ${plural(share.view_count, 'time')}`;
}

/** The link mark's tooltip. */
export function markLabel(share: Share): string {
  return `Shared · opened ${plural(share.view_count, 'time')}`;
}
