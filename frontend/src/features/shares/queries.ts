import { useCallback, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sharesApi } from '../../api';
import type { Share, ShareTarget } from '../../api';
import { useSignedIn } from '../../hooks/useSignedIn';

export const shareKeys = {
  all: ['shares'] as const,
  /** The owner's live links that were copied or sent. */
  list: ['shares', 'list'] as const,
  /** Every cached public read: what links show depends on the moments. */
  publicAll: ['shares', 'public'] as const,
  /** Both cached reads of one link. */
  publicToken: (token: string) => ['shares', 'public', token] as const,
  /** Signed-in and signed-out reads differ (`viewer_is_owner`), so they are cached apart. */
  public: (token: string, signedIn: boolean) => ['shares', 'public', token, signedIn ? 'user' : 'guest'] as const,
};

/**
 * The public read for a link, with the session when there is one. The app's
 * default retries skip a `404`, which means the link ended or never existed.
 */
export function usePublicShare(token: string | null) {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: shareKeys.public(token ?? '', signedIn),
    queryFn: () => sharesApi.getPublic(token!),
    enabled: Boolean(token),
  });
}

/** Reads a link again, when an action finds it changed: ended, or the viewer's own. */
export function useReloadPublicShare() {
  const queryClient = useQueryClient();
  return useCallback((token: string) => void queryClient.invalidateQueries({ queryKey: shareKeys.publicToken(token) }), [queryClient]);
}

/** Saves a shared moment or video to the viewer's library. */
export function useSaveShare() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => sharesApi.save(token),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['moments'] });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
    },
  });
}

export interface SharesIndex {
  moments: Map<number, Share>;
  videos: Map<string, Share>;
  byToken: Map<string, Share>;
}

const EMPTY: SharesIndex = { moments: new Map(), videos: new Map(), byToken: new Map() };
// Every shared row reads the same list, so it is indexed once per response.
const indexes = new WeakMap<Share[], SharesIndex>();

function indexShares(items: Share[]): SharesIndex {
  const cached = indexes.get(items);
  if (cached) return cached;
  const index: SharesIndex = { moments: new Map(), videos: new Map(), byToken: new Map() };
  for (const share of items) {
    index.byToken.set(share.token, share);
    if (share.kind === 'moment' && share.moment_id !== null) index.moments.set(share.moment_id, share);
    if (share.kind === 'video') index.videos.set(share.video_id, share);
  }
  indexes.set(items, index);
  return index;
}

/**
 * The signed-in user's live links that were copied or sent, by moment, video
 * and token, for the link marks. `loaded` says the list has been read at least once.
 */
export function useShares(): SharesIndex & { loaded: boolean } {
  const signedIn = useSignedIn();
  const query = useQuery({ queryKey: shareKeys.list, queryFn: () => sharesApi.list(), enabled: signedIn, staleTime: 30_000 });
  const items = query.data?.items;
  const loaded = query.isFetched;
  return useMemo(() => ({ ...(items ? indexShares(items) : EMPTY), loaded }), [items, loaded]);
}

/**
 * Refreshes the owner's list and every cached public read. A change to a link
 * shows on its page (notes, ended) and in the marks.
 */
export function useInvalidateShares() {
  const queryClient = useQueryClient();
  return useCallback(() => void queryClient.invalidateQueries({ queryKey: shareKeys.all }), [queryClient]);
}

/**
 * Opens the sheet's link. A moment or video is get-or-create, so the token
 * exists before the tap that copies it. A link known only by its token, and
 * missing from the owner's list of copied or sent links, is marked shared,
 * which also returns it: its owner reached it by its address, so it left the
 * sheet somehow.
 */
export function useOpenShare() {
  const invalidate = useInvalidateShares();
  return useMutation({
    mutationFn: (target: ShareTarget | { token: string }) =>
      'token' in target ? sharesApi.update(target.token, { shared: true }) : sharesApi.create(target),
    onSuccess: (_share, target) => { if ('token' in target) invalidate(); },
  });
}

/** Includes or hides notes, or marks the link as copied or sent. */
export function useUpdateShare() {
  const invalidate = useInvalidateShares();
  return useMutation({
    mutationFn: ({ token, body }: { token: string; body: { include_notes?: boolean; shared?: true } }) => sharesApi.update(token, body),
    onSuccess: invalidate,
  });
}

/** Ends a link for good. */
export function useStopShare() {
  const invalidate = useInvalidateShares();
  return useMutation({ mutationFn: (token: string) => sharesApi.stop(token), onSuccess: invalidate });
}
