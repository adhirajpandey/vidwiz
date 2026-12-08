import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sharesApi } from '../../api';

export const shareKeys = {
  all: ['shares'] as const,
  public: (token: string) => ['shares', 'public', token] as const,
};

/** The public read for a link. A `404` means the link ended or never existed, so it isn't retried. */
export function usePublicShare(token: string | null) {
  return useQuery({
    queryKey: shareKeys.public(token ?? ''),
    queryFn: () => sharesApi.getPublic(token!),
    enabled: Boolean(token),
    retry: false,
  });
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
