// @vitest-environment jsdom
import React, { act, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AutoPickOptions, useAutoPick } from '../src/renderer/AutoPickOptions';
import type { EditPaintHandle, PaintTool } from '../src/renderer/EditPaint';
import { validateSegmentationRequest } from '../src/main/segmentation';
import type { SegmentationRequest } from '../src/shared/segmentation-types';

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

type Pick = ReturnType<typeof useAutoPick>;
async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let count = 0;
  const suggestMask = vi.fn(async (_request: SegmentationRequest) => ({ mask: { id: `mask-${++count}` } }));
  vi.stubGlobal('latent', { suggestMask });
  let remembered = false;
  const paint = {
    addMask: vi.fn(async (_url: string, _options?: { replaceLast?: boolean; remove?: boolean }) => {
      remembered = true;
    }),
    hasPick: () => remembered,
    undoPick: vi.fn(() => {
      remembered = false;
      return true;
    }),
  };
  const forgetPaint = () => {
    remembered = false;
  };
  const seen: Pick[] = [];
  const report = (value: Pick) => void seen.push(value);
  function Harness({ tool, onPick }: { tool: PaintTool; onPick: (value: Pick) => void }) {
    const handle = useRef(paint as unknown as EditPaintHandle);
    const pick = useAutoPick({ paint: handle, tool, sourceId: async () => 'src_1', run: task => task() });
    useEffect(() => onPick(pick));
    return (
      <span className="ed-tools">
        <AutoPickOptions settings={pick.settings} canUndo={pick.canUndo} onChange={pick.change} onUndo={pick.undo} />
      </span>
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (tool: PaintTool) => act(async () => root.render(<Harness tool={tool} onPick={report} />));
  await render('pick');
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(item => item.textContent === label || item.ariaLabel === label)!;
  return { host, render, suggestMask, paint, forgetPaint, button, pick: () => seen.at(-1)! };
}
const plain = { more: false, less: false };

it('picks a medium part by default and lets Shift and Alt clicks reshape that pick', async () => {
  const view = await mount();
  await act(async () => view.pick().click(100, 120, plain));
  expect(view.suggestMask).toHaveBeenLastCalledWith({
    sourceId: 'src_1',
    points: [{ x: 100, y: 120, label: 1 }],
    level: 'medium',
  });
  expect(view.paint.addMask).toHaveBeenLastCalledWith('latent-asset://mask/mask-1', {
    replaceLast: false,
    remove: false,
  });

  await act(async () => view.pick().click(140, 120, { more: true, less: false }));
  await act(async () => view.pick().click(90, 60, { more: false, less: true }));
  expect(view.suggestMask.mock.lastCall![0].points).toEqual([
    { x: 100, y: 120, label: 1 },
    { x: 140, y: 120, label: 1 },
    { x: 90, y: 60, label: 0 },
  ]);
  expect(view.paint.addMask).toHaveBeenLastCalledWith('latent-asset://mask/mask-3', {
    replaceLast: true,
    remove: false,
  });
  expect(view.pick().marks?.points).toHaveLength(3);

  // A plain click starts a fresh pick and keeps the earlier one painted.
  await act(async () => view.pick().click(300, 300, plain));
  expect(view.suggestMask.mock.lastCall![0].points).toEqual([{ x: 300, y: 300, label: 1 }]);
  expect(view.paint.addMask.mock.lastCall![1]).toEqual({ replaceLast: false, remove: false });
});

it('redoes the last pick when an option changes, and remembers the size', async () => {
  const view = await mount();
  await act(async () => view.pick().box({ x: 10, y: 20, width: 200, height: 300 }));
  expect(view.suggestMask.mock.lastCall![0]).toEqual({
    sourceId: 'src_1',
    points: [],
    box: { x: 10, y: 20, width: 200, height: 300 },
    level: 'medium',
  });
  await act(async () => view.button('Whole').click());
  expect(view.suggestMask).toHaveBeenCalledTimes(2);
  expect(view.suggestMask.mock.lastCall![0].level).toBe('large');
  expect(view.paint.addMask.mock.lastCall![1]).toEqual({ replaceLast: true, remove: false });
  expect(view.button('Whole').getAttribute('aria-pressed')).toBe('true');

  await act(async () => view.pick().change({ grow: 12 }));
  expect(view.suggestMask.mock.lastCall![0].grow).toBe(12);
  await act(async () => view.button('Picks take paint away').click());
  expect(view.paint.addMask.mock.lastCall![1]).toEqual({ replaceLast: true, remove: true });
  expect(JSON.parse(window.localStorage.getItem('latent.auto-pick')!).level).toBe('large');
});

it('undoes a pick, and stops reshaping once the paint has moved on', async () => {
  const view = await mount();
  expect(view.button('Undo the last pick').disabled).toBe(true);
  // Alt with nothing picked has nothing to cut.
  await act(async () => view.pick().click(5, 5, { more: false, less: true }));
  expect(view.suggestMask).not.toHaveBeenCalled();

  await act(async () => view.pick().click(50, 50, plain));
  await act(async () => view.button('Undo the last pick').click());
  expect(view.paint.undoPick).toHaveBeenCalledTimes(1);
  expect(view.pick().marks).toBeUndefined();
  await act(async () => view.button('Small').click());
  expect(view.suggestMask).toHaveBeenCalledTimes(1);

  // Clearing the paint forgets the pick, so a Shift click starts over.
  await act(async () => view.pick().click(50, 50, plain));
  view.forgetPaint();
  await act(async () => view.pick().click(70, 70, { more: true, less: false }));
  expect(view.suggestMask.mock.lastCall![0].points).toEqual([{ x: 70, y: 70, label: 1 }]);
  expect(view.paint.addMask.mock.lastCall![1]!.replaceLast).toBe(false);

  // So does switching to the brush.
  await view.render('brush');
  await view.render('pick');
  expect(view.pick().marks).toBeUndefined();
});

it('keeps the earlier pick when a reshape fails', async () => {
  const view = await mount();
  await act(async () => view.pick().click(50, 50, plain));
  view.suggestMask.mockRejectedValueOnce(new Error('nope'));
  await act(async () => {
    view.pick().click(60, 60, { more: true, less: false });
    await Promise.resolve();
  });
  expect(view.pick().marks?.points).toHaveLength(1);
});

it('accepts a pick size and an edge change within limits', () => {
  const base = { sourceId: 'src_00000000-0000-4000-8000-000000000000', points: [{ x: 1, y: 1, label: 1 as const }] };
  expect(validateSegmentationRequest({ ...base, level: 'small', grow: -32 }, 64, 64)).toMatchObject({
    level: 'small',
    grow: -32,
  });
  expect(() => validateSegmentationRequest({ ...base, grow: 65 }, 64, 64)).toThrow();
  expect(() => validateSegmentationRequest({ ...base, grow: 1.5 }, 64, 64)).toThrow();
  expect(() => validateSegmentationRequest({ ...base, level: 'huge' as never }, 64, 64)).toThrow();
});
