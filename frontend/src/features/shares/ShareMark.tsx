import { forwardRef } from 'react';
import { Link2 } from 'lucide-react';
import type { Share } from '../../api';
import Button from '../../components/ui/Button';
import { Tooltip } from '../../components/ui/Tooltip';
import { markLabel } from './shareLinks';

/** The link mark on a shared row: hover or focus says how often it was opened, a click opens the sheet. */
const ShareMark = forwardRef<HTMLButtonElement, { share: Share; onOpen: () => void }>(
  function ShareMark({ share, onOpen }, ref) {
    return (
      <Tooltip label={markLabel(share)}>
        <Button ref={ref} variant="ghost" size="icon" aria-label={`${markLabel(share)}. Manage link`} onClick={onOpen} className="text-foreground/75">
          <Link2 className="size-4" />
        </Button>
      </Tooltip>
    );
  },
);

export default ShareMark;
