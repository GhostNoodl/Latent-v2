import { describe, expect, it } from 'vitest';
import { SnapshotSender, type LightSnapshot, type SnapshotSources } from '../src/main/snapshot-sender';
import { applySnapshotChanges } from '../src/shared/snapshot-changes';
import type { AppSnapshot, GenerationRecord, Preset, StudioJob } from '../src/shared/types';

const job = (id: string, progress = 0) => ({ id, status: 'running', progress }) as unknown as StudioJob;

function fixture() {
  const state = {
    light: { draft: { prompt: 'a' } } as unknown as LightSnapshot,
    history: [] as GenerationRecord[],
    historyRevision: 0,
    presets: [] as Preset[],
    presetsRevision: 0,
    jobs: [job('a'), job('b')],
    dirty: new Set<string>(),
    now: 0,
    calls: { history: 0, jobs: 0 },
  };
  const sources: SnapshotSources = {
    light: () => structuredClone(state.light),
    history: () => {
      state.calls.history++;
      return state.history;
    },
    historyRevision: () => String(state.historyRevision),
    presets: () => state.presets,
    presetsRevision: () => state.presetsRevision,
    jobs: {
      jobs: () => {
        state.calls.jobs++;
        return structuredClone(state.jobs);
      },
      jobOrder: () => state.jobs.map(item => item.id),
      jobSnapshot: id => structuredClone(state.jobs.find(item => item.id === id)),
      takeChangedJobIds: () => {
        const dirty = state.dirty;
        state.dirty = new Set();
        return dirty;
      },
    },
  };
  const sender = new SnapshotSender(sources, () => state.now);
  const window = sender.remember(sender.snapshot());
  state.calls = { history: 0, jobs: 0 };
  return { state, sender, window };
}

describe('snapshot pushes', () => {
  it('sends nothing, and reads no large list, when nothing changed', () => {
    const { state, sender } = fixture();
    expect(sender.patch()).toBeUndefined();
    expect(state.calls).toEqual({ history: 0, jobs: 0 });
  });

  it('sends one job for a progress tick and the window ends up with the same list', () => {
    const { state, sender, window } = fixture();
    state.jobs[1] = job('b', 5);
    state.dirty.add('b');
    const patch = sender.patch()!;
    expect(patch.jobs).toBeUndefined();
    expect(patch.jobUpdates).toEqual([job('b', 5)]);
    expect(state.calls.jobs).toBe(0);
    expect(applySnapshotChanges(window as AppSnapshot, patch).jobs).toEqual(state.jobs);
  });

  it('sends only the new job and the order when a job arrives or leaves', () => {
    const { state, sender, window } = fixture();
    state.jobs.push(job('c'), job('d'));
    state.dirty.add('c');
    const patch = sender.patch()!;
    expect(patch.jobs).toBeUndefined();
    expect(patch.jobOrder).toEqual(['a', 'b', 'c', 'd']);
    expect(patch.jobUpdates?.map(item => item.id)).toEqual(['c', 'd']);
    const after = applySnapshotChanges(window as AppSnapshot, patch);
    expect(after.jobs).toEqual(state.jobs);
    expect(sender.patch()).toBeUndefined();
    state.jobs.splice(0, 1);
    const removed = sender.patch()!;
    expect(removed.jobUpdates).toBeUndefined();
    expect(applySnapshotChanges(after, removed).jobs).toEqual(state.jobs);
  });

  it('sends a new picture and the id order instead of the whole library', () => {
    const { state, sender, window } = fixture();
    const record = (id: string) => ({ id, filename: `${id}.png` }) as unknown as GenerationRecord;
    state.history = [record('r2'), record('r1'), record('r0')];
    state.historyRevision++;
    const first = sender.patch()!;
    expect(first.history).toHaveLength(3); // The window had nothing yet.
    const base = applySnapshotChanges(window as AppSnapshot, first);
    state.history = [record('r3'), ...state.history];
    state.historyRevision++;
    const patch = sender.patch()!;
    expect(patch.history).toBeUndefined();
    expect(patch.historyUpdates?.map(item => item.id)).toEqual(['r3']);
    expect(patch.historyOrder).toEqual(['r3', 'r2', 'r1', 'r0']);
    const next = applySnapshotChanges(base, patch);
    expect(next.history).toEqual(state.history);
    // Unchanged records keep their identity, so the window does not redraw them.
    expect(next.history[1]).toBe(base.history[0]);
    // A changed record (a new object) and a hidden one.
    state.history = [state.history[0], record('r2'), state.history[3]];
    state.historyRevision++;
    const edit = sender.patch()!;
    expect(edit.historyUpdates?.map(item => item.id)).toEqual(['r2']);
    expect(applySnapshotChanges(next, edit).history.map(item => item.id)).toEqual(['r3', 'r2', 'r0']);
  });

  it('catches a job that changed without being marked, on the periodic recheck', () => {
    const { state, sender } = fixture();
    state.jobs[0] = job('a', 3);
    expect(sender.patch()).toBeUndefined();
    state.now = 5000;
    expect(sender.patch()?.jobUpdates).toEqual([job('a', 3)]);
  });

  it('sends the library and presets only when their revision moves', () => {
    const { state, sender } = fixture();
    state.historyRevision++;
    expect(sender.patch()).toEqual({ history: [] });
    state.presetsRevision++;
    expect(sender.patch()).toEqual({ presets: [] });
    state.light = { draft: { prompt: 'b' } } as unknown as LightSnapshot;
    expect(sender.patch()).toEqual({ draft: { prompt: 'b' } });
    expect(state.calls.history).toBe(1);
  });
});
