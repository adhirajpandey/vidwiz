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
