import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { BookmarkPlus, Check, ExternalLink, Link2, Link2Off, Play, RotateCcw, Sparkles } from 'lucide-react';
import { ApiError, normalizeApiError, sharesApi } from '../../api';
import type { PublicShare } from '../../api';
import PageTitle from '../../components/PageTitle';
import YouTubePlayer from '../../components/wiz/YouTubePlayer';
import type { YouTubePlayerHandle } from '../../components/wiz/YouTubePlayer';
import Button from '../../components/ui/Button';
import EmptyState from '../../components/ui/EmptyState';
import ErrorState from '../../components/ui/ErrorState';
import Spinner from '../../components/ui/Spinner';
import TimeChip from '../../components/ui/TimeChip';
import { useNotify } from '../../hooks/useNotify';
import { useSignedIn } from '../../hooks/useSignedIn';
import { isAuthenticated, removeToken } from '../../lib/authUtils';
import { plural, videoTitle } from '../../lib/format';
import { cn } from '../../lib/utils';
import { playFrom } from '../moments/queries';
import SharedMoment from './SharedMoment';
import ShareSheet from './ShareSheet';
import { cueSecond, shareUrl, youtubeShareUrl } from './shareLinks';
import { usePublicShare, useReloadPublicShare, useSaveShare } from './queries';

const TOKEN = /^[A-Za-z0-9_-]{11}$/;
/** How long the page must stay visible before it counts as opened, so most preview renderers don't. */
const VIEW_AFTER_MS = 2000;

// Same look as Button, for actions that are links.
const linkButton = (main: boolean) => cn(
  'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-[9px] px-4 text-sm font-semibold transition-[color,background-color,filter,opacity]',
  main ? 'bg-accent text-accent-foreground hover:opacity-90' : 'border border-border bg-card text-foreground hover:bg-muted',
);

/** The public page for a shared moment or video, at `/s/:token`. */
export default function SharedPage() {
  const { token = '' } = useParams();
  const valid = TOKEN.test(token);
  const share = usePublicShare(valid ? token : null);
  const gone = !valid || (share.error instanceof ApiError && share.error.response.status === 404);
  if (gone) return <Ended />;
  if (share.isPending) return <><PageTitle title="Shared moment" /><div className="flex justify-center py-16"><Spinner /></div></>;
  if (share.isError) return <><PageTitle title="Shared moment" /><ErrorState title="The shared moment did not load" message="Check your connection and try again." onRetry={() => void share.refetch()} /></>;
  // A new share starts fresh: nothing saved, played, or unavailable yet.
  return <SharedView key={token} data={share.data} token={token} />;
}

function Ended() {
  return (
    <>
      <PageTitle title="Link unavailable" />
      <EmptyState
        icon={<Link2Off className="size-5" />}
        title="This link is no longer available"
        action={<Link to="/" className={linkButton(true)}>Go to VidWiz</Link>}
      />
    </>
  );
}

/** Shown to the sharer on their own link, in place of Save. */
function OwnerBar({ action }: { action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-[12px] border border-border bg-surface px-3.5 py-2.5">
      <p className="flex items-center gap-2 text-sm font-semibold"><Link2 className="size-4" />This is your link</p>
      {action}
    </div>
  );
}

/**
 * Counts one open per tab, once the page has been visible for two seconds in
 * a row. Hidden tabs wait, and the owner's visits never count.
 */
function useCountView(token: string, skip: boolean) {
  useEffect(() => {
    if (skip) return;
    const key = `share-viewed:${token}`;
    try { if (sessionStorage.getItem(key)) return; } catch { /* storage blocked: count this page once */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      try { sessionStorage.setItem(key, '1'); } catch { /* storage blocked */ }
      void sharesApi.view(token).catch(() => undefined);
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!sent && document.visibilityState === 'visible') timer = setTimeout(send, VIEW_AFTER_MS);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [token, skip]);
}

function SharedView({ data, token }: { data: PublicShare; token: string }) {
  // The workspace's breakpoint: the player gets its own column from 1024px.
  const wide = useSyncExternalStore(
    listener => { const query = window.matchMedia('(min-width: 1024px)'); query.addEventListener('change', listener); return () => query.removeEventListener('change', listener); },
    () => window.matchMedia('(min-width: 1024px)').matches,
  );
  const signedIn = useSignedIn();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const notify = useNotify();
  const save = useSaveShare();
  const reload = useReloadPublicShare();
  const player = useRef<YouTubePlayerHandle>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [savedTo, setSavedTo] = useState<string | null>(null);
  const [played, setPlayed] = useState(false);
  const [managing, setManaging] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const isVideo = data.kind === 'video';
  const first = data.moments[0];
  const moment = !isVideo ? first : undefined;
  const cue = moment ? cueSecond(moment.at_seconds) : undefined;
  const videoId = data.video.video_id;
  const title = videoTitle(data.video.title, videoId);
  const owner = data.viewer_is_owner;
  const seek = useCallback((atSeconds: number) => player.current?.watch(playFrom({ at_seconds: atSeconds })), []);
  // Once the video can't play here the player ignores requests, so times become labels.
  const onSeek = unavailable ? undefined : seek;
  const saveNext = `/s/${token}?save=1`;

  const { mutate } = save;
  const doSave = useCallback(() => {
    if (!signedIn) {
      navigate(`/signup?next=${encodeURIComponent(saveNext)}`);
      return;
    }
    // The session can run out while the page sits open without re-rendering.
    // Sending the save would drop the token, which swaps the shell and unmounts
    // this page before the 401 arrives, so log in again first.
    if (!isAuthenticated()) {
      navigate(`/login?next=${encodeURIComponent(saveNext)}`);
      return;
    }
    mutate(token, {
      onSuccess: result => {
        const to = result.kind === 'moment' ? `/v/${videoId}?m=${result.moment.id}` : `/v/${videoId}`;
        setSavedTo(to);
        notify.success('Saved to your library', '', { label: 'Open', onClick: () => navigate(to) });
      },
      onError: cause => {
        // The session ended: sign in again and come back to finish the save.
        if (cause instanceof ApiError && cause.response.status === 401) {
          removeToken();
          navigate(`/login?next=${encodeURIComponent(saveNext)}`);
          return;
        }
        // The link ended while the page was open, or it's the viewer's own link
        // (signed in as the sharer): read it again to show that state instead.
        const { status, code } = normalizeApiError(cause, '');
        if (status === 404 || (status === 409 && code === 'OWN_SHARE')) {
          reload(token);
          return;
        }
        notify.error(cause, 'Not saved', 'The moment could not be saved.');
      },
    });
  }, [signedIn, mutate, token, videoId, saveNext, notify, navigate, reload]);

  // Back from sign-up or log in with save=1: save once, then drop the parameter.
  const wantsSave = params.get('save') === '1';
  const autoSaved = useRef(false);
  useEffect(() => {
    if (!signedIn || !wantsSave || autoSaved.current) return;
    autoSaved.current = true;
    if (!owner) doSave();
    const rest = new URLSearchParams(params);
    rest.delete('save');
    navigate({ pathname: `/s/${token}`, search: rest.size ? `?${rest}` : '' }, { replace: true });
  }, [signedIn, wantsSave, owner, doSave, params, navigate, token]);

  useCountView(token, owner);

  const askHref = moment ? `/v/${videoId}?t=${playFrom(moment)}&tab=ask` : `/v/${videoId}?tab=ask`;
  // The video page needs a session or a guest ID to load, as from the landing page.
  const prepareGuest = () => {
    if (signedIn) return;
    try { if (!sessionStorage.getItem('guestSessionId')) sessionStorage.setItem('guestSessionId', crypto.randomUUID()); } catch { /* storage blocked */ }
  };
  const youtube = youtubeShareUrl(videoId, moment?.at_seconds);
  // Same request as the time chip: the player adds its own 2 seconds, so this
  // plays from the cue second.
  const play = () => {
    if (!moment) return;
    player.current?.watch(playFrom(moment));
    setPlayed(true);
  };

  const pageTitle = <PageTitle title={[data.video.title?.trim() || 'Video', isVideo ? 'Shared video' : 'Shared moment']} />;
  const header = (
    <div className="flex items-center gap-2.5">
      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-bold text-background">{data.sharer_name.slice(0, 1).toUpperCase()}</span>
      <h1 className="display text-xl">{!isVideo ? `${data.sharer_name} shared a moment` : data.moments.length ? `${data.sharer_name} shared ${plural(data.moments.length, 'moment')}` : `${data.sharer_name} shared a video`}</h1>
    </div>
  );
  // Stopping the link from the sheet reads it again, which shows the ended page.
  const ownerBar = owner && <OwnerBar action={<Button ref={manageButton} size="sm" onClick={() => setManaging(true)}>Manage</Button>} />;
  // No dialog trigger to return to: focus goes back to Manage while the page still has it.
  const sheet = owner && (
    <ShareSheet
      subject={{ kind: 'token', token }}
      open={managing}
      onOpenChange={setManaging}
      onCloseAutoFocus={event => { event.preventDefault(); manageButton.current?.focus(); }}
    />
  );
  const playerEl = (
    <YouTubePlayer ref={player} videoId={videoId} start={cue} onUnavailable={() => setUnavailable(true)} className="overflow-hidden rounded-[14px] shadow-[0_24px_60px_rgb(10_12_40/0.18)]" />
  );
  const unavailableLine = unavailable && (
    <p role="status" className="text-sm text-muted-foreground">This video doesn’t play here. Watch it on YouTube.</p>
  );
  // When the video can't play here, the actions' main button replaces this
  // link. The owner has no actions, so keeps it.
  const titleBlock = (
    <div className="min-w-0 space-y-1">
      <h2 className="display text-2xl">{title}</h2>
      <p className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
        {data.video.channel && <span>{data.video.channel}</span>}
        {(!unavailable || owner) && <a href={youtube} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
          Watch on YouTube <ExternalLink className="size-3" />
        </a>}
      </p>
    </div>
  );
  const saveAction = savedTo ? (
    <Link to={savedTo} className={cn(linkButton(false), 'max-sm:w-full')}><Check className="size-4" />Saved · Open</Link>
  ) : (
    <Button variant={unavailable ? 'secondary' : isVideo ? 'primary' : 'save'} onClick={doSave} disabled={save.isPending} className="justify-center max-sm:w-full">
      <BookmarkPlus className="size-4" />Save to VidWiz
    </Button>
  );
  const actions = !owner && (
    // The sign-up line belongs to Save: under it on phones, under the row on laptops.
    <div className="flex flex-wrap gap-2 max-sm:flex-col">
      {unavailable && (
        <a href={youtube} target="_blank" rel="noopener noreferrer" className={cn(linkButton(true), 'max-sm:w-full')}>
          <ExternalLink className="size-4" />Watch on YouTube
        </a>
      )}
      {saveAction}
      {!signedIn && !savedTo && <p className="text-xs text-muted-foreground max-sm:-mt-0.5 max-sm:mb-1 sm:order-last sm:basis-full">Free to sign up. You’ll come back to this page.</p>}
      <Link to={askHref} onClick={prepareGuest} className={cn(linkButton(false), 'max-sm:w-full')}>
        <Sparkles className="size-4" />Ask about this video
      </Link>
    </div>
  );
  const card = moment && (
    <section aria-label="The moment" className="rounded-[14px] border border-border bg-card p-4">
      <SharedMoment moment={moment} sharerName={data.sharer_name} onSeek={onSeek} />
      {!unavailable && (
        <div className="mt-3 pl-[4.25rem]">
          <Button size="sm" onClick={play}>{played ? <RotateCcw className="size-3.5" /> : <Play className="size-3.5" />}{played ? 'Play again' : 'Play the moment'}</Button>
        </div>
      )}
    </section>
  );
  const list = isVideo && data.moments.length > 0 && (
    <ul aria-label="Shared moments" className="divide-y divide-border rounded-[14px] border border-border bg-card px-4">
      {data.moments.map((item, index) => (
        <li key={`${item.at_seconds}-${index}`} className="py-3.5"><SharedMoment moment={item} sharerName={data.sharer_name} onSeek={onSeek} /></li>
      ))}
    </ul>
  );
  const overview = isVideo && data.video.overview && (
    <section aria-labelledby="shared-overview" className="space-y-3">
      <h2 id="shared-overview" className="display text-xl">Overview</h2>
      {data.video.overview.summary && <p className="text-[15px] leading-7">{data.video.overview.summary}</p>}
      {data.video.overview.key_points.length > 0 && (
        <ul className="space-y-2">
          {data.video.overview.key_points.map((point, index) => (
            <li key={`${point.start_seconds}-${index}`} className="flex items-start gap-3 text-sm leading-6">
              <span className="w-14 shrink-0 pt-0.5"><TimeChip seconds={point.start_seconds} onClick={unavailable ? undefined : () => player.current?.watch(point.start_seconds)} /></span>
              <span>{point.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
  const footer = (
    <footer className="mt-12 border-t border-border pt-5 text-sm text-muted-foreground">
      <p><Link to="/" className="font-semibold text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground">VidWiz</Link> keeps the moments you save from YouTube videos, with what was said, so you can find them again.</p>
      <p className="mt-2">
        <a
          href={`mailto:support@vidwiz.online?subject=${encodeURIComponent('Report a shared link')}&body=${encodeURIComponent(shareUrl(token))}`}
          className="underline decoration-foreground/30 underline-offset-4 hover:text-foreground hover:decoration-foreground"
        >Report</a>
      </p>
    </footer>
  );
  const shared = isVideo ? <>{actions}{list}{overview}</> : <>{card}{actions}</>;

  // Laptops: the workspace's columns, with the player on the left and what was
  // shared on the right, one control per step: see it, play it, save it or ask.
  if (wide) {
    return (
      <div className="mx-auto max-w-6xl">
        {pageTitle}
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,26rem)] items-start gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]">
          <div className="sticky top-24 space-y-4">
            {playerEl}
            {unavailableLine}
            {titleBlock}
          </div>
          <div className="space-y-4">
            {ownerBar}
            {header}
            {shared}
          </div>
        </div>
        {footer}
        {sheet}
      </div>
    );
  }
  // Phones: the workspace's pinned player, so times in the list play in view.
  return (
    <div className="mx-auto max-w-2xl">
      {pageTitle}
      <div className="space-y-4">
        {ownerBar}
        {header}
        <div className="sticky top-16 z-20 -mx-4 bg-background px-4 pb-2">{playerEl}</div>
        {unavailableLine}
        {titleBlock}
        {shared}
      </div>
      {footer}
      {sheet}
    </div>
  );
}
