// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, libraryApi, sharesApi } from '../../api';
import type { PublicShare, Share } from '../../api';
import { TooltipProvider } from '../../components/ui/Tooltip';
import ShareSheet from './ShareSheet';
import type { ShareSubject } from './ShareSheet';

const state = vi.hoisted(() => ({ touch: false, success: vi.fn(), error: vi.fn() }));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => true }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ success: state.success, error: state.error }) }));
vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' && state.touch, addEventListener: vi.fn(), removeEventListener: vi.fn() }));

const TOKEN = 'AbC_12-xYz9';
const URL = `${window.location.origin}/s/${TOKEN}`;
const share = (overrides: Partial<Share> = {}): Share => ({
  token: TOKEN, kind: 'moment', moment_id: 7, video_id: 'dQw4w9WgXcQ', include_notes: true, view_count: 3,
  created_at: '2026-12-04T01:18:33+0530', shared_at: null, ...overrides,
});
const read = (overrides: Partial<PublicShare> = {}): PublicShare => ({
  kind: 'moment',
  sharer_name: 'Riya',
  viewer_is_owner: true,
  created_at: '2026-12-04T01:18:33+0530',
  video: { video_id: 'dQw4w9WgXcQ', title: 'How UPI settles a payment', channel: 'Money Talks', duration_seconds: 1800, overview: null },
  moments: [{ at_seconds: 754, quote: 'The bank settles it in batches.', quote_start_seconds: 750, ai_text: 'Settlement runs in batches', note: 'Worth a listen' }],
  preview: { title: '12:34 · How UPI settles a payment', description: 'Riya: Worth a listen', image_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg', image_width: 1280, image_height: 720 },
  ...overrides,
});
const apiError = (status: number, code?: string) => new ApiError(new Response(null, { status }), code ? { error: { code, message: 'No', details: null } } : undefined);

let writeText: ReturnType<typeof vi.fn>;
let nativeShare: ReturnType<typeof vi.fn> | undefined;

beforeEach(() => {
  state.touch = false;
  writeText = vi.fn(async () => undefined);
  nativeShare = undefined;
  vi.spyOn(sharesApi, 'list').mockResolvedValue({ items: [] });
  vi.spyOn(sharesApi, 'create').mockResolvedValue(share());
  vi.spyOn(sharesApi, 'getPublic').mockResolvedValue(read());
  vi.spyOn(sharesApi, 'update').mockImplementation(async (_token, body) => share({ ...body.include_notes !== undefined && { include_notes: body.include_notes }, ...body.shared && { shared_at: '2026-12-09T10:00:00+0530' } }));
  vi.spyOn(sharesApi, 'stop').mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  state.success.mockReset();
  state.error.mockReset();
  Reflect.deleteProperty(navigator, 'share');
  Reflect.deleteProperty(navigator, 'canShare');
});

function withNativeShare(impl: () => Promise<void> = async () => undefined) {
  nativeShare = vi.fn(impl);
  Object.defineProperty(navigator, 'share', { configurable: true, value: nativeShare });
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
}

function OpenSheet({ subject }: { subject: ShareSubject }) {
  const [open, setOpen] = useState(true);
  return <><ShareSheet subject={subject} open={open} onOpenChange={setOpen} /><output data-testid="open">{String(open)}</output></>;
}

function setup(subject: ShareSubject = { kind: 'moment', momentId: 7, hasNote: true }) {
  const user = userEvent.setup();
  // After user-event, which installs its own clipboard.
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><TooltipProvider><OpenSheet subject={subject} /></TooltipProvider></QueryClientProvider>);
  return { user, client };
}

const dialog = () => screen.getByRole('dialog');
const ready = () => screen.findByText('In chats');

describe('opening', () => {
  it('creates the link on open and previews the public read', async () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Share moment' })).toBeTruthy();
    expect(screen.getByText('Anyone with the link can see this. Changes to the moment show up there.')).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Creating the link' })).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Include my note' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('button', { name: 'Copy link' }) as HTMLButtonElement).disabled).toBe(true);
    await ready();
    expect(sharesApi.create).toHaveBeenCalledTimes(1);
    expect(sharesApi.create).toHaveBeenCalledWith({ moment_id: 7 });
    expect(sharesApi.getPublic).toHaveBeenCalledWith(TOKEN);
    expect(screen.getByText('Riya shared a moment')).toBeTruthy();
    expect(screen.getByText('Worth a listen')).toBeTruthy();
    expect(screen.getByText('12:34 · How UPI settles a payment')).toBeTruthy();
    expect(screen.getByText('Riya: Worth a listen')).toBeTruthy();
    expect(screen.getByText(window.location.host)).toBeTruthy();
    expect(screen.queryByText(/^Shared /)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Share link' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Copy link' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
  });

  it('shares a video with its own notice and lists three moments, then the rest', async () => {
    vi.mocked(sharesApi.create).mockResolvedValue(share({ kind: 'video', moment_id: null, include_notes: false }));
    const moment = read().moments[0];
    vi.mocked(sharesApi.getPublic).mockResolvedValue(read({ kind: 'video', moments: [1, 2, 3, 4, 5].map(n => ({ ...moment, at_seconds: n * 60 })) }));
    setup({ kind: 'video', videoId: 'dQw4w9WgXcQ', title: 'How UPI settles a payment' });
    expect(screen.getByRole('dialog', { name: 'Share video' })).toBeTruthy();
    expect(screen.getByText('Anyone with the link can see this. Changes to your moments, and moments you add later, show up there.')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Include my notes' }) as HTMLInputElement).checked).toBe(false);
    await ready();
    expect(sharesApi.create).toHaveBeenCalledWith({ video_id: 'dQw4w9WgXcQ' });
    expect(screen.getByText('Riya shared 5 moments')).toBeTruthy();
    expect(screen.getAllByText('Settlement runs in batches')).toHaveLength(3);
    expect(screen.getByText('and 2 more moments')).toBeTruthy();
  });

  it('shows the date and opens once shared', async () => {
    vi.mocked(sharesApi.create).mockResolvedValue(share({ shared_at: '2026-12-04T01:18:40+0530', view_count: 1 }));
    setup();
    expect(await screen.findByText(/^Shared \d+ Dec · opened 1 time$/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop sharing' })).toBeTruthy();
  });

  it('offers a retry when the link is not created', async () => {
    vi.mocked(sharesApi.create).mockRejectedValueOnce(apiError(500));
    const { user } = setup();
    expect(await screen.findByText('The link was not created')).toBeTruthy();
    expect(screen.getByText('Check your connection and try again.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await ready();
    expect(sharesApi.create).toHaveBeenCalledTimes(2);
  });

  it('says when the preview did not load, and reads it again', async () => {
    vi.mocked(sharesApi.getPublic).mockRejectedValueOnce(apiError(500));
    const { user } = setup();
    expect(await screen.findByText('The preview did not load')).toBeTruthy();
    expect(screen.getByText('Check your connection and try again.')).toBeTruthy();
    expect(screen.queryByText('The link was not created')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await ready();
    expect(sharesApi.create).toHaveBeenCalledTimes(1);
  });

  it('says why a moment past the end of the video cannot be shared', async () => {
    vi.mocked(sharesApi.create).mockRejectedValue(apiError(409, 'MOMENT_UNRESOLVED'));
    setup();
    expect(await screen.findByText('The link was not created')).toBeTruthy();
    expect(screen.getByText('This moment is past the end of the video.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('notes', () => {
  it('turns notes off and reads the link again', async () => {
    const { user } = setup();
    await ready();
    vi.mocked(sharesApi.getPublic).mockResolvedValue(read({ moments: [{ ...read().moments[0], note: null }] }));
    await user.click(screen.getByRole('checkbox', { name: 'Include my note' }));
    expect(sharesApi.update).toHaveBeenCalledWith(TOKEN, { include_notes: false });
    await waitFor(() => expect(screen.queryByText('Worth a listen')).toBeNull());
    expect((screen.getByRole('checkbox', { name: 'Include my note' }) as HTMLInputElement).checked).toBe(false);
  });

  it('rolls back with a toast when the change fails', async () => {
    const failure = apiError(500);
    vi.mocked(sharesApi.update).mockRejectedValue(failure);
    const { user } = setup();
    await ready();
    const box = screen.getByRole('checkbox', { name: 'Include my note' }) as HTMLInputElement;
    await user.click(box);
    await waitFor(() => expect(state.error).toHaveBeenCalledWith(failure, 'Not changed', 'Your notes setting could not be saved.'));
    expect(box.checked).toBe(true);
  });

  // Answers held until the test releases them, to order overlapping requests.
  function holdUpdates() {
    const held: { body: { include_notes?: boolean; shared?: true }; resolve: (value: Share) => void; reject: (cause: unknown) => void }[] = [];
    vi.mocked(sharesApi.update).mockImplementation((_token, body) => new Promise((resolve, reject) => { held.push({ body, resolve, reject }); }));
    return held;
  }
  const box = () => screen.getByRole('checkbox', { name: 'Include my note' }) as HTMLInputElement;

  it('takes one notes change at a time', async () => {
    const held = holdUpdates();
    const { user } = setup();
    await ready();
    await user.click(box());
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(true);
    await user.click(box());
    expect(held).toHaveLength(1);
    await act(async () => held[0].resolve(share({ include_notes: false })));
    expect(box().disabled).toBe(false);
    expect(box().checked).toBe(false);
  });

  it('sends nothing while a notes change is on its way', async () => {
    withNativeShare();
    const held = holdUpdates();
    const { user } = setup();
    await ready();
    await user.click(box());
    const copyButton = screen.getByRole('button', { name: 'Copy link' }) as HTMLButtonElement;
    const shareButton = screen.getByRole('button', { name: 'Share…' }) as HTMLButtonElement;
    expect(copyButton.disabled).toBe(true);
    expect(shareButton.disabled).toBe(true);
    await user.click(copyButton);
    await user.click(shareButton);
    expect(writeText).not.toHaveBeenCalled();
    expect(nativeShare).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await act(async () => held[0].resolve(share({ include_notes: false })));
    expect(copyButton.disabled).toBe(false);
    expect(shareButton.disabled).toBe(false);
    await user.click(copyButton);
    expect(writeText).toHaveBeenCalledWith(URL);
  });

  it('blocks copying the link by hand while a notes change is on its way', async () => {
    writeText.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    const held = holdUpdates();
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    const field = await screen.findByRole('textbox', { name: 'Share link' });
    await user.click(box());
    expect(fireEvent.copy(field)).toBe(false);
    expect(held.map(call => call.body)).toEqual([{ include_notes: false }]);
    await act(async () => held[0].resolve(share({ include_notes: false })));
    expect(fireEvent.copy(field)).toBe(true);
    await waitFor(() => expect(held.map(call => call.body)).toEqual([{ include_notes: false }, { shared: true }]));
  });

  // Marking shared starts on Copy; the notes box can change before it is answered.
  it('keeps the notes change when marking shared answers after it with the old setting', async () => {
    const held = holdUpdates();
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    await user.click(box());
    const [markCall, notesCall] = held;
    expect(markCall.body).toEqual({ shared: true });
    expect(notesCall.body).toEqual({ include_notes: false });
    await act(async () => notesCall.resolve(share({ include_notes: false })));
    // Read before the notes change landed: notes still on.
    await act(async () => markCall.resolve(share({ include_notes: true, shared_at: '2026-12-09T10:00:00+0530' })));
    expect(box().checked).toBe(false);
    expect(screen.getByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
  });

  it('keeps the notes change when marking shared answers first', async () => {
    const held = holdUpdates();
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    await user.click(box());
    const [markCall, notesCall] = held;
    await act(async () => markCall.resolve(share({ include_notes: true, shared_at: '2026-12-09T10:00:00+0530' })));
    expect(box().checked).toBe(false);
    await act(async () => notesCall.resolve(share({ include_notes: false, shared_at: '2026-12-09T10:00:00+0530' })));
    expect(box().checked).toBe(false);
    expect(screen.getByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
  });

  it('rolls back a failed notes change while marking shared overlaps it', async () => {
    const held = holdUpdates();
    const failure = apiError(500);
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    await user.click(box());
    const [markCall, notesCall] = held;
    await act(async () => markCall.resolve(share({ shared_at: '2026-12-09T10:00:00+0530' })));
    await act(async () => notesCall.reject(failure));
    expect(state.error).toHaveBeenCalledWith(failure, 'Not changed', 'Your notes setting could not be saved.');
    expect(box().checked).toBe(true);
    expect(screen.getByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
  });
});

describe('copy and share', () => {
  it('copies the link, then marks it shared', async () => {
    const { user } = setup();
    await ready();
    expect(sharesApi.update).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(URL);
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(sharesApi.update).toHaveBeenCalledWith(TOKEN, { shared: true });
    expect(await screen.findByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
  });

  it('shows the link to copy by hand when copying fails, without marking it shared', async () => {
    const failure = new DOMException('Denied', 'NotAllowedError');
    writeText.mockRejectedValue(failure);
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(state.error).toHaveBeenCalledWith(failure, 'Not copied', 'Select the link and copy it yourself.');
    const field = await screen.findByRole('textbox', { name: 'Share link' }) as HTMLInputElement;
    expect(field.value).toBe(URL);
    expect(field.readOnly).toBe(true);
    expect(within(dialog()).getByText('Select the link and copy it yourself.')).toBeTruthy();
    expect(sharesApi.update).not.toHaveBeenCalled();
    // Copied by hand.
    fireEvent.copy(field);
    await waitFor(() => expect(sharesApi.update).toHaveBeenCalledWith(TOKEN, { shared: true }));
  });

  it('shares through the system sheet, then marks it shared', async () => {
    withNativeShare();
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Share…' }));
    expect(nativeShare).toHaveBeenCalledWith({ title: '12:34 · How UPI settles a payment', url: URL });
    await waitFor(() => expect(sharesApi.update).toHaveBeenCalledWith(TOKEN, { shared: true }));
  });

  it('leaves the link unshared when the system sheet is cancelled', async () => {
    withNativeShare(async () => { throw new DOMException('Cancelled', 'AbortError'); });
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Share…' }));
    expect(nativeShare).toHaveBeenCalled();
    expect(state.error).not.toHaveBeenCalled();
    expect(sharesApi.update).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Shared /)).toBeNull();
  });

  it('says when sharing fails', async () => {
    const failure = new DOMException('Blocked', 'NotAllowedError');
    withNativeShare(async () => { throw failure; });
    const { user } = setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Share…' }));
    await waitFor(() => expect(state.error).toHaveBeenCalledWith(failure, 'Not shared', 'Copy the link instead.'));
    expect(sharesApi.update).not.toHaveBeenCalled();
  });

  it('puts Copy link first on desktop and Share… first on touch screens', async () => {
    withNativeShare();
    setup();
    await ready();
    const names = () => within(dialog()).getAllByRole('button').map(button => button.textContent).filter(text => text === 'Copy link' || text === 'Share…');
    expect(names()).toEqual(['Copy link', 'Share…']);
    cleanup();
    state.touch = true;
    setup();
    await ready();
    expect(names()).toEqual(['Share…', 'Copy link']);
  });
});

describe('stop sharing', () => {
  beforeEach(() => { vi.mocked(sharesApi.create).mockResolvedValue(share({ shared_at: '2026-12-04T01:18:40+0530' })); });

  it('asks first, then stops the link and closes', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Stop sharing' }));
    const confirm = screen.getByRole('group', { name: 'Confirm stop sharing' });
    expect(within(confirm).getByText('Stop sharing this link?')).toBeTruthy();
    expect(within(confirm).getByText('Previews already sent in chats may stay visible.')).toBeTruthy();
    expect(sharesApi.stop).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Stop sharing' }));
    expect(sharesApi.stop).toHaveBeenCalledWith(TOKEN);
    await waitFor(() => expect(screen.getByTestId('open').textContent).toBe('false'));
    expect(state.success).toHaveBeenCalledWith('Link stopped');
  });

  it('cancels with Escape without closing the sheet', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Stop sharing' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Confirm stop sharing' })).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('keeps the sheet open when stopping fails', async () => {
    const failure = apiError(500);
    vi.mocked(sharesApi.stop).mockRejectedValue(failure);
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Stop sharing' }));
    await user.click(within(screen.getByRole('group', { name: 'Confirm stop sharing' })).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(state.error).toHaveBeenCalledWith(failure, 'Link not stopped', 'The link could not be stopped.'));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('a video not in the library', () => {
  const subject: ShareSubject = { kind: 'video', videoId: 'dQw4w9WgXcQ', title: 'How UPI settles a payment' };

  it('adds it to the library, then creates the link', async () => {
    vi.mocked(sharesApi.create).mockRejectedValueOnce(apiError(404)).mockResolvedValue(share({ kind: 'video', moment_id: null, include_notes: false }));
    vi.mocked(sharesApi.getPublic).mockResolvedValue(read({ kind: 'video', moments: [] }));
    let finish!: () => void;
    const save = vi.spyOn(libraryApi, 'save').mockReturnValue(new Promise(resolve => { finish = () => resolve({} as never); }));
    const { user } = setup(subject);
    expect(await screen.findByText('Add this video to your library to share it.')).toBeTruthy();
    expect(within(dialog()).getByText('How UPI settles a payment')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Add to library' }));
    expect(save).toHaveBeenCalledWith('dQw4w9WgXcQ');
    expect((screen.getByRole('button', { name: 'Adding…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish());
    await ready();
    expect(sharesApi.create).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Riya shared a video')).toBeTruthy();
  });

  it('says when the video could not be added', async () => {
    vi.mocked(sharesApi.create).mockRejectedValue(apiError(404));
    const failure = apiError(500);
    vi.spyOn(libraryApi, 'save').mockRejectedValue(failure);
    const { user } = setup(subject);
    await user.click(await screen.findByRole('button', { name: 'Add to library' }));
    await waitFor(() => expect(state.error).toHaveBeenCalledWith(failure, 'Video not saved', 'The video could not be saved.'));
    expect(screen.getByRole('button', { name: 'Add to library' })).toBeTruthy();
    expect(sharesApi.create).toHaveBeenCalledTimes(1);
  });
});

describe('managing by token', () => {
  it('uses the link from the owner list without creating one', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [share({ shared_at: '2026-12-04T01:18:40+0530', include_notes: false })] });
    setup({ kind: 'token', token: TOKEN });
    expect(await screen.findByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
    await ready();
    expect((screen.getByRole('checkbox', { name: 'Include my note' }) as HTMLInputElement).checked).toBe(false);
    expect(sharesApi.create).not.toHaveBeenCalled();
    expect(sharesApi.update).not.toHaveBeenCalled();
  });

  it('titles a video link by its kind', async () => {
    vi.mocked(sharesApi.list).mockResolvedValue({ items: [share({ kind: 'video', moment_id: null, shared_at: '2026-12-04T01:18:40+0530' })] });
    vi.mocked(sharesApi.getPublic).mockResolvedValue(read({ kind: 'video' }));
    setup({ kind: 'token', token: TOKEN });
    expect(await screen.findByRole('dialog', { name: 'Share video' })).toBeTruthy();
  });

  it('marks a link missing from the owner list as shared to read it', async () => {
    setup({ kind: 'token', token: TOKEN });
    await ready();
    expect(sharesApi.update).toHaveBeenCalledWith(TOKEN, { shared: true });
    expect(sharesApi.create).not.toHaveBeenCalled();
    expect(await screen.findByText(/^Shared \d+ Dec · opened 3 times$/)).toBeTruthy();
  });
});
