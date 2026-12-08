import { useEffect, useRef, useState } from 'react';
import { BookmarkPlus, Check, Copy, Share2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, libraryApi, normalizeApiError } from '../../api';
import type { PublicShare, Share } from '../../api';
import Button from '../../components/ui/Button';
import { Dialog, DialogContent } from '../../components/ui/Dialog';
import ErrorState from '../../components/ui/ErrorState';
import { Input } from '../../components/ui/Input';
import Spinner from '../../components/ui/Spinner';
import Thumbnail from '../../components/ui/Thumbnail';
import { useNotify } from '../../hooks/useNotify';
import { plural, videoTitle } from '../../lib/format';
import { cn } from '../../lib/utils';
import SharedMoment from './SharedMoment';
import { sharedLine, shareUrl } from './shareLinks';
import { useOpenShare, usePublicShare, useShares, useStopShare, useUpdateShare } from './queries';

export type ShareSubject =
  | { kind: 'moment'; momentId: number; hasNote: boolean }
  | { kind: 'video'; videoId: string; title: string | null }
  /** The owner bar's Manage: the link already exists. */
  | { kind: 'token'; token: string };

const NOTICE = {
  moment: 'Anyone with the link can see this. Changes to the moment show up there.',
  video: 'Anyone with the link can see this. Changes to your moments, and moments you add later, show up there.',
};

/** The sharer's dialog: what the recipient will see, whether notes go with it, and the link. */
export default function ShareSheet({ subject, open, onOpenChange, onCloseAutoFocus }: {
  subject: ShareSubject;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  // Nothing is read or created until the sheet opens, and each opening starts fresh.
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <SheetContent subject={subject} close={() => onOpenChange(false)} onCloseAutoFocus={onCloseAutoFocus} />}
    </Dialog>
  );
}

function SheetContent({ subject, close, onCloseAutoFocus }: {
  subject: ShareSubject;
  close: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  // Manage knows only the token; the page has already read the link's kind.
  const read = usePublicShare(subject.kind === 'token' ? subject.token : null);
  const kind = subject.kind === 'token' ? read.data?.kind ?? 'moment' : subject.kind;
  // Here rather than in the body: Escape answers the stop question before it closes the sheet.
  const [confirming, setConfirming] = useState(false);
  return (
    <DialogContent
      title={kind === 'video' ? 'Share video' : 'Share moment'}
      description={NOTICE[kind]}
      className="max-w-lg"
      // The dialog itself takes focus, not its close button, whose tooltip would open over the title.
      onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement).focus(); }}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={event => { if (confirming) { event.preventDefault(); setConfirming(false); } }}
    >
      <SheetBody subject={subject} confirming={confirming} setConfirming={setConfirming} close={close} />
    </DialogContent>
  );
}

function SheetBody({ subject, confirming, setConfirming, close }: {
  subject: ShareSubject;
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  close: () => void;
}) {
  const openShare = useOpenShare();
  // Separate mutations, so each call's own result is handled even when the other overlaps it.
  const notes = useUpdateShare();
  const marking = useUpdateShare();
  const stop = useStopShare();
  const shares = useShares();
  const notify = useNotify();
  const queryClient = useQueryClient();
  const [share, setShare] = useState<Share | null>(null);
  const [needsLibrary, setNeedsLibrary] = useState(false);
  const [adding, setAdding] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const linkField = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const preview = usePublicShare(share?.token ?? null);
  // Phones and tablets: the system share sheet comes first.
  const touch = window.matchMedia('(pointer: coarse)').matches;

  // Get-or-create, so the token exists before the tap that copies it.
  const start = () => {
    setNeedsLibrary(false);
    if (subject.kind === 'token') {
      openShare.mutate({ token: subject.token }, { onSuccess: setShare });
      return;
    }
    openShare.mutate(subject.kind === 'moment' ? { moment_id: subject.momentId } : { video_id: subject.videoId }, {
      onSuccess: setShare,
      onError: cause => {
        if (subject.kind === 'video' && cause instanceof ApiError && cause.response.status === 404) setNeedsLibrary(true);
      },
    });
  };
  useEffect(() => {
    if (started.current) return;
    if (subject.kind === 'token') {
      const known = shares.byToken.get(subject.token);
      if (known) setShare(known);
      else if (!shares.loaded) return;
      else start();
    } else {
      start();
    }
    started.current = true;
    // `start` reads the subject, which a sheet keeps while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shares]);

  const url = share ? shareUrl(share.token) : '';
  // Known before the link exists, so the buttons don't move when it arrives.
  const canShare = typeof navigator.canShare === 'function' && navigator.canShare({ url: url || shareUrl('xxxxxxxxxxx') });
  const shareFirst = canShare && touch;

  // Each update merges only the field it owns, so neither overwrites the other's change.
  const markShared = () => {
    if (!share || share.shared_at) return;
    setShare(current => current && { ...current, shared_at: new Date().toISOString() });
    marking.mutateAsync({ token: share.token, body: { shared: true } }).then(
      next => setShare(current => current && { ...current, shared_at: next.shared_at }),
      // The link still works; it just isn't marked as shared yet.
      () => setShare(current => current && { ...current, shared_at: null }),
    );
  };
  const copy = async () => {
    if (!share || notes.isPending) return;
    try {
      await navigator.clipboard.writeText(url);
    } catch (cause) {
      notify.error(cause, 'Not copied', 'Select the link and copy it yourself.');
      setShowLink(true);
      setTimeout(() => linkField.current?.select());
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    markShared();
  };
  const nativeShare = async () => {
    if (!share || notes.isPending) return;
    try {
      await navigator.share({ title: preview.data?.preview.title, url });
    } catch (cause) {
      // Cancelled: nothing was sent.
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      notify.error(cause, 'Not shared', 'Copy the link instead.');
      return;
    }
    markShared();
  };
  // One change at a time: the box is disabled until the server answers.
  const toggleNotes = (include: boolean) => {
    if (!share || notes.isPending) return;
    const before = share.include_notes;
    setShare(current => current && { ...current, include_notes: include });
    notes.mutateAsync({ token: share.token, body: { include_notes: include } }).then(
      next => setShare(current => current && { ...current, include_notes: next.include_notes }),
      cause => {
        setShare(current => current && { ...current, include_notes: before });
        notify.error(cause, 'Not changed', 'Your notes setting could not be saved.');
      },
    );
  };
  const reallyStop = () => {
    if (!share) return;
    stop.mutate(share.token, {
      onSuccess: () => { close(); notify.success('Link stopped'); },
      onError: cause => notify.error(cause, 'Link not stopped', 'The link could not be stopped.'),
    });
  };
  const addToLibrary = async () => {
    if (subject.kind !== 'video') return;
    setAdding(true);
    try {
      await libraryApi.save(subject.videoId);
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      start();
    } catch (cause) {
      notify.error(cause, 'Video not saved', 'The video could not be saved.');
    } finally {
      setAdding(false);
    }
  };

  if (needsLibrary && subject.kind === 'video') {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-[12px] border border-border bg-background p-2.5">
          <Thumbnail videoId={subject.videoId} className="w-24" />
          <p className="line-clamp-2 text-sm font-semibold leading-snug">{videoTitle(subject.title, subject.videoId)}</p>
        </div>
        <p className="text-sm text-muted-foreground">Add this video to your library to share it.</p>
        <Button variant="primary" onClick={() => void addToLibrary()} disabled={adding}><BookmarkPlus className="size-4" />{adding ? 'Adding…' : 'Add to library'}</Button>
      </div>
    );
  }
  if (openShare.isError) {
    // A moment flagged past the video's end, or past it by the video's length, can't be shared.
    const { status, code } = normalizeApiError(openShare.error, '');
    if (status === 409 && code === 'MOMENT_UNRESOLVED') {
      return <ErrorState compact headingLevel={3} title="The link was not created" message="This moment is past the end of the video." />;
    }
    return <ErrorState compact headingLevel={3} title="The link was not created" message="Check your connection and try again." onRetry={start} />;
  }
  if (preview.isError) {
    return <ErrorState compact headingLevel={3} title="The preview did not load" message="Check your connection and try again." onRetry={() => void preview.refetch()} />;
  }

  const ready = Boolean(share && preview.data);
  // Nothing goes out while a notes change is on its way: a link sent now could
  // show the note the sharer just chose to hide.
  const sendable = ready && !notes.isPending;
  const isVideo = subject.kind === 'video' || share?.kind === 'video';
  const button = cn('justify-center', touch && 'flex-1');
  const copyButton = (main: boolean) => (
    <Button variant={main ? 'primary' : 'secondary'} onClick={() => void copy()} disabled={!sendable} className={button}>
      {copied ? <Check className="size-4" /> : <Copy className="size-4" />}{copied ? 'Copied' : 'Copy link'}
    </Button>
  );
  const shareButton = (main: boolean) => canShare && (
    <Button variant={main ? 'primary' : 'secondary'} onClick={() => void nativeShare()} disabled={!sendable} className={button}>
      <Share2 className="size-4" />Share…
    </Button>
  );

  return (
    <div className="space-y-4">
      <Preview data={preview.data} loading={!ready} />
      {ready && preview.data && <ChatCard data={preview.data} />}
      <NotesControl
        label={isVideo ? 'Include my notes' : 'Include my note'}
        // While the link is created, the box shows the default it will get.
        checked={share ? share.include_notes : subject.kind === 'moment' && subject.hasNote}
        onChange={toggleNotes}
        disabled={!ready || notes.isPending}
      />
      <div className="flex flex-wrap gap-2">
        {shareFirst ? <>{shareButton(true)}{copyButton(false)}</> : <>{copyButton(true)}{shareButton(false)}</>}
      </div>
      {showLink && share && (
        <div className="space-y-1">
          <Input
            ref={linkField}
            readOnly
            value={url}
            aria-label="Share link"
            onFocus={event => event.currentTarget.select()}
            // Copied by hand: as good as Copy link.
            onCopy={event => { if (notes.isPending) event.preventDefault(); else markShared(); }}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">Select the link and copy it yourself.</p>
        </div>
      )}
      {share?.shared_at && (
        <div className="border-t border-border pt-3">
          {confirming ? (
            <div
              role="group"
              aria-label="Confirm stop sharing"
              className="flex flex-wrap items-center gap-1.5 rounded-[9px] bg-destructive/10 px-2.5 py-2 text-[13px] font-medium"
            >
              <span className="w-full">Stop sharing this link?</span>
              <span className="w-full text-xs font-normal text-muted-foreground">Previews already sent in chats may stay visible.</span>
              <Button size="sm" autoFocus disabled={stop.isPending} onClick={reallyStop} className="mt-1 border-0 bg-destructive text-background hover:bg-destructive hover:brightness-105">Stop sharing</Button>
              <Button size="sm" variant="ghost" disabled={stop.isPending} onClick={() => setConfirming(false)} className="mt-1">Cancel</Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="cursor-default text-sm text-muted-foreground tabular">{sharedLine(share)}</p>
              <Button size="sm" variant="danger" onClick={() => setConfirming(true)}>Stop sharing</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The pattern Settings uses for "Add an AI line to new moments". */
function NotesControl({ label, checked, onChange, disabled }: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <input type="checkbox" className="mt-1 accent-[hsl(var(--foreground))]" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      <span className="block text-sm font-medium">{label}</span>
    </label>
  );
}

/** What the recipient sees, rendered from the public read with the page's own component. */
function Preview({ data, loading }: { data: PublicShare | undefined; loading: boolean }) {
  if (loading || !data) {
    return (
      <div role="status" aria-label="Creating the link" className="flex h-44 items-center justify-center rounded-[12px] border border-border bg-background">
        <Spinner />
      </div>
    );
  }
  const isVideo = data.kind === 'video';
  const shown = isVideo ? data.moments.slice(0, 3) : data.moments;
  const rest = data.moments.length - shown.length;
  return (
    <div className="overflow-hidden rounded-[12px] border border-border bg-background">
      <div className="flex items-center gap-3 p-2.5">
        <Thumbnail videoId={data.video.video_id} className="w-24" />
        <div className="min-w-0">
          <p className="line-clamp-2 text-sm font-semibold leading-snug">{videoTitle(data.video.title, data.video.video_id)}</p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {!isVideo ? `${data.sharer_name} shared a moment` : data.moments.length ? `${data.sharer_name} shared ${plural(data.moments.length, 'moment')}` : `${data.sharer_name} shared a video`}
          </p>
        </div>
      </div>
      {shown.length > 0 && (
        <div className="divide-y divide-border border-t border-border">
          {shown.map((moment, index) => (
            <SharedMoment key={`${moment.at_seconds}-${index}`} moment={moment} sharerName={data.sharer_name} clampAi={isVideo} className="px-3 py-3" />
          ))}
        </div>
      )}
      {rest > 0 && <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground tabular">and {plural(rest, 'more moment')}</p>}
    </div>
  );
}

/** The card the link gets in chat apps: the public read's preview title, description and image. */
function ChatCard({ data }: { data: PublicShare }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-semibold text-muted-foreground">In chats</p>
      <div className="flex gap-3 rounded-[12px] bg-muted/70 p-2.5">
        <img src={data.preview.image_url} alt="" className="h-14 w-20 shrink-0 rounded-[6px] object-cover" />
        <div className="min-w-0 text-[13px] leading-snug">
          <p className="line-clamp-2 font-semibold">{data.preview.title}</p>
          <p className="mt-0.5 line-clamp-2 text-muted-foreground">{data.preview.description}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{window.location.host}</p>
        </div>
      </div>
    </div>
  );
}
