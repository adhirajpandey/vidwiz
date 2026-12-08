// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VideoPage from './VideoPage';

let wideScreen = false;
vi.stubGlobal('matchMedia', () => ({ matches: wideScreen, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
let completeChat: (id: number) => void;
const auth = vi.hoisted(() => ({ signedIn: true }));
vi.mock('../../hooks/useSignedIn', () => ({ useSignedIn: () => auth.signedIn }));
vi.mock('../shares/ShareSheet', () => ({
  // Closing runs the sheet's close focus handler, as the dialog does.
  default: ({ open, subject, onOpenChange, onCloseAutoFocus }: { open: boolean; subject: unknown; onOpenChange: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void }) => open ? (
    <div role="dialog" aria-label="Share video">
      <output>{JSON.stringify(subject)}</output>
      <button onClick={() => { onOpenChange(false); onCloseAutoFocus?.(new Event('focus.close', { cancelable: true })); }}>Close</button>
    </div>
  ) : null,
}));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({}) }));
const loaded = { data: { title: 'Test video', video_id: 'abc123DEF45' } };
let video: Record<string, unknown> = loaded;
vi.mock('./queries', () => ({ useVideo: () => video }));
vi.mock('../../components/PageTitle', () => ({
  default: ({ title }: { title: string | string[] }) => <output data-testid="title">{[title].flat().join(' · ')}</output>,
}));
vi.mock('../../components/wiz/YouTubePlayer', () => ({ default: () => null }));
vi.mock('./CaptureBar', () => ({ default: ({ onView }: { onView: (id: number) => void }) => <button onClick={() => onView(7)}>View moment</button> }));
vi.mock('./MomentsPanel', () => ({ default: ({ arrival }: { arrival: { target: number; key: number } | null }) => (
  <div>Saved moments<output data-testid="arrival">{arrival ? `${arrival.target}#${arrival.key}` : 'none'}</output></div>
) }));
vi.mock('./TranscriptPanel', () => ({ default: () => <div>Transcript text</div> }));
vi.mock('./OverviewPanel', () => ({ default: ({ onAsk }: { onAsk: (q: string) => void }) => <button onClick={() => onAsk('Why does this work?')}>Suggested question</button> }));
vi.mock('./AskPanel', () => ({ default: ({ onConversation, draft }: { onConversation: (id: number) => void; draft?: { text: string } }) => {
  completeChat = onConversation;
  return <div>Chat initialized{draft && <output>{draft.text}</output>}</div>;
} }));
afterEach(() => { cleanup(); video = loaded; wideScreen = false; auth.signedIn = true; });

function Location() {
  const navigate = useNavigate();
  return <><output data-testid="location">{useLocation().search}</output><button onClick={() => navigate('/v/abc123DEF45?m=7')}>Moment link</button></>;
}
function setup(query = '') {
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[`/v/abc123DEF45${query}`]}>
      <Location /><Routes><Route path="/v/:videoId" element={<VideoPage />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>);
}
function selectTab(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0, ctrlKey: false });
}

describe('video panel navigation', () => {
  it('opens Moments without initializing a hidden chat', () => {
    setup();
    expect(screen.getByRole('tab', { name: 'Moments' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText('Chat initialized')).toBeNull();
  });

  it('keeps Moments selected when chat creation finishes after leaving Ask', () => {
    setup();
    selectTab('Ask');
    expect(screen.getByText('Chat initialized')).toBeTruthy();
    selectTab('Moments');
    act(() => completeChat(42));
    expect(screen.getByRole('tab', { name: 'Moments' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('location').textContent).toBe('?tab=moments&c=42');
    expect(screen.getByText('Chat initialized')).toBeTruthy();
  });

  it('opens Ask for a conversation link but honors an explicit panel', () => {
    setup('?c=42');
    expect(screen.getByRole('tab', { name: 'Ask' }).getAttribute('aria-selected')).toBe('true');
    cleanup();
    setup('?c=42&tab=transcript');
    expect(screen.getByRole('tab', { name: 'Transcript' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText('Chat initialized')).toBeNull();
  });
});

describe('video tab title', () => {
  const title = () => screen.getByTestId('title').textContent;

  it('names the video and the open panel', () => {
    setup();
    expect(title()).toBe('Test video · Moments');
    selectTab('Transcript');
    expect(title()).toBe('Test video · Transcript');
  });

  it('says Video, never the video ID, while loading, without a title, or after a failure', () => {
    video = { data: undefined };
    setup();
    expect(title()).toBe('Video');
    cleanup();
    video = { data: { title: null, video_id: 'abc123DEF45' } };
    setup('?tab=ask');
    expect(title()).toBe('Video · Ask');
    cleanup();
    video = { isError: true, error: new Error('offline'), refetch: () => undefined };
    setup();
    expect(title()).toBe('Video');
  });
});

 it('shows moments below the player and Transcript by default on desktop', () => {
  wideScreen = true;
  setup();
  expect(screen.getByRole('tab', { name: 'Transcript' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getAllByText('Saved moments')).toHaveLength(1);
  expect(screen.getByTestId('title').textContent).toBe('Test video · Transcript');
 });
 it('carries an Overview question into Ask', () => {
  setup('?tab=overview');
  fireEvent.click(screen.getByText('Suggested question'));
  expect(screen.getByRole('tab', { name: 'Ask' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('Why does this work?')).toBeTruthy();
 });

describe('moment arrivals', () => {
  const arrival = () => screen.getByTestId('arrival').textContent;

  it('replays for View moment and links to the same moment, but not for panel changes', () => {
    setup('?m=7&tab=moments');
    expect(arrival()).toBe('7#1');
    fireEvent.click(screen.getByText('View moment'));
    expect(arrival()).toBe('7#2');
    fireEvent.click(screen.getByText('View moment'));
    expect(arrival()).toBe('7#3');
    selectTab('Transcript');
    selectTab('Moments');
    expect(arrival()).toBe('7#3');
    fireEvent.click(screen.getByText('Moment link'));
    expect(arrival()).toBe('7#4');
  });

  it('has nothing to show without a moment in the link', () => {
    setup();
    expect(arrival()).toBe('none');
  });
});

describe('sharing the video', () => {
  it('offers Share by the title and opens the sheet for this video', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(JSON.parse(screen.getByRole('dialog', { name: 'Share video' }).querySelector('output')!.textContent!)).toEqual({ kind: 'video', videoId: 'abc123DEF45', title: 'Test video' });
  });

  it('returns focus to Share when the sheet closes', () => {
    setup();
    const share = screen.getByRole('button', { name: 'Share' });
    fireEvent.click(share);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(share);
  });

  it('waits for the video before Share works', () => {
    video = { isPending: true };
    setup();
    expect((screen.getByRole('button', { name: 'Share' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides Share from guests', () => {
    auth.signedIn = false;
    setup();
    expect(screen.getByRole('heading', { name: 'Test video' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
  });
});
