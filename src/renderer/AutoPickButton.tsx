import { useEffect, useState } from 'react';
import { Download, LoaderCircle, MousePointerClick, RotateCcw } from 'lucide-react';
import type { SegmentationStatus } from '../shared/segmentation-types';
import { actionErrorMessage } from '../shared/action-error';
import { Popover } from './EditPopover';
import { AUTO_PICK_TIP } from './AutoPickOptions';

/** States where a click on the picture can go straight to the worker (it starts itself). */
export function autoPickReady(status?: SegmentationStatus) {
  return ['ready', 'stopped', 'starting', 'segmenting'].includes(status?.state ?? '');
}

/**
 * The Auto pick tool button for Edit. When auto pick isn't set up yet, a click opens a small
 * panel right here to get it, instead of sending people off to Create.
 */
export function AutoPickButton({
  status,
  active,
  busy,
  onPick,
}: {
  status?: SegmentationStatus;
  active: boolean;
  busy: boolean;
  onPick: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState('');
  const ready = autoPickReady(status);
  const installing = status?.state === 'installing';
  const broken = status?.state === 'error';
  const progress = Math.round(Math.max(0, Math.min(100, status?.installProgress ?? 0)));
  // Once the download finishes with the panel still open, go straight to picking.
  useEffect(() => {
    if (open && ready) {
      setOpen(false);
      onPick();
    }
  }, [open, ready, onPick]);

  async function setUp() {
    setFailed('');
    try {
      await window.latent.setupSegmentation(broken);
    } catch (reason) {
      setFailed(actionErrorMessage(reason));
    }
  }

  return (
    <span className="ed-anchor">
      <button
        type="button"
        className={active && ready ? 'on' : ''}
        title={ready ? AUTO_PICK_TIP : 'Auto pick: set it up'}
        aria-label="Auto pick"
        aria-pressed={active && ready}
        onClick={() => {
          if (ready) {
            setOpen(false);
            onPick();
          } else setOpen(value => !value);
        }}
      >
        {busy || installing ? <LoaderCircle className="spin" size={15} /> : <MousePointerClick size={15} />}
      </button>
      <Popover open={open && !ready} onClose={() => setOpen(false)} className="ed-pop-down ed-tune ed-autopick">
        <b>Auto pick</b>
        <small>
          Click a thing in the picture and it gets painted for you. Needs a one-time download of about 395 MB. It runs
          on your CPU, so it won't take graphics memory from the engine.
        </small>
        {installing ? (
          <>
            <progress max={100} value={progress} aria-label="Download progress" />
            <small>Getting it… {progress}%</small>
          </>
        ) : (
          <>
            {(broken || failed) && <small className="ed-autopick-error">{failed || status?.message}</small>}
            <button type="button" className="ed-btn" onClick={() => void setUp()}>
              {broken ? <RotateCcw size={15} /> : <Download size={15} />}
              {broken ? 'Fix it' : 'Get auto pick'}
            </button>
          </>
        )}
      </Popover>
    </span>
  );
}
