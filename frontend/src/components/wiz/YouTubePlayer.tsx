import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

export interface YouTubePlayerHandle {
  watch: (seconds: number) => void;
  /** Current playback position, or null before the player is ready. */
  currentTime: () => number | null;
}
export interface Player {
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  playVideo: () => void;
  getPlayerState: () => number;
  getCurrentTime?: () => number;
  destroy: () => void;
}
export interface PlayerOptions {
  videoId: string;
  playerVars: { origin: string; rel: number; playsinline: number; start?: number };
  events: {
    onReady: () => void;
    onStateChange: (event: { data: number }) => void;
    onError: (event: { data: number }) => void;
    onAutoplayBlocked: () => void;
  };
}
type YouTubeAPI = { Player: new (element: HTMLElement, options: PlayerOptions) => Player };
declare global {
  interface Window { YT?: YouTubeAPI; onYouTubeIframeAPIReady?: () => void }
}

let apiPromise: Promise<YouTubeAPI> | undefined;
function loadYouTubeAPI(): Promise<YouTubeAPI> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!apiPromise) {
    apiPromise = new Promise<YouTubeAPI>((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        try { previous?.(); } finally {
          if (window.YT?.Player) resolve(window.YT);
          else reject(new Error('YouTube player API unavailable'));
        }
      };
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => { script.remove(); reject(new Error('YouTube player API failed to load')); };
      document.head.appendChild(script);
    }).catch(error => { apiPromise = undefined; throw error; });
  }
  return apiPromise;
}

/** YouTube's error codes for a removed or private video (100) and an uploader who blocks embedding (101, 150). */
const UNAVAILABLE_CODES = [100, 101, 150];

interface PlayerProps {
  videoId: string;
  /** Second the video is cued at when the player loads. It doesn't start playing. */
  start?: number;
  /** Called with the whole-second playback position whenever it changes, including seeks while paused. */
  onTimeUpdate?: (seconds: number) => void;
  /**
   * Called with YouTube's error code when the video can't play here: removed,
   * private, or blocked from embedding. The caller then shows its own way out,
   * so the player skips its Open on YouTube notice.
   */
  onUnavailable?: (code: number) => void;
  className?: string;
}

const YouTubePlayer = forwardRef<YouTubePlayerHandle, PlayerProps>(function YouTubePlayer({ videoId, start, onTimeUpdate, onUnavailable, className }, ref) {
  const container = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const queued = useRef<{ videoId: string; seconds: number } | null>(null);
  const watch = useRef<(seconds: number) => void>(seconds => { queued.current = { videoId, seconds }; });
  const currentTime = useRef<() => number | null>(() => null);
  const onTime = useRef(onTimeUpdate);
  onTime.current = onTimeUpdate;
  const onBlocked = useRef(onUnavailable);
  onBlocked.current = onUnavailable;
  // The cue second applies when a player is created for a video, like its other options.
  const cue = start !== undefined && Number.isFinite(start) ? Math.max(0, Math.floor(start)) : undefined;
  const cueRef = useRef(cue);
  cueRef.current = cue;
  const [notice, setNotice] = useState<{ message: string; seconds: number } | null>(null);

  useImperativeHandle(ref, () => ({
    watch: seconds => watch.current(seconds),
    currentTime: () => currentTime.current(),
  }), []);

  useEffect(() => {
    let disposed = false;
    let player: Player | undefined;
    let ready = false;
    let failed = false;
    // Set when the caller took over an unavailable video, so later requests stay quiet.
    let handedOff = false;
    let pending: number | null = null;
    // Where the notice's YouTube link starts: the last request's lead-in, or the cue.
    const initialCue = cueRef.current;
    let lastStart = initialCue ?? 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // YouTube can report blocked autoplay just before playback starts, so the
    // help waits briefly instead of shifting the controls below the player.
    let blockedTimer: ReturnType<typeof setTimeout> | undefined;
    // The embed has no time event, so poll it, also while paused or buffering so
    // a seek shows up straight away. Only a new whole second is reported, which
    // keeps re-renders to about one a second during playback.
    let reported: number | null = null;
    const reportTime = () => {
      if (!ready || !player?.getCurrentTime) return;
      try {
        const second = Math.floor(player.getCurrentTime());
        if (second === reported) return;
        reported = second;
        onTime.current?.(second);
      } catch { /* player not ready */ }
    };
    const ticker = setInterval(reportTime, 250);
    currentTime.current = () => {
      if (!ready || !player?.getCurrentTime) return null;
      try { return player.getCurrentTime(); } catch { return null; }
    };
    const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const clearBlocked = () => { if (blockedTimer !== undefined) clearTimeout(blockedTimer); blockedTimer = undefined; };
    const isPlaying = () => { try { return player?.getPlayerState() === 1; } catch { return false; } };
    const showFailure = (message: string) => {
      if (disposed) return;
      clearTimer();
      clearBlocked();
      pending = null;
      setNotice({ message, seconds: lastStart });
    };
    const play = () => {
      if (!ready || !player || pending === null) return;
      const seconds = pending;
      pending = null;
      try {
        player.seekTo(Math.max(0, seconds - 2), true);
        player.playVideo();
        if (player.getPlayerState() === 1) clearTimer();
      } catch {
        showFailure('Playback could not start. Try watching on YouTube.');
      }
    };
    watch.current = seconds => {
      if (disposed || handedOff || !Number.isFinite(seconds) || seconds < 0) return;
      lastStart = Math.max(0, seconds - 2);
      pending = seconds;
      setNotice(null);
      clearTimer();
      clearBlocked();
      const bounds = container.current?.getBoundingClientRect();
      if (bounds && (bounds.top < 0 || bounds.bottom > window.innerHeight)) {
        container.current?.scrollIntoView({
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center',
        });
      }
      if (failed) { showFailure('The video player is unavailable. Watch this passage on YouTube.'); return; }
      timer = setTimeout(() => showFailure('Playback did not start. Press Play in the video or open YouTube.'), 10_000);
      play();
    };
    const early = queued.current;
    queued.current = null;
    if (early?.videoId === videoId) watch.current(early.seconds);
    const element = document.createElement('div');
    mount.current?.appendChild(element);
    void loadYouTubeAPI().then(api => {
      if (disposed) return;
      player = new api.Player(element, {
        videoId,
        playerVars: { origin: window.location.origin, rel: 0, playsinline: 1, ...(initialCue !== undefined && { start: initialCue }) },
        events: {
          onReady: () => { if (!disposed) { ready = true; play(); } },
          onStateChange: event => {
            if (disposed) return;
            reportTime();
            if (event.data === 1) { clearTimer(); clearBlocked(); setNotice(null); }
          },
          onError: event => {
            failed = true;
            if (disposed) return;
            if (onBlocked.current && UNAVAILABLE_CODES.includes(event.data)) {
              handedOff = true;
              clearTimer();
              clearBlocked();
              pending = null;
              setNotice(null);
              onBlocked.current(event.data);
              return;
            }
            showFailure('The video player is unavailable. Watch this passage on YouTube.');
          },
          onAutoplayBlocked: () => {
            if (disposed || failed || isPlaying()) return;
            clearBlocked();
            blockedTimer = setTimeout(() => {
              blockedTimer = undefined;
              if (!failed && !isPlaying()) showFailure('Press Play in the video to watch this passage, or open YouTube.');
            }, 500);
          },
        },
      });
    }).catch(() => { failed = true; showFailure('The video player could not load. Watch this passage on YouTube.'); });
    const host = mount.current;
    return () => {
      disposed = true;
      if (pending !== null) queued.current = { videoId, seconds: pending };
      pending = null;
      clearTimer();
      clearBlocked();
      clearInterval(ticker);
      currentTime.current = () => null;
      watch.current = seconds => { queued.current = { videoId, seconds }; };
      player?.destroy();
      host?.replaceChildren();
    };
  }, [videoId]);

  return <div ref={container} className={className}>
    <div ref={mount} className="aspect-video overflow-hidden bg-black [&_iframe]:h-full [&_iframe]:w-full" />
    {notice && <div role="status" className="p-3 text-sm bg-muted text-foreground">
      {notice.message}{' '}
      <a className="underline wiz-accent-text" href={`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&t=${Math.floor(notice.seconds)}s`}
        target="_blank" rel="noopener noreferrer">Open on YouTube</a>
    </div>}
  </div>;
});

export default YouTubePlayer;
