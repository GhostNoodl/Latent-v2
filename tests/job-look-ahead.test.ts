import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import sharp from 'sharp';
import { JobService } from '../src/main/jobs';
import { createPaths } from '../src/main/paths';
import { StudioStore } from '../src/main/store';
import { DEFAULT_DRAFT } from '../src/shared/defaults';
import type { ModelAsset } from '../src/shared/types';

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
const model = (name: string) =>
  ({
    id: `checkpoint:${name}`,
    filename: name,
    name,
    kind: 'checkpoint',
    family: 'illustrious',
    bytes: 1,
    sha256: 'a'.repeat(64),
    triggers: [],
    status: 'ready',
  }) as unknown as ModelAsset;

/** A stand-in engine: `finish()` completes whatever it is running. */
async function studio(files: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latent-ahead-'));
  closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = createPaths(root);
  const engine = {
    files: [...files],
    running: undefined as { id: string; prompt: Record<string, any> } | undefined,
    history: {} as Record<string, unknown>,
    /** What happened, in order. */
    log: [] as string[],
    async finish() {
      const { id, prompt } = engine.running!;
      const [node, save] = Object.entries(prompt).find(([, value]) => value.class_type === 'SaveImage')!;
      const filename = `${save.inputs.filename_prefix.replace('%batch_num%', '0')}_00001_.png`;
      await sharp({ create: { width: 512, height: 512, channels: 3, background: '#456' } })
        .png()
        .toFile(path.join(paths.outputs, filename));
      engine.history[id] = {
        status: { completed: true, status_str: 'success', messages: [] },
        outputs: { [node]: { images: [{ filename, subfolder: '', type: 'output' }] } },
      };
      engine.running = undefined;
      engine.log.push('finished');
    },
  };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = request.url!;
    const reply = (value: unknown) => response.end(JSON.stringify(value));
    if (url === '/queue')
      return reply({ queue_running: engine.running ? [[0, engine.running.id]] : [], queue_pending: [] });
    if (url.startsWith('/history/')) {
      const id = url.split('/')[2];
      return reply(engine.history[id] ? { [id]: engine.history[id] } : {});
    }
    if (url === '/object_info') {
      engine.log.push(engine.running ? 'looked while busy' : 'looked while idle');
      const names = ['CLIPSetLastLayer', 'CLIPTextEncode', 'EmptyLatentImage', 'KSampler', 'VAEDecode', 'SaveImage'];
      return reply({
        ...Object.fromEntries(names.map(name => [name, {}])),
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [engine.files] } } },
      });
    }
    if (url === '/prompt') {
      const { prompt_id, prompt } = JSON.parse(body);
      engine.running = { id: prompt_id, prompt };
      engine.log.push('started');
      return reply({ prompt_id });
    }
    response.statusCode = 404;
    reply({});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = new StudioStore(paths.database);
  closers.push(() => store.close());
  const models = { assets: files.map(model), refresh: async () => models.assets };
  const service = new JobService(
    paths,
    store,
    models as any,
    { status: () => ({ state: 'ready', version: 'test' }), getUrl: () => address } as any,
    () => {},
    () => {},
    'test',
  );
  closers.push(() => service.dispose());
  const add = (name: string) =>
    service.enqueue({ ...DEFAULT_DRAFT, prompt: 'a fox', checkpointId: `checkpoint:${name}`, width: 512, height: 512 });
  /** Runs the queue until `done`. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) {
      await service.tick();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(done()).toBe(true);
  };
  return { engine, service, models, add, until };
}

it('looks up the next picture while the current one runs, so nothing waits in between', async () => {
  const { engine, service, add, until } = await studio(['fox.safetensors']);
  await add('fox.safetensors');
  await add('fox.safetensors');
  await until(() => Boolean(engine.running) && engine.log.includes('looked while busy'));
  await engine.finish();
  await until(() => Boolean(engine.running));
  await engine.finish();
  await until(() => service.jobs().every(job => job.status === 'completed'));
  expect(engine.log).toEqual(['looked while idle', 'started', 'looked while busy', 'finished', 'started', 'finished']);
});

it('looks again when a model was added after the early look', async () => {
  const { engine, service, models, add, until } = await studio(['fox.safetensors']);
  await add('fox.safetensors');
  await add('fox.safetensors');
  await until(() => engine.log.includes('looked while busy'));
  await service.cancel(service.jobs()[1].id);
  engine.files.push('new.safetensors');
  models.assets.push(model('new.safetensors'));
  await add('new.safetensors');
  await engine.finish();
  await until(() => Boolean(engine.running));
  expect(engine.log.slice(-3)).toEqual(['finished', 'looked while idle', 'started']);
  expect(service.jobs().at(-1)).toMatchObject({ status: 'running' });
});

it('forgets an early look when nothing followed it', async () => {
  const { engine, service, add, until } = await studio(['fox.safetensors']);
  await add('fox.safetensors');
  await add('fox.safetensors');
  await until(() => engine.log.includes('looked while busy'));
  await service.cancel(service.jobs()[1].id);
  await engine.finish();
  await until(() => !service.hasActive());
  await service.tick();
  await add('fox.safetensors');
  await until(() => Boolean(engine.running));
  expect(engine.log.slice(-2)).toEqual(['looked while idle', 'started']);
});
