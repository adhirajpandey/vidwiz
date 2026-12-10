import { apiRequest } from './fetch';
import type { KeyPoint, MomentRead } from './types';

export type ShareKind = 'moment' | 'video';

/** The owner's view of a link. `shared_at` is set on the first Copy or Share. */
export interface Share {
  token: string;
  kind: ShareKind;
  moment_id: number | null;
  video_id: string;
  include_notes: boolean;
  view_count: number;
  created_at: string;
  shared_at: string | null;
}

export interface PublicMoment {
  at_seconds: number;
  quote: string | null;
  quote_start_seconds: number | null;
  /** Only when the AI line is ready. */
  ai_text: string | null;
  /** Only when the sharer includes notes. */
  note: string | null;
}

/** What anyone with the link sees. Never carries internal IDs. */
export interface PublicShare {
  kind: ShareKind;
  /** First name only, or "Someone". */
  sharer_name: string;
  viewer_is_owner: boolean;
  created_at: string;
  video: {
    video_id: string;
    title: string | null;
    channel: string | null;
    duration_seconds: number | null;
    /** Video shares only, once the overview is ready. */
    overview: { summary: string | null; key_points: KeyPoint[] } | null;
  };
  /** One for a moment share; the sharer's moments in video order for a video share. */
  moments: PublicMoment[];
  /** The chat app preview the Worker writes into the page's meta tags. */
  preview: { title: string; description: string; image_url: string; image_width: number; image_height: number };
}

export type ShareTarget = { moment_id: number } | { video_id: string };

export type ShareSaveResult =
  | { kind: 'moment'; moment: MomentRead; merged: boolean }
  | { kind: 'video'; video_id: string };

export const sharesApi = {
  /** Get-or-create: returns the live link when one exists. */
  create: (target: ShareTarget) => apiRequest<Share>('POST', '/shares', { body: target }),
  /** Live links that were copied or sent, newest first. */
  list: (videoId?: string) => apiRequest<{ items: Share[] }>('GET', '/shares', { params: { video_id: videoId } }),
  update: (token: string, body: { include_notes?: boolean; shared?: true }) =>
    apiRequest<Share>('PATCH', `/shares/${encodeURIComponent(token)}`, { body }),
  stop: (token: string) => apiRequest<void>('DELETE', `/shares/${encodeURIComponent(token)}`),
  /**
   * Saves a shared moment or video to the signed-in viewer's library. A `401`
   * is left to the caller, which sends the viewer to log in and back.
   */
  save: (token: string) =>
    apiRequest<ShareSaveResult>('POST', `/shares/${encodeURIComponent(token)}/save`, { skipSessionExpiry: true }),
  /** The public read. Sends the session when there is one, so the owner is recognised. */
  getPublic: (token: string) => apiRequest<PublicShare>('GET', `/public/shares/${encodeURIComponent(token)}`),
  /** Counts one open. Never for the owner, who the API recognises by the session. */
  view: (token: string) => apiRequest<void>('POST', `/public/shares/${encodeURIComponent(token)}/views`),
};
