import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPaths } from '../src/main/paths';
import { StudioStore } from '../src/main/store';
import { ModelService } from '../src/main/models';
import { ModelLocationService, type ModelLocationOptions } from '../src/main/model-locations';
import { availableModelFilename, cleanModelFilename } from '../src/shared/model-names';
import { skippedModelsMessage } from '../src/shared/model-locations';
const fixtures: Array<{ root: string; store: StudioStore }> = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.store.close();
    await fs.rm(f.root, { recursive: true, force: true });
  }
});
async function fixture(options: ModelLocationOptions = { assertChangesAllowed: () => {} }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-model-files-')),
    paths = createPaths(root),
    store = new StudioStore(paths.database);
  fixtures.push({ root, store });
  const name = 'civitai_1_2_3_Example-v2-fp16.safetensors';
  const header = Buffer.from(JSON.stringify({ weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } })),
    length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  const original = path.join(paths.models, 'loras', name);
  await fs.writeFile(original, Buffer.concat([length, header, Buffer.alloc(4)]));
  const models = new ModelService(paths, store, () => {}),
    locations = new ModelLocationService(paths, store, models, options);
  await locations.initialize();
  await models.refresh();
  const asset = models.assets.find(a => a.filename === name)!;
  expect(asset.status).toBe('ready');
  return { root, paths, store, models, locations, asset, original };
}
it('cleans IDs while retaining model version and precision, and avoids case-insensitive collisions', () => {
  expect(cleanModelFilename('civitai_1_2_3_Example-v2-fp16.safetensors')).toBe('Example-v2-fp16.safetensors');
  expect(cleanModelFilename('CON.safetensors')).toBe('model-CON.safetensors');
  expect(availableModelFilename('Example.safetensors', 'a'.repeat(64), ['EXAMPLE.safetensors'])).toBe(
    'Example-aaaaaaaa.safetensors',
  );
});
it('renames without changing identity, hides deliberately removed entries and recognizes restored files', async () => {
  const f = await fixture(),
    filename = cleanModelFilename(f.asset.filename);
  await f.locations.moveModel({
    modelId: f.asset.id,
    expectedSha256: f.asset.sha256!,
    destinationFolder: '',
    filename,
  });
  await f.models.refresh();
  expect(f.models.assets.find(a => a.id === f.asset.id)?.filename).toBe(filename);
  expect(f.locations.scanBindings()[0].aliases).toContain(f.asset.filename);
  const recycled = path.join(f.root, 'fixture-recycled.safetensors');
  await f.locations.deleteModel({ modelId: f.asset.id, expectedSha256: f.asset.sha256! }, p => fs.rename(p, recycled));
  await f.models.refresh();
  expect(f.models.assets.find(a => a.id === f.asset.id)).toBeUndefined();
  await fs.rename(recycled, path.join(f.paths.models, 'loras', filename));
  await f.models.refresh();
  expect(f.models.assets.find(a => a.id === f.asset.id)?.status).toBe('ready');
});
it('preserves files and registry when the recycle operation fails', async () => {
  const f = await fixture();
  await expect(
    f.locations.deleteModel({ modelId: f.asset.id, expectedSha256: f.asset.sha256! }, async () => {
      throw Error('Recycle unavailable');
    }),
  ).rejects.toThrow('Recycle unavailable');
  await f.models.refresh();
  expect(f.models.assets.find(a => a.id === f.asset.id)?.status).toBe('ready');
  expect(f.locations.scanBindings()).toHaveLength(0);
});
it('refuses changed bytes and occupied destinations', async () => {
  const f = await fixture();
  const occupied = path.join(f.paths.models, 'loras', 'occupied.safetensors');
  await fs.copyFile(f.original, occupied);
  await expect(
    f.locations.moveModel({
      modelId: f.asset.id,
      expectedSha256: f.asset.sha256!,
      destinationFolder: '',
      filename: 'occupied.safetensors',
    }),
  ).rejects.toThrow('already exists');
  await fs.appendFile(f.original, 'changed');
  let recycled = false;
  await expect(
    f.locations.deleteModel({ modelId: f.asset.id, expectedSha256: f.asset.sha256! }, async () => {
      recycled = true;
    }),
  ).rejects.toThrow();
  expect(recycled).toBe(false);
  expect(await fs.stat(occupied)).toBeTruthy();
});

it('imports NoobAI as an Illustrious-family SDXL derivative despite a generic architecture header', async () => {
  const f = await fixture();
  const file = path.join(f.root, 'NoobAI-XL-v1.safetensors');
  const header = Buffer.from(
      JSON.stringify({
        __metadata__: { 'modelspec.architecture': 'stable-diffusion-xl-v1-base' },
        weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] },
      }),
    ),
    length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  await fs.writeFile(file, Buffer.concat([length, header, Buffer.alloc(4)]));
  await f.models.importFiles([file], 'checkpoint');
  expect(f.models.assets.find(a => a.filename === 'NoobAI-XL-v1.safetensors')).toMatchObject({
    family: 'illustrious',
    status: 'ready',
  });
});
it('deletes a model while the engine is running, and still refuses folder changes', async () => {
  const f = await fixture({
    assertChangesAllowed: () => {
      throw new Error('Stop the image engine before changing model folders.');
    },
    assertDeleteAllowed: () => {},
  });
  await expect(
    f.locations.moveModel({
      modelId: f.asset.id,
      expectedSha256: f.asset.sha256!,
      destinationFolder: '',
      filename: 'Renamed.safetensors',
    }),
  ).rejects.toThrow('Stop the image engine');
  const recycled = path.join(f.root, 'fixture-recycled.safetensors');
  await f.locations.deleteModel({ modelId: f.asset.id, expectedSha256: f.asset.sha256! }, p => fs.rename(p, recycled));
  await f.models.refresh();
  expect(f.models.assets.find(a => a.id === f.asset.id)).toBeUndefined();
});
async function twoModels(options: { external?: boolean } = {}) {
  const f = await fixture();
  const loras = path.join(f.paths.models, 'loras');
  // Installed Qwen Edit LoRAs are what makes Latent check its own model folders.
  await fs.mkdir(path.join(f.paths.models, 'qwen-edit-loras'));
  await fs.copyFile(f.original, path.join(loras, 'plain.safetensors'));
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-elsewhere-'));
  try {
    if (options.external) {
      await fs.copyFile(f.original, path.join(elsewhere, 'reused.safetensors'));
      await fs.copyFile(f.original, path.join(elsewhere, 'shared.safetensors'));
      await fs.link(path.join(elsewhere, 'shared.safetensors'), path.join(f.root, 'other-name.safetensors'));
    } else await fs.link(f.original, path.join(elsewhere, 'other-name.safetensors'));
  } catch (error) {
    await fs.rm(elsewhere, { recursive: true, force: true });
    throw error;
  }
  return { ...f, loras, elsewhere };
}
it('skips a private model linked elsewhere, names it, and keeps the engine and other models working', async () => {
  const f = await twoModels();
  try {
    const locations = new ModelLocationService(f.paths, f.store, f.models, { assertChangesAllowed: () => {} });
    const snapshot = await locations.initialize();
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.skippedFiles).toEqual([{ kind: 'lora', filename: f.asset.filename, folder: 'loras' }]);
    await expect(locations.backendRoots()).resolves.toEqual([]);
    await f.models.refresh();
    expect(f.models.assets.map(a => a.filename)).toEqual(['plain.safetensors']);
    // The engine still sees the skipped file, so its name stays taken.
    await fs.copyFile(f.original, path.join(f.paths.models, 'qwen-edit-loras', f.asset.filename));
    await expect(locations.backendRoots()).rejects.toThrow('collision');
    await fs.rm(path.join(f.paths.models, 'qwen-edit-loras', f.asset.filename));
    // A separate copy brings it back without a restart.
    await fs.copyFile(f.original, `${f.original}.copy`);
    await fs.rename(`${f.original}.copy`, f.original);
    await f.models.refresh();
    expect(locations.snapshot().skippedFiles).toEqual([]);
    expect(f.models.assets.find(a => a.id === f.asset.id)?.status).toBe('ready');
  } finally {
    await fs.rm(f.elsewhere, { recursive: true, force: true });
  }
});
it('tells the window when a file becomes linked while Latent is open', async () => {
  const f = await twoModels({ external: true });
  try {
    let changes = 0;
    const locations = new ModelLocationService(
      f.paths,
      f.store,
      f.models,
      { assertChangesAllowed: () => {} },
      () => changes++,
    );
    await locations.initialize();
    await f.models.refresh();
    changes = 0;
    await f.models.refresh();
    expect(changes).toBe(0);
    await fs.link(f.original, path.join(f.elsewhere, 'late-link.safetensors'));
    await f.models.refresh();
    expect(changes).toBe(1);
    expect(locations.snapshot().skippedFiles).toHaveLength(1);
  } finally {
    await fs.rm(f.elsewhere, { recursive: true, force: true });
  }
});
it('registers a reused folder around a linked file, and marks a known model missing once it is linked', async () => {
  const f = await twoModels({ external: true });
  try {
    const snapshot = await f.locations.registerExternalRoot('lora', f.elsewhere);
    const folder = path.basename(f.elsewhere);
    expect(snapshot.externalRoots).toMatchObject([{ active: true, modelCount: 1, error: undefined }]);
    expect(snapshot.skippedFiles).toEqual([{ kind: 'lora', filename: 'shared.safetensors', folder }]);
    await f.models.refresh();
    const reused = f.models.assets.find(a => a.filename === 'reused.safetensors')!;
    expect(reused.status).toBe('ready');
    expect(f.models.assets.some(a => a.filename === 'shared.safetensors')).toBe(false);
    await f.locations.verifyExternalModels([reused.id]);
    await fs.link(path.join(f.elsewhere, 'reused.safetensors'), path.join(f.root, 'second-name.safetensors'));
    await f.models.refresh();
    expect(f.models.assets.find(a => a.id === reused.id)?.status).toBe('missing');
    await expect(f.locations.verifyExternalModels([reused.id])).rejects.toThrow('disconnected, missing, or changed');
    await expect(f.locations.backendRoots()).resolves.toHaveLength(1);
  } finally {
    await fs.rm(f.elsewhere, { recursive: true, force: true });
  }
});
it('words the skipped-file message for one file and for many', () => {
  const file = (filename: string) => ({ kind: 'checkpoint' as const, filename, folder: 'checkpoints' });
  expect(skippedModelsMessage([])).toBeUndefined();
  expect(skippedModelsMessage([file('a.safetensors')])).toBe(
    'Skipped a model file shared with another folder: a.safetensors (checkpoints). Your other models still work. ' +
      'To use it again, replace it with a separate copy and refresh Models.',
  );
  expect(skippedModelsMessage(['a', 'b', 'c', 'd'].map(file))).toContain(
    'Skipped 4 model files shared with another folder: a (checkpoints), b (checkpoints), c (checkpoints) and 1 more.',
  );
});
