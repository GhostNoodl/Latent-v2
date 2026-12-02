import { afterEach, expect, it, vi } from 'vitest';
import { MissingOutputs } from '../src/main/missing-outputs';
import { OutputTrash, type OutputTrashOptions } from '../src/main/output-trash';
import type { GenerationRecord } from '../src/shared/types';

afterEach(() => vi.useRealTimers());

function setup(overrides: Partial<OutputTrashOptions> = {}) {
  const held = new Set<string>();
  const recycled: string[] = [];
  const failed: number[] = [];
  const trash = new OutputTrash({
    delayMs: 10_000,
    hold: ids => ids.forEach(id => held.add(id)),
    release: ids => ids.forEach(id => held.delete(id)),
    files: async ids => ids.map(id => `/out/${id}.png`),
    recycle: async file => void recycled.push(file),
    checked: async () => undefined,
    failed: count => void failed.push(count),
    ...overrides,
  });
  return { trash, held, recycled, failed };
}

it('hides pictures at once and only recycles them after the undo window', async () => {
  vi.useFakeTimers();
  const { trash, held, recycled } = setup();
  await trash.stage(['a', 'b']);
  expect([...held]).toEqual(['a', 'b']);
  expect(recycled).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(recycled.sort()).toEqual(['/out/a.png', '/out/b.png']);
  expect(held.size).toBe(0);
});

it('Undo brings pictures back and never touches the files', async () => {
  vi.useFakeTimers();
  const { trash, held, recycled } = setup();
  const undoId = await trash.stage(['a']);
  expect(trash.undo(undoId)).toBe(true);
  expect(held.size).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(recycled).toEqual([]);
  expect(trash.undo(undoId)).toBe(false);
});

it('flush moves everything still waiting, for closing the app', async () => {
  const { trash, recycled } = setup();
  await trash.stage(['a']);
  await trash.stage(['b']);
  await trash.flush();
  expect(recycled.sort()).toEqual(['/out/a.png', '/out/b.png']);
});

it('reports files the Recycle Bin refused and shows them again', async () => {
  const { trash, held, failed } = setup({
    recycle: async file => {
      if (file.includes('b')) throw new Error('in use');
    },
  });
  await trash.stage(['a', 'b']);
  await trash.flush();
  expect(failed).toEqual([1]);
  expect(held.size).toBe(0);
});

it('hidden pictures leave the job history once every picture of a job is gone', () => {
  const records = [
    { id: 'a1', jobId: 'a', filename: 'a1.png' },
    { id: 'a2', jobId: 'a', filename: 'a2.png' },
    { id: 'b1', jobId: 'b', filename: 'b1.png' },
  ] as GenerationRecord[];
  let changes = 0;
  const missing = new MissingOutputs(
    () => records,
    record => record.filename,
    () => changes++,
  );
  missing.hold(['a1', 'b1']);
  expect(missing.visible(records).map(record => record.id)).toEqual(['a2']);
  expect(missing.goneJobIds(records)).toEqual(['b']);
  expect(missing.goneJobIds(records)).toBe(missing.goneJobIds(records));
  missing.hold(['a2']);
  expect(missing.goneJobIds(records).sort()).toEqual(['a', 'b']);
  missing.release(['a1', 'a2', 'b1']);
  expect(missing.visible(records)).toHaveLength(3);
  expect(missing.goneJobIds(records)).toEqual([]);
  expect(changes).toBe(3);
});
