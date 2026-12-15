import { forwardRef, useCallback, useImperativeHandle, useRef, useState } from 'react';

export type PaintTool = 'brush' | 'erase' | 'pick';
export interface EditPaintHandle {
  clear: () => void;
  /** Opaque grayscale PNG at the picture's size: white = change, black = keep. Undefined when nothing is painted. */
  exportMask: () => Promise<Uint8Array | undefined>;
  /**
   * Adds the white part of a saved mask picture to the paint. `replaceLast` swaps out the pick
   * before it, and `remove` takes the area off the paint instead.
   */
  addMask: (url: string, options?: { replaceLast?: boolean; remove?: boolean }) => Promise<void>;
  /** True while the last auto pick can still be swapped or undone. */
  hasPick: () => boolean;
  /** Puts the paint back to how it was before the last auto pick. */
  undoPick: () => boolean;
  /** Swaps painted and unpainted parts. */
  invert: () => void;
}
interface Props {
  width: number;
  height: number;
  tool: PaintTool;
  /** Brush size in screen pixels. */
  brush: number;
  onPaintedChange: (painted: boolean) => void;
  /** A click in pick mode. `more` adds to the last pick (Shift), `less` cuts from it (Alt). */
  onPick: (x: number, y: number, how: { more: boolean; less: boolean }) => void;
  /** A box dragged in pick mode, in picture pixels. */
  onPickBox?: (box: PickBox) => void;
  /** The clicks and box behind the last pick, shown while the pick tool is on. */
  marks?: PickMarks;
}
export interface PickBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PickMarks {
  points: Array<{ x: number; y: number; label: 0 | 1 }>;
  box?: PickBox;
}

function boxBetween(a: { x: number; y: number }, b: { x: number; y: number }): PickBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(1, Math.abs(a.x - b.x)), height: Math.max(1, Math.abs(a.y - b.y)) };
}
const percentBox = (box: PickBox, width: number, height: number) => ({
  left: `${(box.x * 100) / width}%`,
  top: `${(box.y * 100) / height}%`,
  width: `${(box.width * 100) / width}%`,
  height: `${(box.height * 100) / height}%`,
});
const accentOf = (element: Element) => getComputedStyle(element).getPropertyValue('--accent').trim() || '#c9a7ff';

/** A see-through paint layer over the picture. It keeps its strokes at the picture's own size. */
export const EditPaint = forwardRef<EditPaintHandle, Props>(function EditPaint(
  { width, height, tool, brush, onPaintedChange, onPick, onPickBox, marks },
  ref,
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = useRef<{ x: number; y: number }>(undefined);
  const painted = useRef(false);
  /** The paint as it was before the last auto pick. Any other change to the paint drops it. */
  const beforePick = useRef<HTMLCanvasElement>(undefined);
  const dragStart = useRef<{ x: number; y: number; clientX: number; clientY: number }>(undefined);
  const [dragBox, setDragBox] = useState<PickBox>();
  const [cursor, setCursor] = useState<{ x: number; y: number; ratio: number }>();

  const setPainted = useCallback(
    (value: boolean) => {
      if (painted.current === value) return;
      painted.current = value;
      onPaintedChange(value);
    },
    [onPaintedChange],
  );
  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) * width) / rect.width,
      y: ((event.clientY - rect.top) * height) / rect.height,
      scale: width / rect.width,
    };
  };
  /** A whole pixel inside the picture, even when the pointer wandered past its edge. */
  const inside = (at: { x: number; y: number }) => ({
    x: Math.max(0, Math.min(width - 1, Math.round(at.x))),
    y: Math.max(0, Math.min(height - 1, Math.round(at.y))),
  });
  const stroke = (from: { x: number; y: number }, to: { x: number; y: number }, scale: number) => {
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    beforePick.current = undefined;
    context.save();
    context.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    context.strokeStyle = accentOf(canvas.current!);
    context.fillStyle = context.strokeStyle;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.lineWidth = Math.max(1, brush * scale);
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x + 0.01, to.y);
    context.stroke();
    context.restore();
    if (tool === 'brush') setPainted(true);
  };

  useImperativeHandle(
    ref,
    () => ({
      clear() {
        beforePick.current = undefined;
        canvas.current?.getContext('2d')?.clearRect(0, 0, width, height);
        setPainted(false);
      },
      async exportMask() {
        const paint = canvas.current;
        if (!paint) return undefined;
        const pixels = paint.getContext('2d')!.getImageData(0, 0, width, height).data;
        let any = false;
        for (let index = 3; index < pixels.length; index += 4)
          if (pixels[index] > 0) {
            any = true;
            break;
          }
        if (!any) {
          setPainted(false);
          return undefined;
        }
        const white = document.createElement('canvas');
        white.width = width;
        white.height = height;
        const whiteContext = white.getContext('2d')!;
        whiteContext.drawImage(paint, 0, 0);
        whiteContext.globalCompositeOperation = 'source-in';
        whiteContext.fillStyle = '#fff';
        whiteContext.fillRect(0, 0, width, height);
        const mask = document.createElement('canvas');
        mask.width = width;
        mask.height = height;
        const maskContext = mask.getContext('2d')!;
        maskContext.fillStyle = '#000';
        maskContext.fillRect(0, 0, width, height);
        maskContext.drawImage(white, 0, 0);
        // Edges come out gray; keep them gray but exactly neutral and opaque.
        const data = maskContext.getImageData(0, 0, width, height);
        for (let index = 0; index < data.data.length; index += 4) {
          const value = data.data[index];
          data.data[index + 1] = value;
          data.data[index + 2] = value;
          data.data[index + 3] = 255;
        }
        maskContext.putImageData(data, 0, 0);
        const blob = await new Promise<Blob | null>(resolve => mask.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('The painted area could not be saved.');
        return new Uint8Array(await blob.arrayBuffer());
      },
      invert() {
        const paint = canvas.current;
        const context = paint?.getContext('2d');
        if (!paint || !context) return;
        beforePick.current = undefined;
        const flipped = document.createElement('canvas');
        flipped.width = width;
        flipped.height = height;
        const flippedContext = flipped.getContext('2d')!;
        flippedContext.fillStyle = accentOf(paint);
        flippedContext.fillRect(0, 0, width, height);
        flippedContext.globalCompositeOperation = 'destination-out';
        flippedContext.drawImage(paint, 0, 0);
        context.clearRect(0, 0, width, height);
        context.drawImage(flipped, 0, 0);
        const pixels = context.getImageData(0, 0, width, height).data;
        let any = false;
        for (let index = 3; index < pixels.length; index += 4)
          if (pixels[index] > 0) {
            any = true;
            break;
          }
        painted.current = !any;
        setPainted(any);
      },
      hasPick: () => Boolean(beforePick.current),
      undoPick() {
        const context = canvas.current?.getContext('2d');
        if (!context || !beforePick.current) return false;
        context.clearRect(0, 0, width, height);
        context.drawImage(beforePick.current, 0, 0);
        beforePick.current = undefined;
        return true;
      },
      async addMask(url: string, options: { replaceLast?: boolean; remove?: boolean } = {}) {
        // Load the mask as a local blob: drawing the latent-asset:// URL straight in taints the
        // canvas, and reading its pixels then fails.
        const response = await fetch(url);
        if (!response.ok) throw new Error("Couldn't load the picked area. Try clicking again.");
        const objectUrl = URL.createObjectURL(await response.blob());
        const image = new Image();
        try {
          image.src = objectUrl;
          await image.decode();
        } finally {
          URL.revokeObjectURL(objectUrl);
        }
        const temp = document.createElement('canvas');
        temp.width = width;
        temp.height = height;
        const context = temp.getContext('2d')!;
        context.drawImage(image, 0, 0, width, height);
        const data = context.getImageData(0, 0, width, height);
        const accent = accentOf(canvas.current!);
        const probe = document.createElement('canvas').getContext('2d')!;
        probe.fillStyle = accent;
        probe.fillRect(0, 0, 1, 1);
        const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
        for (let index = 0; index < data.data.length; index += 4) {
          const on = data.data[index] > 127;
          data.data[index] = r;
          data.data[index + 1] = g;
          data.data[index + 2] = b;
          data.data[index + 3] = on ? 255 : 0;
        }
        context.putImageData(data, 0, 0);
        const target = canvas.current?.getContext('2d');
        if (!target) return;
        if (options.replaceLast && beforePick.current) {
          target.clearRect(0, 0, width, height);
          target.drawImage(beforePick.current, 0, 0);
        } else {
          const kept = document.createElement('canvas');
          kept.width = width;
          kept.height = height;
          kept.getContext('2d')!.drawImage(canvas.current!, 0, 0);
          beforePick.current = kept;
        }
        target.save();
        target.globalCompositeOperation = options.remove ? 'destination-out' : 'source-over';
        target.drawImage(temp, 0, 0);
        target.restore();
        if (!options.remove) setPainted(true);
      },
    }),
    [width, height, setPainted],
  );

  return (
    <>
      <canvas
        ref={canvas}
        className={`ed-paint ed-paint-${tool}`}
        width={width}
        height={height}
        aria-label="Paint the part to change"
        onPointerDown={event => {
          if (event.button !== 0) return;
          const at = point(event);
          if (tool === 'pick') {
            event.currentTarget.setPointerCapture(event.pointerId);
            dragStart.current = { ...inside(at), clientX: event.clientX, clientY: event.clientY };
            return;
          }
          event.currentTarget.setPointerCapture(event.pointerId);
          last.current = at;
          stroke(at, at, at.scale);
        }}
        onPointerMove={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          // In frame units, so the ring stays under the pointer when the picture is zoomed.
          const ratio = event.currentTarget.offsetWidth / Math.max(1, rect.width);
          setCursor({ x: (event.clientX - rect.left) * ratio, y: (event.clientY - rect.top) * ratio, ratio });
          const from = dragStart.current;
          if (from) {
            // A real drag draws a box; a small wobble still counts as a click.
            if (Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) >= 6)
              setDragBox(boxBetween(from, inside(point(event))));
            return;
          }
          if (!last.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const at = point(event);
          stroke(last.current, at, at.scale);
          last.current = at;
        }}
        onPointerUp={event => {
          last.current = undefined;
          const from = dragStart.current;
          if (!from) return;
          dragStart.current = undefined;
          setDragBox(undefined);
          const to = inside(point(event));
          const box = boxBetween(from, to);
          const dragged = Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) >= 6;
          if (dragged && onPickBox && box.width >= 4 && box.height >= 4) onPickBox(box);
          else if (!dragged) onPick(from.x, from.y, { more: event.shiftKey, less: event.altKey });
        }}
        onPointerCancel={() => {
          last.current = undefined;
          dragStart.current = undefined;
          setDragBox(undefined);
        }}
        onPointerLeave={() => setCursor(undefined)}
      />
      {tool === 'pick' && (dragBox ?? marks?.box) && (
        <span
          className={`ed-pick-box ${dragBox ? 'is-dragging' : ''}`}
          style={percentBox(dragBox ?? marks!.box!, width, height)}
          aria-hidden="true"
        />
      )}
      {tool === 'pick' &&
        !dragBox &&
        marks?.points.map((mark, index) => (
          <span
            key={index}
            className={`ed-pick-dot ${mark.label ? '' : 'is-less'}`}
            style={{ left: `${((mark.x + 0.5) * 100) / width}%`, top: `${((mark.y + 0.5) * 100) / height}%` }}
            aria-hidden="true"
          />
        ))}
      {cursor && tool !== 'pick' && (
        <span
          className="ed-brush"
          style={{ left: cursor.x, top: cursor.y, width: brush * cursor.ratio, height: brush * cursor.ratio }}
          aria-hidden="true"
        />
      )}
    </>
  );
});
