// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { libraryApi, momentsApi, sharesApi } from '../../api';
import type { Share } from '../../api';
import { useRemoveVideo } from '../library/queries';
import { useDeleteMoment, useRequestAi, useResolveMoment, useSavePassage, useUpdateMoment } from '../moments/queries';
import { usePublicShare, useShares, useStopShare, useUpdateShare } from './queries';

vi.mock('../../api', () => ({
  sharesApi: { list: vi.fn(), update: vi.fn(), stop: vi.fn(), getPublic: vi.fn() },
  momentsApi: { remove: vi.fn(), update: vi.fn(), requestAi: vi.fn(), resolve: vi.fn(), savePassage: vi.fn() },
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

// The app keeps reads fresh for 15 seconds; a sheet reopened within that
// window must still show the moment as it is now.
it.each([
  ['a note edit', () => useUpdateMoment(), (mutation: { mutate: (value: never) => void }) => mutation.mutate({ id: 7, body: { note: 'New note' } } as never)],
  ['an AI line request', () => useRequestAi(), (mutation: { mutate: (value: never) => void }) => mutation.mutate(7 as never)],
  ['a title resolution', () => useResolveMoment(), (mutation: { mutate: (value: never) => void }) => mutation.mutate({ id: 7, videoId: 'aaaaaaaaaaa' } as never)],
  ['a saved transcript line', () => useSavePassage(), (mutation: { mutate: (value: never) => void }) => mutation.mutate({} as never)],
] as const)('reads a shared link again after %s', async (_name, useChange, run) => {
  for (const fn of [momentsApi.update, momentsApi.requestAi, momentsApi.resolve, momentsApi.savePassage]) vi.mocked(fn).mockResolvedValue({} as never);
  vi.mocked(sharesApi.getPublic).mockResolvedValueOnce({ moments: [{ note: 'Old note' }] } as never).mockResolvedValue({ moments: [{ note: 'New note' }] } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 }, mutations: { retry: false } } });
  const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  // The sheet opens, reads the link, and closes.
  const first = renderHook(() => usePublicShare('AbC_12-xYz9'), { wrapper: wrap });
  await waitFor(() => expect(first.result.current.data?.moments[0].note).toBe('Old note'));
  first.unmount();
  const change = renderHook(() => useChange(), { wrapper: wrap });
  run(change.result.current as never);
  await waitFor(() => expect(change.result.current.isSuccess).toBe(true));
  // Reopened within the 15 seconds.
  const reopened = renderHook(() => usePublicShare('AbC_12-xYz9'), { wrapper: wrap });
  await waitFor(() => expect(reopened.result.current.data?.moments[0].note).toBe('New note'));
  expect(sharesApi.getPublic).toHaveBeenCalledTimes(2);
});
