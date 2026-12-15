import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Minus, Plus, Undo2 } from 'lucide-react';
import type { AutoPickLevel } from '../shared/segmentation-types';
import type { EditPaintHandle, PaintTool, PickBox, PickMarks } from './EditPaint';

export interface AutoPickSettings {
  /** How much of the thing a pick grabs. */
  level: AutoPickLevel;
  /** Pixels to widen (or, below zero, tighten) the edge of a pick. */
  grow: number;
  /** Picks take paint away instead of adding it. */
  remove: boolean;
}
const STORE_KEY = 'latent.auto-pick';
export const AUTO_PICK_DEFAULTS: AutoPickSettings = { level: 'medium', grow: 0, remove: false };
export const AUTO_PICK_GROW = { min: -32, max: 64, step: 2 } as const;
const LEVELS: Array<[AutoPickLevel, string, string]> = [
  ['small', 'Small', 'Just the bit you clicked, like an eye or a button'],
  ['medium', 'Medium', 'The part you clicked, like a face, a shirt or an arm'],
  ['large', 'Whole', 'The whole thing, like a full character'],
];

export function readAutoPickSettings(): AutoPickSettings {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORE_KEY) ?? '{}');
    return {
      level: LEVELS.some(([value]) => value === saved.level) ? saved.level : AUTO_PICK_DEFAULTS.level,
      grow: Number.isInteger(saved.grow)
        ? Math.max(AUTO_PICK_GROW.min, Math.min(AUTO_PICK_GROW.max, saved.grow))
        : AUTO_PICK_DEFAULTS.grow,
      // Always start on Add, so a forgotten Take away never surprises anyone.
      remove: false,
    };
  } catch {
    return { ...AUTO_PICK_DEFAULTS };
  }
}

const maskUrl = (id: string) => `latent-asset://mask/${encodeURIComponent(id)}`;

/**
 * Auto pick for the Edit page: a click or a dragged box paints a thing, Shift and Alt clicks
 * reshape that same pick, and changing an option redoes the last pick with it.
 */
export function useAutoPick({
  paint,
  tool,
  sourceId,
  run,
}: {
  paint: RefObject<EditPaintHandle | null>;
  tool: PaintTool;
  /** The saved picture to pick from. */
  sourceId: () => Promise<string | undefined>;
  /** Runs the work with the page's own busy state and error line. */
  run: (task: () => Promise<void>) => Promise<unknown>;
}) {
  const [settings, setSettings] = useState(readAutoPickSettings);
  const [marks, setMarks] = useState<PickMarks>();
  const latest = useRef(settings);
  const current = useRef<PickMarks>(undefined);
  const working = useRef(false);
  const again = useRef(false);
  const live = useRef({ sourceId, run });
  live.current = { sourceId, run };

  const forget = useCallback(() => {
    current.current = undefined;
    setMarks(undefined);
  }, []);
  /** The last pick, as long as the paint still remembers it. */
  const lastPick = useCallback(() => {
    if (current.current && !paint.current?.hasPick()) forget();
    return current.current;
  }, [paint, forget]);
  // Brushing after a pick makes it part of the paint for good.
  useEffect(() => {
    if (tool !== 'pick') forget();
  }, [tool, forget]);

  const request = useCallback(
    async (pick: PickMarks, replaceLast: boolean) => {
      if (working.current) return;
      working.current = true;
      try {
        await live.current.run(async () => {
          const id = await live.current.sourceId();
          if (!id) return;
          let replace = replaceLast;
          do {
            again.current = false;
            const now = latest.current;
            const result = await window.latent.suggestMask({
              sourceId: id,
              points: pick.points,
              ...(pick.box ? { box: pick.box } : {}),
              level: now.level,
              ...(now.grow ? { grow: now.grow } : {}),
            });
            await paint.current?.addMask(maskUrl(result.mask.id), { replaceLast: replace, remove: now.remove });
            replace = true;
            current.current = pick;
            setMarks(pick);
          } while (again.current);
        });
      } catch {
        // The page's own error line already said what went wrong; the earlier pick stays as it was.
      } finally {
        working.current = false;
        again.current = false;
      }
    },
    [paint],
  );

  const click = useCallback(
    (x: number, y: number, how: { more: boolean; less: boolean }) => {
      const last = lastPick();
      if (how.more || how.less) {
        // Nothing to reshape yet: a Shift click starts a pick, an Alt click has nothing to cut.
        if (!last) return how.less ? undefined : void request({ points: [{ x, y, label: 1 }] }, false);
        return void request({ ...last, points: [...last.points, { x, y, label: how.less ? 0 : 1 }] }, true);
      }
      void request({ points: [{ x, y, label: 1 }] }, false);
    },
    [lastPick, request],
  );
  const box = useCallback((area: PickBox) => void request({ points: [], box: area }, false), [request]);
  const change = useCallback(
    (patch: Partial<AutoPickSettings>) => {
      const next = { ...latest.current, ...patch };
      latest.current = next;
      setSettings(next);
      try {
        window.localStorage.setItem(STORE_KEY, JSON.stringify(next));
      } catch {
        /* The choice still holds for this visit. */
      }
      const last = lastPick();
      if (!last) return;
      if (working.current) again.current = true;
      else void request(last, true);
    },
    [lastPick, request],
  );
  const undo = useCallback(() => {
    if (working.current) return;
    paint.current?.undoPick();
    forget();
  }, [paint, forget]);

  return { settings, marks, click, box, change, undo, forget, canUndo: Boolean(marks) };
}

/** The pick settings, shown in the toolbar while the Auto pick tool is on. */
export function AutoPickOptions({
  settings,
  canUndo,
  onChange,
  onUndo,
}: {
  settings: AutoPickSettings;
  canUndo: boolean;
  onChange: (patch: Partial<AutoPickSettings>) => void;
  onUndo: () => void;
}) {
  // The slider shows its value while it moves, and the pick is redone once on release.
  const [grow, setGrow] = useState(settings.grow);
  useEffect(() => setGrow(settings.grow), [settings.grow]);
  const commit = () => {
    if (grow !== settings.grow) onChange({ grow });
  };
  return (
    <>
      <span className="ed-pick-seg" role="group" aria-label="How much to grab">
        {LEVELS.map(([value, label, title]) => (
          <button
            type="button"
            key={value}
            title={title}
            aria-pressed={settings.level === value}
            onClick={() => onChange({ level: value })}
          >
            {label}
          </button>
        ))}
      </span>
      <span className="ed-pick-seg" role="group" aria-label="What a pick does">
        <button
          type="button"
          title="Picks add paint"
          aria-label="Picks add paint"
          aria-pressed={!settings.remove}
          onClick={() => onChange({ remove: false })}
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          title="Picks take paint away"
          aria-label="Picks take paint away"
          aria-pressed={settings.remove}
          onClick={() => onChange({ remove: true })}
        >
          <Minus size={14} />
        </button>
      </span>
      <label className="ed-size ed-pick-edge" title="Edge: widen a pick, or pull it in">
        <i>Edge</i>
        <input
          type="range"
          min={AUTO_PICK_GROW.min}
          max={AUTO_PICK_GROW.max}
          step={AUTO_PICK_GROW.step}
          value={grow}
          onChange={event => setGrow(Number(event.target.value))}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={commit}
          aria-label="Edge, in pixels"
        />
        <span>{grow > 0 ? `+${grow}` : grow}</span>
      </label>
      <button
        type="button"
        title="Undo the last pick"
        aria-label="Undo the last pick"
        disabled={!canUndo}
        onClick={onUndo}
      >
        <Undo2 size={15} />
      </button>
    </>
  );
}

export const AUTO_PICK_HINT =
  'Click a thing or drag a box around it. Shift-click adds to that pick, Alt-click cuts from it.';
/** The same help for the button's tooltip, which also shows on small windows where the hint line is hidden. */
export const AUTO_PICK_TIP = `Auto pick. ${AUTO_PICK_HINT}`;
