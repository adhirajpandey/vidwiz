// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { libraryApi, momentsApi, sharesApi } from '../../api';
import type { Share } from '../../api';
import { useRemoveVideo } from '../library/queries';
import { useDeleteMoment } from '../moments/queries';
import { useShares, useStopShare, useUpdateShare } from './queries';

vi.mock('../../api', () => ({
  sharesApi: { list: vi.fn(), update: vi.fn(), stop: vi.fn() },
  momentsApi: { remove: vi.fn() },
  libraryApi: { remove: vi.fn() },
}));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => true }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const momentShare: Share = { token: 'AbC_12-xYz9', kind: 'moment', moment_id: 7, video_id: 'aaaaaaaaaaa', include_notes: true, view_count: 3, created_at: '2026-12-09T01:18:33+0530', shared_at: '2026-12-09T01:18:40+0530' };
const videoShare: Share = { ...momentShare, token: 'ZZZ_12-xYz9', kind: 'video', moment_id: null, include_notes: false };

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it('indexes live links by moment, video and token', async () => {
  vi.mocked(sharesApi.list).mockResolvedValue({ items: [momentShare, videoShare] });
  const { result } = renderHook(() => useShares(), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.moments.get(7)).toEqual(momentShare);
  expect(result.current.videos.get('aaaaaaaaaaa')).toEqual(videoShare);
  expect(result.current.byToken.get('ZZZ_12-xYz9')).toEqual(videoShare);
});

it.each([
  ['a moment delete', () => useDeleteMoment(), () => vi.mocked(momentsApi.remove).mockResolvedValue({ message: 'Deleted' }), 7],
  ['a library delete', () => useRemoveVideo(), () => vi.mocked(libraryApi.remove).mockResolvedValue({ message: 'Removed' }), 'aaaaaaaaaaa'],
] as const)('reads the links again after %s', async (_name, useDelete, stub, id) => {
  vi.mocked(sharesApi.list).mockResolvedValueOnce({ items: [momentShare] }).mockResolvedValue({ items: [] });
  stub();
  const { result } = renderHook(() => ({ shares: useShares(), remove: useDelete() }), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.shares.moments.size).toBe(1));
  (result.current.remove.mutate as (value: typeof id) => void)(id);
  await waitFor(() => expect(result.current.shares.moments.size).toBe(0));
  expect(sharesApi.list).toHaveBeenCalledTimes(2);
});

it('reads the links again after a share changes or stops', async () => {
  vi.mocked(sharesApi.list).mockResolvedValue({ items: [momentShare] });
  vi.mocked(sharesApi.update).mockResolvedValue(momentShare);
  vi.mocked(sharesApi.stop).mockResolvedValue(undefined);
  const { result } = renderHook(() => ({ shares: useShares(), update: useUpdateShare(), stop: useStopShare() }), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.shares.loaded).toBe(true));
  await result.current.update.mutateAsync({ token: momentShare.token, body: { include_notes: false } });
  await waitFor(() => expect(sharesApi.list).toHaveBeenCalledTimes(2));
  await result.current.stop.mutateAsync(momentShare.token);
  await waitFor(() => expect(sharesApi.list).toHaveBeenCalledTimes(3));
});
