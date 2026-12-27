import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MissingOutputs } from '../src/main/missing-outputs';
import { StudioStore } from '../src/main/store';
import type { StoredGenerationRecord } from '../src/shared/types';

const dirs: string[] = [];
const stores: StudioStore[] = [];
function open(file?: string) {
  if (!file) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latent-records-test-'));
    dirs.push(root);
    file = path.join(root, 'studio.sqlite');
  }
  const store = new StudioStore(file);
  stores.push(store);
  return { store, file };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const record = (id: string, jobId: string, minute: number, prompt = id) =>
  ({
    id,
    jobId,
    createdAt: `2026-10-18T10:${String(minute).padStart(2, '0')}:00.000Z`,
    prompt,
  }) as unknown as StoredGenerationRecord;

describe('image library cache', () => {
  it('matches the database after inserts, out-of-order inserts and updates', () => {
    const { store, file } = open();
    store.records(); // Warm the cache so every write below goes through it.
    store.saveRecord(record('b', 'job1', 2));
    store.saveRecord(record('d', 'job2', 4));
    store.saveRecord(record('a', 'job1', 1));
    store.saveRecord(record('c', 'job2', 2));
    store.saveRecord({ ...record('b', 'job1', 9), prompt: 'edited' } as unknown as StoredGenerationRecord);
    const fresh = open(file).store;
    expect(store.records()).toEqual(fresh.records());
    expect(store.records().map(item => item.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(store.record('b')).toMatchObject({ prompt: 'edited' });
    expect(store.recordsForJob('job1').map(item => item.id)).toEqual(['b', 'a']);
    expect(store.recordsForJob('none')).toEqual([]);
  });

  it('bumps its revision on every write and never shares the caller’s object', () => {
    const { store } = open();
    const before = store.recordsRevision;
    const mine = record('a', 'job1', 1);
    store.records();
    store.saveRecord(mine);
    (mine as unknown as { prompt: string }).prompt = 'changed after saving';
    expect(store.recordsRevision).toBe(before + 1);
    expect(store.record('a')).toMatchObject({ prompt: 'a' });
    expect(Object.isFrozen(store.record('a'))).toBe(true);
  });

  it('shows a newly saved image in the gallery list, not a stale copy', () => {
    const { store } = open();
    store.saveRecord(record('a', 'job1', 1));
    // Wired the way the studio builds its history: present images only, cached per list.
    const missing = new MissingOutputs(
      () => store.records(),
      item => item.id,
      () => undefined,
    );
    expect(missing.visible(store.records()).map(item => item.id)).toEqual(['a']);
    store.saveRecord(record('b', 'job1', 2));
    expect(missing.visible(store.records()).map(item => item.id)).toEqual(['b', 'a']);
    store.saveRecord({ ...record('a', 'job1', 1), prompt: 'face fix linked' } as unknown as StoredGenerationRecord);
    expect(missing.visible(store.records())[1]).toMatchObject({ prompt: 'face fix linked' });
  });

  it('keeps engine graphs in the database, not in the library list', () => {
    const { store, file } = open();
    const graph = { '3': { class_type: 'KSampler', inputs: { steps: 28 } } };
    const full = {
      ...record('a', 'job1', 1),
      workflow: graph,
      advancedImage: { workflow: graph, workflowVersion: 'hires@1' },
      controlNet: { plan: { workflow: graph, applied: true } },
      qwenEdit: { plan: { workflow: graph, instruction: 'add a hat' }, lineage: { version: 1 } },
    } as unknown as StoredGenerationRecord;
    store.records();
    store.saveRecord(full);
    for (const current of [store, open(file).store]) {
      expect(JSON.stringify(current.records())).not.toContain('KSampler');
      expect(current.record('a')).toMatchObject({
        advancedImage: { workflowVersion: 'hires@1' },
        controlNet: { plan: { applied: true } },
        qwenEdit: { plan: { instruction: 'add a hat' }, lineage: { version: 1 } },
      });
      expect(current.storedRecord('a')).toEqual(full);
    }
    // Saving it again from the whole record keeps the graphs.
    store.saveRecord({ ...store.storedRecord('a')!, baseRecordId: 'b' });
    expect(open(file).store.storedRecord('a')).toEqual({ ...full, baseRecordId: 'b' });
    expect(store.storedRecord('none')).toBeUndefined();
  });

  it('holds parts that many pictures repeat only once', () => {
    const { store, file } = open();
    const picture = (id: string, minute: number) =>
      ({
        ...record(id, 'job1', minute),
        checkpoint: { id: 'fox', triggers: ['fox'] },
        loras: [{ id: 'fur', weight: 0.8 }],
        draft: { prompt: id, triggerWords: { fur: ['fluffy'] } },
      }) as unknown as StoredGenerationRecord;
    store.records();
    store.saveRecord(picture('a', 1));
    store.saveRecord(picture('b', 2));
    for (const [b, a] of [store.records(), open(file).store.records()]) {
      expect(a).toEqual(picture('a', 1));
      expect(b).toEqual(picture('b', 2));
      expect(a.checkpoint).toBe(b.checkpoint);
      expect(a.loras[0]).toBe(b.loras[0]);
      expect(a.draft.triggerWords).toBe(b.draft.triggerWords);
    }
  });

  it('hands out copies of settings and presets, refreshed after each save', () => {
    const { store } = open();
    const settings = store.settings();
    settings.theme = 'light';
    expect(store.settings().theme).not.toBe('light');
    store.saveSettings({ theme: 'light' });
    expect(store.settings().theme).toBe('light');
    const revision = store.presetsRevision;
    expect(store.presets()).toEqual([]);
    store.savePreset({ id: 'p', name: 'Mine', draft: store.draft() });
    expect(store.presets().map(preset => preset.name)).toEqual(['Mine']);
    store.deletePreset('p');
    expect(store.presets()).toEqual([]);
    expect(store.presetsRevision).toBe(revision + 2);
  });
});

describe('Create mode default', () => {
  it('starts new studios in Simple and keeps existing ones in Advanced', () => {
    expect(open().store.settings().createMode).toBe('simple');
    const { store } = open();
    store.setState('settings', { theme: 'dark' });
    expect(store.settings().createMode).toBe('advanced');
    store.saveSettings({ createMode: 'simple' });
    expect(store.settings().createMode).toBe('simple');
  });
});

it('opens with settings saved by a newer version instead of refusing to start', () => {
  const { store } = open();
  store.setState('settings', { theme: 'dark', someFutureOption: true });
  expect(store.settings().theme).toBe('dark');
  store.setState('settings', { theme: 'neon' });
  expect(store.settings().theme).toBe('dark');
});

it('moves an existing studio to the dark amber look once, then respects later choices', () => {
  const first = open();
  first.store.setState('settings', { theme: 'system', accent: 'iris', createMode: 'simple' });
  first.store.setState('darkroomLook', false);
  const { store, file } = open(first.file);
  expect(store.settings()).toMatchObject({ theme: 'dark', accent: 'amber', createMode: 'simple' });
  store.saveSettings({ theme: 'light', accent: 'rose' });
  expect(open(file).store.settings()).toMatchObject({ theme: 'light', accent: 'rose' });
});

describe('shared engine fingerprints', () => {
  const identity = (sha: string, python: string) => ({
    schema: 1,
    sha256: sha.repeat(64),
    observedAt: '2026-10-18T10:00:00.000Z',
    data: { python: { version: python } },
  });
  const withIdentity = (id: string, minute: number, sha: string, python = '3.12') =>
    ({ ...record(id, 'job', minute), runtimeIdentity: identity(sha, python) }) as unknown as StoredGenerationRecord;

  it('stores each fingerprint once and gives records the full value back', () => {
    const { store, file } = open();
    store.records();
    store.saveRecord(withIdentity('a', 1, 'a'));
    store.saveRecord(withIdentity('b', 2, 'a'));
    const reopened = open(file).store.records();
    expect(reopened.map(item => item.runtimeIdentity)).toEqual([identity('a', '3.12'), identity('a', '3.12')]);
    expect(reopened[0].runtimeIdentity!.data).toBe(reopened[1].runtimeIdentity!.data);
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file);
    expect(String(db.prepare("SELECT value FROM records WHERE id='a'").get()!.value)).not.toContain('python');
    db.close();
  });

  it('moves older inline fingerprints over once, keeping a clashing one inline', () => {
    const { store, file } = open();
    stores.splice(stores.indexOf(store), 1);
    store.close();
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec("DELETE FROM state WHERE key='records.sharedIdentities'");
    const insert = db.prepare('INSERT INTO records(id,job_id,created_at,value) VALUES(?,?,?,?)');
    const graph = { '3': { class_type: 'KSampler', inputs: {} } };
    for (const item of [
      { ...withIdentity('a', 1, 'b'), workflow: graph },
      withIdentity('b', 2, 'b'),
      withIdentity('c', 3, 'b', 'other'),
    ])
      insert.run(item.id, item.jobId, item.createdAt, JSON.stringify(item));
    db.close();
    const moved = open(file).store;
    const list = moved.records();
    expect(moved.storedRecord('a')!.workflow).toEqual({ '3': { class_type: 'KSampler', inputs: {} } });
    expect(list.map(item => (item.runtimeIdentity!.data as { python: { version: string } }).python.version)).toEqual([
      'other',
      '3.12',
      '3.12',
    ]);
    const check = new DatabaseSync(file);
    const inline = check.prepare("SELECT count(*) n FROM records WHERE value LIKE '%python%'").get()!.n;
    check.close();
    expect(Number(inline)).toBe(1);
  });
});
