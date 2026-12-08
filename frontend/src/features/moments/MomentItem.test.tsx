// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { momentsApi, sharesApi } from '../../api';
import type { MomentRead, Share } from '../../api';
import { TooltipProvider } from '../../components/ui/Tooltip';
import MomentItem from './MomentItem';
import { setActiveRow } from './rowFocus';

vi.mock('../../api', async original => ({
  ...await original<typeof import('../../api')>(),
  momentsApi: { remove: vi.fn(), update: vi.fn() },
  sharesApi: { list: vi.fn(async () => ({ items: [] })), create: vi.fn(() => new Promise(() => undefined)), getPublic: vi.fn() },
}));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => true }));
vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ error: vi.fn() }) }));
vi.mock('./MomentStatus', () => ({ default: () => null }));
afterEach(() => { cleanup(); setActiveRow(null); vi.clearAllMocks(); });
function setup() {
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}><TooltipProvider><MemoryRouter><ul>
    {[1, 2].map(id => <MomentItem key={id} moment={{ id, video_id: 'aaaaaaaaaaa', at_seconds: id * 10, note: `Note ${id}`, ai_status: 'not_requested', resolve_status: 'resolved' } as MomentRead} />)}
  </ul></MemoryRouter></TooltipProvider></QueryClientProvider>);
  return user;
}

it('edits notes with Shift+Enter for a newline and Enter to save', async () => {
  vi.mocked(momentsApi.update).mockResolvedValue({ id: 1 } as MomentRead);
  const user = setup();
  await user.click(screen.getAllByRole('button', { name: 'Moment actions' })[0]);
  await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
  await user.clear(screen.getByRole('textbox'));
  await user.type(screen.getByRole('textbox'), 'First line');
  await user.keyboard('{Shift>}{Enter}{/Shift}');
  await user.type(screen.getByRole('textbox'), 'Second line');
  expect(momentsApi.update).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(momentsApi.update).toHaveBeenCalledWith(1, { note: 'First line\nSecond line' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
});

it('confirms before deleting, focuses Delete, and restores focus on Escape', async () => {
  const user = setup();
  const actions = screen.getAllByRole('button', { name: 'Moment actions' })[0];
  await user.click(actions);
  await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
  expect(momentsApi.remove).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete' })));
  await user.keyboard('{Escape}');
  expect(screen.queryByText('Delete this moment?')).toBeNull();
  expect(document.activeElement).toBe(actions);
});

it('allows only one active row and keeps a failed delete available to retry', async () => {
  vi.mocked(momentsApi.remove).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ message: 'Saved' });
  const user = setup();
  const actions = screen.getAllByRole('button', { name: 'Moment actions' });
  await user.click(actions[0]);
  await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
  expect(screen.getByRole('textbox')).toBeTruthy();
  await user.click(actions[1]);
  await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getAllByText('Delete this moment?')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(momentsApi.remove).toHaveBeenCalledWith(2);
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByText('Delete this moment?')).toBeNull());
});

it('keeps a newer delete confirmation and its focus when a pending note save finishes', async () => {
  let finish!: (value: MomentRead) => void;
  vi.mocked(momentsApi.update).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const user = setup();
  const actions = screen.getAllByRole('button', { name: 'Moment actions' })[0];
  await user.click(actions);
  await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await user.click(actions);
  await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
  const deleteButton = screen.getByRole('button', { name: 'Delete' });
  await waitFor(() => expect(document.activeElement).toBe(deleteButton));
  await act(async () => finish({ id: 1 } as MomentRead));
  expect(screen.getByText('Delete this moment?')).toBeTruthy();
  expect(document.activeElement).toBe(deleteButton);
});

describe('sharing', () => {
  const shared = (overrides: Partial<Share> = {}): Share => ({
    token: 'AbC_12-xYz9', kind: 'moment', moment_id: 1, video_id: 'aaaaaaaaaaa', include_notes: true, view_count: 3,
    created_at: '2026-12-04T01:18:33+0530', shared_at: '2026-12-04T01:18:40+0530', ...overrides,
  });

  it('offers Share first in the menu and opens the sheet', async () => {
    const user = setup();
    const actions = screen.getAllByRole('button', { name: 'Moment actions' })[0];
    await user.hover(actions);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Share, edit note or delete');
    await user.click(actions);
    const items = screen.getAllByRole('menuitem').map(item => item.textContent);
    expect(items).toEqual(['Share', 'Edit note', 'Delete']);
    await user.click(screen.getByRole('menuitem', { name: 'Share' }));
    const sheet = await screen.findByRole('dialog', { name: 'Share moment' });
    expect(sharesApi.create).toHaveBeenCalledWith({ moment_id: 1 });
    await waitFor(() => expect(document.activeElement).toBe(sheet));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(actions);
  });

  it('marks a shared moment beside its menu, and the mark opens the sheet', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [shared()] });
    const user = setup();
    const mark = await screen.findByRole('button', { name: 'Shared · opened 3 times. Manage link' });
    expect(screen.getAllByRole('button', { name: /Manage link$/ })).toHaveLength(1);
    // Beside the menu of the same row.
    expect(mark.nextElementSibling).toBe(screen.getAllByRole('button', { name: 'Moment actions' })[0]);
    await user.hover(mark);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Shared · opened 3 times');
    await user.click(mark);
    expect(await screen.findByRole('dialog', { name: 'Share moment' })).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(mark);
  });

  it('warns in the note editor when the link includes the note', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [shared(), shared({ token: 'ZZZ_12-xYz9', moment_id: 2, include_notes: false })] });
    const user = setup();
    await screen.findAllByRole('button', { name: /Manage link$/ });
    const actions = screen.getAllByRole('button', { name: 'Moment actions' });
    await user.click(actions[0]);
    await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
    expect(screen.getByText('Shown on your shared link.')).toBeTruthy();
    await user.keyboard('{Escape}');
    await user.click(actions[1]);
    await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
    expect(screen.queryByText('Shown on your shared link.')).toBeNull();
  });

  // Both moments in `setup` are on video aaaaaaaaaaa.
  const momentLink = (include_notes: boolean) => shared({ include_notes });
  const videoLink = (include_notes: boolean) => shared({ token: 'VVV_12-xYz9', kind: 'video', moment_id: null, include_notes });
  it.each([
    ['a video link with notes only', [videoLink(true)], true, 0],
    ['both links with notes', [momentLink(true), videoLink(true)], true, 1],
    ['the moment link stopped, the video link left', [videoLink(true)], true, 0],
    ['the video link stopped, the moment link left', [momentLink(true)], true, 1],
    ['a video link without notes', [videoLink(false)], false, 0],
    ['a moment link without notes and a video link with them', [momentLink(false), videoLink(true)], true, 1],
  ] as const)('with %s, warns in the note editor as the links say', async (_case, items, warned, marks) => {
    let loaded!: () => void;
    const listed = new Promise<void>(resolve => { loaded = resolve; });
    vi.mocked(sharesApi.list).mockImplementation(async () => { loaded(); return { items: [...items] }; });
    const user = setup();
    await act(async () => listed);
    await user.click(screen.getAllByRole('button', { name: 'Moment actions' })[0]);
    await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
    await waitFor(() => expect(Boolean(screen.queryByText('Shown on your shared link.'))).toBe(warned));
    // The mark stays on the moment's own link.
    expect(screen.queryAllByRole('button', { name: /Manage link$/ })).toHaveLength(marks);
  });

  it('drops the hint once both links are stopped', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [momentLink(true), videoLink(true)] });
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}><TooltipProvider><MemoryRouter><ul>
      <MomentItem moment={{ id: 1, video_id: 'aaaaaaaaaaa', at_seconds: 10, note: 'Note 1', ai_status: 'not_requested', resolve_status: 'resolved' } as MomentRead} />
    </ul></MemoryRouter></TooltipProvider></QueryClientProvider>);
    await screen.findByRole('button', { name: /Manage link$/ });
    await user.click(screen.getByRole('button', { name: 'Moment actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
    expect(screen.getByText('Shown on your shared link.')).toBeTruthy();
    for (const [items, warned] of [[[videoLink(true)], true], [[], false]] as const) {
      vi.mocked(sharesApi.list).mockResolvedValue({ items: [...items] });
      // Waits for the new list, so the check sees it.
      await act(async () => client.refetchQueries({ queryKey: ['shares', 'list'] }));
      expect(Boolean(screen.queryByText('Shown on your shared link.'))).toBe(warned);
    }
  });

  it('shows no mark or hint for a moment that is not shared', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [] });
    const user = setup();
    await waitFor(() => expect(sharesApi.list).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Manage link$/ })).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Moment actions' })[0]);
    await user.click(screen.getByRole('menuitem', { name: 'Edit note' }));
    expect(screen.queryByText('Shown on your shared link.')).toBeNull();
  });
});
