import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hashed: string[] = [];
vi.mock('../src/main/assistant-download', async original => ({
  ...(await original<typeof import('../src/main/assistant-download')>()),
  assistantHash: async (file: string) => {
    hashed.push(path.basename(file));
    const { FACE_DETAILER_RELEASE } = await import('../src/main/face-detailer-release');
    const model = [
      FACE_DETAILER_RELEASE.anime,
      FACE_DETAILER_RELEASE.photographic,
      FACE_DETAILER_RELEASE.illustrated,
    ].find(asset => asset.filename === path.basename(file));
    return model ? model.sha256 : 'c'.repeat(64);
  },
}));

const { FaceDetailerService, faceDetailerPaths } = await import('../src/main/face-detailer');
const { FACE_DETAILER_RELEASE } = await import('../src/main/face-detailer-release');
const { StudioStore } = await import('../src/main/store');
const { createPaths } = await import('../src/main/paths');

let sandbox: string;
let store: InstanceType<typeof StudioStore>;
let service: InstanceType<typeof FaceDetailerService>;
let files: ReturnType<typeof faceDetailerPaths>;

beforeEach(async () => {
  hashed.length = 0;
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-face-verify-'));
  const paths = createPaths(path.join(sandbox, 'studio'));
  files = faceDetailerPaths(paths);
  await fs.mkdir(path.join(files.vendor, 'cv2'), { recursive: true });
  await fs.mkdir(files.models, { recursive: true });
  await fs.writeFile(path.join(files.vendor, 'cv2', '__init__.py'), 'x');
  for (const asset of [
    FACE_DETAILER_RELEASE.anime,
    FACE_DETAILER_RELEASE.photographic,
    FACE_DETAILER_RELEASE.illustrated,
  ]) {
    const handle = await fs.open(path.join(files.models, asset.filename), 'w');
    await handle.truncate(asset.bytes);
    await handle.close();
  }
  await fs.writeFile(
    files.marker,
    JSON.stringify({
      release: FACE_DETAILER_RELEASE,
      installedAt: new Date().toISOString(),
      files: { 'cv2/__init__.py': 'c'.repeat(64) },
    }),
  );
  store = new StudioStore(paths.database);
  service = new FaceDetailerService(paths, store, () => {});
});
afterEach(async () => {
  await service.dispose();
  store.close();
  await fs.rm(sandbox, { recursive: true, force: true });
});

const verify = () => (service as any).verifyInstallation(new AbortController().signal);
const heavy = () => hashed.filter(name => name !== 'face-detailer-worker.py');

it('hashes the detector once, then skips the slow re-hash until a file changes', async () => {
  await verify();
  expect(heavy()).toHaveLength(4);
  hashed.length = 0;
  await verify();
  expect(heavy()).toHaveLength(0);
  const later = new Date(Date.now() + 60_000);
  await fs.utimes(path.join(files.vendor, 'cv2', '__init__.py'), later, later);
  await verify();
  expect(heavy()).toHaveLength(4);
});
