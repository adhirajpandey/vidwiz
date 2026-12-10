import { Sparkles } from 'lucide-react';
import type { PublicMoment } from '../../api';
import TimeChip from '../../components/ui/TimeChip';
import { Tooltip } from '../../components/ui/Tooltip';
import { cn } from '../../lib/utils';
import MomentQuote from '../moments/MomentQuote';

/**
 * One shared moment: the time, the sharer's note under their first name, the
 * AI line, and what was said. The public page and the share sheet's preview
 * both render it from the public response, so the preview shows what the
 * recipient sees.
 */
export default function SharedMoment({ moment, sharerName, onSeek, clampAi = false, className }: {
  moment: PublicMoment;
  sharerName: string;
  /** Seek the page's player; without it the time is a plain label (the sheet's preview). */
  onSeek?: (atSeconds: number) => void;
  /** One line for the AI text, for compact lists. */
  clampAi?: boolean;
  className?: string;
}) {
  const { at_seconds: at, note, ai_text: ai, quote } = moment;
  return (
    <div className={cn('flex items-start gap-3', className)}>
      <div className="w-14 shrink-0 pt-0.5">
        <TimeChip seconds={at} onClick={onSeek ? () => onSeek(at) : undefined} />
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        {note && (
          <div>
            <p className="text-xs font-semibold text-muted-foreground">{sharerName}</p>
            {/* Plain text: line breaks kept, nothing becomes a link. */}
            <p className="mt-0.5 whitespace-pre-wrap border-l-2 border-foreground/25 pl-3 text-sm leading-6">{note}</p>
          </div>
        )}
        {ai && (
          <p className="flex gap-2 text-[15px] leading-6">
            <Tooltip label="AI-generated line">
              <span role="img" aria-label="AI-generated line" className="mt-1 shrink-0 text-muted-foreground"><Sparkles className="size-3.5" aria-hidden="true" /></span>
            </Tooltip>
            <span className={cn(clampAi && 'line-clamp-1')}>{ai}</span>
          </p>
        )}
        {quote && !clampAi && <MomentQuote quote={quote} folded={Boolean(ai || note)} />}
        {!ai && !note && !quote && <p className="text-sm text-muted-foreground">Saved moment</p>}
      </div>
    </div>
  );
}
