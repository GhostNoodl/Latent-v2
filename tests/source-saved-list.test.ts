import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SourceImageService } from '../src/main/source-images';
import { StudioStore } from '../src/main/store';
import { createPaths, inside } from '../src/main/paths';
import { savedSources, type SourceImageAsset } from '../src/shared/source-types';
import type { AppPaths, StoredGenerationRecord } from '../src/shared/types';

const png = (shade = 240) => {
  const image = new PNG({ width: 64, height: 64 });
  image.data.fill(shade);
  return new Uint8Array(PNG.sync.write(image));
};

describe('saved sources list', () => {
  let sandbox: string;
  let paths: AppPaths;
  let store: StudioStore;
  let sources: SourceImageService;
  beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-sources-tests-'));
    paths = createPaths(path.join(sandbox, 'studio'));
    store = new StudioStore(paths.database);
    sources = new SourceImageService(paths, store);
  });
  afterEach(async () => {
    store.close();
    const resolved = path.resolve(sandbox);
    if (!inside(os.tmpdir(), resolved) || !path.basename(resolved).startsWith('latent-sources-tests-'))
      throw new Error('Unsafe test cleanup.');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  async function galleryImage(id: string, shade: number) {
    const filename = `${id}.png`;
    await fs.mkdir(paths.outputs, { recursive: true });
    await fs.writeFile(path.join(paths.outputs, filename), png(shade));
    store.saveRecord({ id, jobId: 'job', createdAt: new Date().toISOString(), filename } as StoredGenerationRecord);
    return path.join(paths.outputs, filename);
  }

  it('only lists what someone kept, newest pick first', async () => {
    const auto = await sources.importBytes(png(10), 'auto.png');
    const first = await sources.importBytes(png(20), 'first.png');
    const second = await sources.importBytes(png(30), 'second.png');
    await sources.keep(first.id);
    await new Promise(resolve => setTimeout(resolve, 5));
    await sources.keep(second.id);
    expect(savedSources(sources.list().sources).map(item => item.id)).toEqual([second.id, first.id]);
    // A source the settings already use stays visible.
    expect(savedSources(sources.list().sources, auto.id).map(item => item.id)).toContain(auto.id);
    expect(await sources.forget([second.id])).toBe(1);
    expect(savedSources(sources.list().sources).map(item => item.id)).toEqual([first.id]);
    expect(await sources.forget(null)).toBe(1);
    expect(savedSources(sources.list().sources)).toEqual([]);
    // Forgetting never removes the files.
    expect((await sources.resolve(first.id)).source.id).toBe(first.id);
  });

  it('reuses the source when the same gallery image is used again', async () => {
    const id = 'a'.repeat(32);
    const file = await galleryImage(id, 50);
    const one = await sources.importFile(file, id);
    const two = await sources.importFile(file, id);
    expect(two.id).toBe(one.id);
    expect(sources.list().sources).toHaveLength(1);
  });

  it('never reuses a Live paint sketch for another import', async () => {
    const sketch = await sources.importLiveSketch(png(70));
    const photo = await sources.importBytes(png(70), 'photo.png');
    expect(photo.id).not.toBe(sketch.id);
  });

  it('keeps hand-picked sources from older versions and drops automatic copies', async () => {
    const id = 'b'.repeat(32);
    const file = await galleryImage(id, 90);
    const picked = await sources.importBytes(png(91), 'picked.png');
    const copy = await sources.importFile(file, id);
    const sketch = await sources.importLiveSketch(png(92));
    // Pretend these came from before "kept" existed.
    const inventory = sources.list();
    for (const item of inventory.sources) delete (item as SourceImageAsset).keptAt;
    store.setState('source-images:v1', inventory);
    store.setState('source-images:kept-migration:v1', false);
    const upgraded = new SourceImageService(paths, store);
    const kept = savedSources(upgraded.list().sources).map(item => item.id);
    expect(kept).toEqual([picked.id]);
    expect(kept).not.toContain(copy.id);
    expect(kept).not.toContain(sketch.id);
  });

  it('frees old copies of gallery images and puts them back when a recipe needs them', async () => {
    const id = 'c'.repeat(32);
    const file = await galleryImage(id, 120);
    const copy = await sources.importFile(file, id);
    const kept = await sources.keep(
      (await sources.importFile(await galleryImage('d'.repeat(32), 130), 'd'.repeat(32))).id,
    );
    const original = path.join(paths.inputs, 'source-images', copy.id, 'original.png');
    expect(await sources.trimCopies()).toBe(0); // Too new.
    const later = Date.now() + 3 * 24 * 60 * 60 * 1000;
    expect(await sources.trimCopies(later)).toBe(1); // The kept one stays whole.
    await expect(fs.access(original)).rejects.toThrow();
    const resolved = await sources.resolve(copy.id);
    expect(resolved.source.id).toBe(copy.id);
    await fs.access(original);
    expect((await sources.resolve(kept.id)).source.id).toBe(kept.id);
    // The gallery image itself is untouched.
    expect(Buffer.from(await fs.readFile(file)).equals(Buffer.from(png(120)))).toBe(true);
  });
});
