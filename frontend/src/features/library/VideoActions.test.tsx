// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { libraryApi, sharesApi } from '../../api';
import type { LibraryVideo, Share } from '../../api';
import VideoActions from './VideoActions';
import VideoRow from './VideoRow';

const success = vi.hoisted(() => vi.fn());

vi.mock('../../api', () => ({
  libraryApi: { remove: vi.fn() },
  momentsApi: {},
  sharesApi: { list: vi.fn(async () => ({ items: [] })), create: vi.fn(() => new Promise(() => undefined)), getPublic: vi.fn() },
}));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => true }));
vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ success, error: vi.fn() }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.mocked(sharesApi.list).mockResolvedValue({ items: [] }); });

const shared: Share = {
  token: 'AbC_12-xYz9', kind: 'video', moment_id: null, video_id: 'aaaaaaaaaaa', include_notes: false, view_count: 1,
  created_at: '2026-12-04T01:18:33+0530', shared_at: '2026-12-04T01:18:40+0530',
};

function setup(counts: Pick<LibraryVideo, 'moment_count' | 'chat_count'>) {
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
    <VideoActions video={{ video_id: 'aaaaaaaaaaa', title: 'Test video', ...counts } as LibraryVideo} />
  </QueryClientProvider>);
  return user;
}

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Video actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
  await screen.findByRole('dialog');
}

it('states what will be deleted and waits for confirmation', async () => {
  vi.mocked(libraryApi.remove).mockResolvedValue({ message: 'Removed' });
  const user = setup({ moment_count: 4, chat_count: 1 });
  await openDialog(user);
  expect(screen.getByText("This permanently deletes your 4 moments and 1 chat for this video. You can't undo this.")).toBeTruthy();
  expect(libraryApi.remove).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(libraryApi.remove).toHaveBeenCalledWith('aaaaaaaaaaa'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(success).toHaveBeenCalledWith('Video deleted');
});

it('uses plain copy for a video with no moments or chats', async () => {
  const user = setup({ moment_count: 0, chat_count: 0 });
  await openDialog(user);
  expect(screen.getByText('This removes the video from your library.')).toBeTruthy();
});

it('starts on Cancel and restores focus when dismissed', async () => {
  const user = setup({ moment_count: 1, chat_count: 0 });
  await openDialog(user);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' })));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Video actions' }));
  expect(libraryApi.remove).not.toHaveBeenCalled();
});

it('keeps the dialog open after a failed delete so it can be retried', async () => {
  vi.mocked(libraryApi.remove).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ message: 'Removed' });
  const user = setup({ moment_count: 1, chat_count: 0 });
  await openDialog(user);
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('offers Share video, a separator, then Delete, and opens the sheet', async () => {
  const user = setup({ moment_count: 1, chat_count: 0 });
  const actions = screen.getByRole('button', { name: 'Video actions' });
  await user.click(actions);
  const menu = screen.getByRole('menu');
  expect([...menu.children].map(item => item.getAttribute('role') === 'separator' ? '---' : item.textContent)).toEqual(['Share video', '---', 'Delete']);
  await user.click(screen.getByRole('menuitem', { name: 'Share video' }));
  expect(await screen.findByRole('dialog', { name: 'Share video' })).toBeTruthy();
  expect(sharesApi.create).toHaveBeenCalledWith({ video_id: 'aaaaaaaaaaa' });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(actions);
});

it('marks a shared video left of the menu, and the mark opens the sheet', async () => {
  vi.mocked(sharesApi.list).mockResolvedValue({ items: [shared] });
  const user = setup({ moment_count: 1, chat_count: 0 });
  const mark = await screen.findByRole('button', { name: 'Shared · opened 1 time. Manage link' });
  expect(mark.nextElementSibling).toBe(screen.getByRole('button', { name: 'Video actions' }));
  await user.click(mark);
  expect(await screen.findByRole('dialog', { name: 'Share video' })).toBeTruthy();
});

it('shows no mark for a video that is not shared', async () => {
  setup({ moment_count: 1, chat_count: 0 });
  await waitFor(() => expect(sharesApi.list).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: /Manage link$/ })).toBeNull();
});

describe('VideoRow', () => {
  const video = { video_id: 'aaaaaaaaaaa', title: 'Test video', moment_count: 0, chat_count: 0, last_activity_at: '2026-12-04T01:18:33+0530', transcript_status: 'ready', metadata: null, latest_moment: null } as unknown as LibraryVideo;
  const renderRow = (actions?: ReturnType<typeof VideoActions>) => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><VideoRow video={video} actions={actions} /></MemoryRouter></QueryClientProvider>);

  it('puts the actions and the mark in their own column beside the link', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [shared] });
    renderRow(<VideoActions video={video} />);
    const link = screen.getByRole('link');
    const mark = await screen.findByRole('button', { name: /Manage link$/ });
    expect(link.contains(mark)).toBe(false);
    expect(link.className).not.toContain('pr-11');
    // One row of two columns: the link, then the actions, never stacked over each other.
    const column = link.parentElement!.nextElementSibling!;
    expect(link.parentElement!.parentElement!.className).toContain('flex');
    expect(column.contains(mark)).toBe(true);
    expect(column.contains(screen.getByRole('button', { name: 'Video actions' }))).toBe(true);
  });

  it('is a plain link without actions', () => {
    renderRow();
    const link = screen.getByRole('link');
    expect(link.className).toContain('hover:bg-muted');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
