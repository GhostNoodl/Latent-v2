import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Fake detector processes: each answers one JSON line per request line, like the real worker. */
const spawned: { args: string[]; killed: boolean; requests: unknown[] }[] = [];
vi.mock('node:child_process', async original => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => {
        record.killed = true;
        setImmediate(() => child.emit('close', null));
        return true;
      },
    });
    const record = { args, killed: false, requests: [] as unknown[] };
    spawned.push(record);
    let buffer = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const request = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        record.requests.push(request);
        if (request.filename === 'hang') continue;
        const answer =
          request.filename === 'bad' ? { error: 'The source changed before face detection.' } : { ok: request.profile };
        setImmediate(() => child.stdout.write(JSON.stringify(answer) + '\n'));
      }
    });
    return child;
  },
}));

const { FaceDetailerService } = await import('../src/main/face-detailer');
const { StudioStore } = await import('../src/main/store');
const { createPaths } = await import('../src/main/paths');

let sandbox: string;
let store: InstanceType<typeof StudioStore>;
let service: InstanceType<typeof FaceDetailerService>;
beforeEach(async () => {
  spawned.length = 0;
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-face-worker-'));
  const paths = createPaths(path.join(sandbox, 'studio'));
  store = new StudioStore(paths.database);
  service = new FaceDetailerService(paths, store, () => {});
});
afterEach(async () => {
  await service.dispose();
  store.close();
  await fs.rm(sandbox, { recursive: true, force: true });
});

const detect = (filename: string, profile = 'illustrated', signal = new AbortController().signal) =>
  (service as any).runWorker(filename, 64, 64, { profile, sourceSha256: 'a'.repeat(64), confidence: 0.5 }, signal);

it('keeps one detector running between pictures and restarts it for another style', async () => {
  expect(await detect('one')).toEqual({ ok: 'illustrated' });
  expect(await detect('two')).toEqual({ ok: 'illustrated' });
  expect(spawned).toHaveLength(1);
  expect(spawned[0].requests).toHaveLength(2);
  expect(await detect('three', 'anime')).toEqual({ ok: 'anime' });
  expect(spawned).toHaveLength(2);
  expect(spawned[0].killed).toBe(true);
});

it('reports a failed picture without losing the warm detector', async () => {
  await expect(detect('bad')).rejects.toThrow('The source changed before face detection.');
  expect(await detect('fine')).toEqual({ ok: 'illustrated' });
  expect(spawned).toHaveLength(1);
});

it('drops a detector that was canceled mid-picture and starts fresh next time', async () => {
  const abort = new AbortController();
  const pending = detect('hang', 'illustrated', abort.signal);
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await expect(pending).rejects.toThrow('Face detection canceled.');
  expect(spawned[0].killed).toBe(true);
  expect(await detect('next')).toEqual({ ok: 'illustrated' });
  expect(spawned).toHaveLength(2);
});
