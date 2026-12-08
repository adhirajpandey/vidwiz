import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sharesApi } from '../../api';
import { useSignedIn } from '../../hooks/useSignedIn';

export const shareKeys = {
  all: ['shares'] as const,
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
