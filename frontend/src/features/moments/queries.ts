import { useMutation, useQueryClient } from '@tanstack/react-query';
import { momentsApi } from '../../api';
import type { MomentRead, MomentUpdate, PassageSave } from '../../api';
import { PROFILE_KEY } from '../../hooks/useProfile';
import { shareKeys } from '../shares/queries';

export const momentKeys = {
  all: ['moments'] as const,
  feed: ['moments', 'feed'] as const,
  video: (videoId: string) => ['moments', 'video', videoId] as const,
};

/**
 * Moment changes can affect the feed, a video's list, the library counts, and
 * what shared links show: links read moments live, so a cached preview would
 * show the old note or AI line.
 */
function useInvalidateMoments() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: momentKeys.all });
    void queryClient.invalidateQueries({ queryKey: ['library'] });
    void queryClient.invalidateQueries({ queryKey: shareKeys.publicAll });
  };
}

export function useUpdateMoment() {
  const invalidate = useInvalidateMoments();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: MomentUpdate }) => momentsApi.update(id, body),
    onSuccess: invalidate,
  });
}

/** Deleting a moment also ends its link, so the link marks refresh too. */
export function useDeleteMoment() {
  const invalidate = useInvalidateMoments();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => momentsApi.remove(id),
    onSuccess: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: shareKeys.all });
    },
  });
}

export function useRequestAi() {
  const invalidate = useInvalidateMoments();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => momentsApi.requestAi(id),
    onSuccess: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: PROFILE_KEY });
    },
  });
}

export function useResolveMoment() {
  const invalidate = useInvalidateMoments();
  return useMutation({
    mutationFn: ({ id, videoId }: { id: number; videoId: string }) => momentsApi.resolve(id, videoId),
    onSuccess: invalidate,
  });
}

export function useSavePassage() {
  const invalidate = useInvalidateMoments();
  return useMutation({ mutationFn: (body: PassageSave) => momentsApi.savePassage(body), onSuccess: invalidate });
}

/** Moments still waiting on background work, so lists keep polling. */
export function hasPendingWork(moments: MomentRead[] | undefined): boolean {
  return Boolean(moments?.some(moment =>
    moment.resolve_status === 'resolving' ||
    moment.ai_status === 'queued' ||
    moment.ai_status === 'waiting_transcript'));
}

/** Extra lead-in for moments, on top of the player's own 2 seconds. */
const MOMENT_LEAD_SECONDS = 3;

/**
 * Where playing a moment starts: a few seconds before it was saved, so the
 * sentence is heard coming in. The moment's time itself is `at_seconds`.
 */
export function playFrom(moment: Pick<MomentRead, 'at_seconds'>): number {
  return Math.max(0, moment.at_seconds - MOMENT_LEAD_SECONDS);
}
