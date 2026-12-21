import { LEGACY_ILLUSTRATED_DETECTOR } from '../src/main/face-detailer-release';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FaceDetailerService, extractFaceWheel } from '../src/main/face-detailer';
import { createFaceMask, detectionFrames, mapFaceDetections } from '../src/main/face-detailer-geometry';
import { SourceImageService } from '../src/main/source-images';
import { StudioStore } from '../src/main/store';
import { createPaths, inside } from '../src/main/paths';
import type { FaceDetectionRequest } from '../src/shared/face-detailer-types';

let sandbox: string;
let store: StudioStore;
let sources: SourceImageService;
let service: FaceDetailerService;
const request: FaceDetectionRequest = {
  sourceId: `src_${randomUUID()}`,
  sourceSha256: 'a'.repeat(64),
  profile: 'anime',
  maxFaces: 4,
  confidence: 0.7,
  expansion: 0.15,
  feather: 8,
};
const box = { x: 100, y: 120, width: 80, height: 100 };
const raw = (
  width = 1000,
  height = 700,
  candidates: unknown[] = [{ frame: 0, box }],
  profile: FaceDetectionRequest['profile'] = 'anime',
) => ({
  opencv: '4.13.0',
  width,
  height,
  frames: detectionFrames(width, height, profile),
  candidates,
  candidateCount: candidates.length,
  durationMs: 1,
});
function png(width = 256, height = 128) {
  const image = new PNG({ width, height });
  image.data.fill(128);
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  return PNG.sync.write(image);
}
async function sourceFixture() {
  const file = path.join(sandbox, 'source.png');
  await fs.writeFile(file, png());
  return sources.importFile(file);
}
beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'latent-face-tests-'));
  const paths = createPaths(path.join(sandbox, 'studio'));
  store = new StudioStore(paths.database);
  sources = new SourceImageService(paths, store);
  service = new FaceDetailerService(paths, store, () => {}, sources);
});
afterEach(async () => {
  await service.dispose();
  store.close();
  vi.restoreAllMocks();
  const resolved = path.resolve(sandbox);
  if (!inside(os.tmpdir(), resolved) || !path.basename(resolved).startsWith('latent-face-tests-'))
    throw new Error('Unsafe test cleanup.');
  await fs.rm(resolved, { recursive: true, force: true });
});

describe('detector coordinates and masks', () => {
  it.runIf(process.platform === 'win32' && process.arch === 'x64')(
    'reports setup failure even when an older installation marker is present',
    async () => {
      vi.spyOn(service as unknown as { installation(): unknown }, 'installation').mockReturnValue({ previous: true });
      await expect(service.setup(true)).rejects.toThrow('Install the private Comfy runtime');
      expect(service.status().state).toBe('error');
    },
  );
  it('uses separately rounded inverse axes and merges multiscale detections deterministically', () => {
    const result = mapFaceDetections(raw(), 1000, 700, request);
    expect(result.frames).toEqual([{ width: 640, height: 448, scaleX: 1.5625, scaleY: 1.5625 }]);
    expect(result.faces[0].box).toEqual({ x: 156, y: 187, width: 126, height: 157 });
    const photographic = { ...request, profile: 'photographic' as const };
    const landmarks = Array.from({ length: 5 }, () => ({ x: 80, y: 80 }));
    const photo = mapFaceDetections(
      raw(
        1000,
        701,
        [
          { frame: 0, box: { x: 50, y: 50, width: 50, height: 50 }, score: 0.8, landmarks },
          { frame: 1, box: { x: 100, y: 100, width: 100, height: 100 }, score: 0.9, landmarks },
        ],
        'photographic',
      ),
      1000,
      701,
      photographic,
    );
    expect(photo.faces).toHaveLength(1);
    expect(photo.faces[0].score).toBe(0.9);
    expect(photo.frames[0].scaleX).not.toBe(photo.frames[0].scaleY);
    expect(photo.omittedCount).toBe(0);
  });
  it('rejects resized-source lies, unknown scales, false anime confidence, nonfinite and outside boxes', () => {
    expect(() => mapFaceDetections({ ...raw(), width: 999 }, 1000, 700, request)).toThrow('different source');
    expect(() => mapFaceDetections(raw(1000, 700, [{ frame: 1, box }]), 1000, 700, request)).toThrow('unknown scale');
    expect(() => mapFaceDetections(raw(1000, 700, [{ frame: 0, box, score: 0.99 }]), 1000, 700, request)).toThrow(
      'confidence',
    );
    expect(() =>
      mapFaceDetections(raw(1000, 700, [{ frame: 0, box: { ...box, x: Infinity } }]), 1000, 700, request),
    ).toThrow();
    expect(() =>
      mapFaceDetections(raw(1000, 700, [{ frame: 0, box: { ...box, x: 800 } }]), 1000, 700, request),
    ).toThrow('outside');
  });
  it('clamps edge-crossing detections while refusing decompression-sized canvases', () => {
    expect(
      mapFaceDetections(
        raw(1000, 700, [{ frame: 0, box: { x: -10, y: -10, width: 50, height: 50 } }]),
        1000,
        700,
        request,
      ).faces[0].box,
    ).toEqual({ x: 0, y: 0, width: 63, height: 63 });
    expect(() => detectionFrames(8192, 8192, 'anime')).toThrow('4 megapixels');
    expect(() => detectionFrames(9000, 1, 'anime')).toThrow();
  });
  it('produces nonempty opaque grayscale masks with soft interiors and exact outside-zero pixels', () => {
    const hard = createFaceMask(80, 60, { x: 10, y: 10, width: 40, height: 30 }, 0.1, 0);
    const soft = createFaceMask(80, 60, { x: 10, y: 10, width: 40, height: 30 }, 0.1, 8);
    const a = PNG.sync.read(hard.png);
    const b = PNG.sync.read(soft.png);
    expect(soft.geometry.selectedPixels).toBeGreaterThan(0);
    expect(b.data.some((value, index) => index % 4 === 0 && value > 0 && value < 255)).toBe(true);
    for (let at = 0; at < a.data.length; at += 4) {
      expect(b.data[at + 3]).toBe(255);
      expect(b.data[at + 1]).toBe(b.data[at]);
      expect(b.data[at + 2]).toBe(b.data[at]);
      expect(b.data[at]).toBeLessThanOrEqual(a.data[at]);
      if (!a.data[at]) expect(b.data[at]).toBe(0);
    }
    expect(createFaceMask(80, 60, { x: 0, y: 0, width: 40, height: 30 }, 0.5, 8).geometry.bounds.x).toBe(0);
  });
});

describe('immutable face detection receipts', () => {
  function mockDetector(candidates: unknown[]) {
    vi.spyOn(service as any, 'verifyInstallation').mockResolvedValue('b'.repeat(64));
    return vi
      .spyOn(service as any, 'runWorker')
      .mockImplementation(async (...args: unknown[]) => raw(Number(args[1]), Number(args[2]), candidates));
  }
  it('retains a genuine no-face outcome without creating a fallback mask', async () => {
    const source = await sourceFixture();
    mockDetector([]);
    const receipt = await service.detect({ ...request, sourceId: source.id, sourceSha256: source.normalized.sha256 });
    expect(receipt.faces).toEqual([]);
    expect(sources.list().masks).toEqual([]);
    expect(await service.getDetection(receipt.id)).toEqual(receipt);
    await expect(
      service.createRefinementPlan(
        { detectionId: receipt.id, faceIds: [], denoise: 0.3, contextPadding: 32, seed: '1' },
        [],
      ),
    ).rejects.toThrow();
  });
  it('blocks a changed source before model invocation or mask publication', async () => {
    const source = await sourceFixture();
    const worker = mockDetector([]);
    await expect(service.detect({ ...request, sourceId: source.id })).rejects.toThrow('saved identity');
    expect(worker).not.toHaveBeenCalled();
    expect(sources.list().masks).toEqual([]);
    await expect(service.detect({ ...request, sourceId: '../foreign' })).rejects.toThrow();
  });
  it('freezes independent masks, revalidates geometry, and derives exact ordered crop passes', async () => {
    const source = await sourceFixture();
    mockDetector([
      { frame: 0, box: { x: 15, y: 15, width: 60, height: 70 } },
      { frame: 0, box: { x: 160, y: 20, width: 50, height: 60 } },
    ]);
    const authored = { ...request, sourceId: source.id, sourceSha256: source.normalized.sha256 };
    const pending = service.detect(authored);
    authored.expansion = 0.5;
    const receipt = await pending;
    expect(receipt.request.expansion).toBe(0.15);
    expect(receipt.faces).toHaveLength(2);
    expect(receipt.faces.every(face => face.mask.parentMaskId === null)).toBe(true);
    const returned = await service.getDetection(receipt.id);
    returned.faces[0].box.x = 99;
    expect((await service.getDetection(receipt.id)).faces[0].box.x).toBe(15);
    const plan = await service.createRefinementPlan(
      {
        detectionId: receipt.id,
        faceIds: receipt.faces.map(face => face.id).reverse(),
        denoise: 0.35,
        contextPadding: 32,
        seed: '10',
      },
      ['10', '11'],
    );
    expect(plan.passes.map(pass => pass.faceId)).toEqual(receipt.faces.map(face => face.id));
    expect(plan.passes.map(pass => pass.seed)).toEqual(['10', '11']);
    expect(plan.passes.every(pass => pass.crop.working.width === 512 && pass.crop.settings.mode === 'refine')).toBe(
      true,
    );
    expect((await sources.resolve(source.id)).source.normalized.sha256).toBe(source.normalized.sha256);
    store.setState(`face.detection:${receipt.id}`, {
      ...receipt,
      faces: [{ ...receipt.faces[0], box: { ...receipt.faces[0].box, x: 16 } }, receipt.faces[1]],
    });
    await expect(service.getDetection(receipt.id)).rejects.toThrow('geometry');
  });
  it('publishes no masks for malformed detector output and rejects concurrent requests', async () => {
    const source = await sourceFixture();
    const worker = mockDetector([{ frame: 0, box: { x: 500, y: 0, width: 50, height: 50 } }]);
    const input = { ...request, sourceId: source.id, sourceSha256: source.normalized.sha256 };
    await expect(service.detect(input)).rejects.toThrow('outside');
    expect(sources.list().masks).toEqual([]);
    worker.mockImplementation(async (...args: unknown[]) => {
      await new Promise((resolve, reject) =>
        (args[4] as AbortSignal).addEventListener('abort', () => reject(new Error('Canceled')), { once: true }),
      );
    });
    const pending = service.detect(input);
    const caught = pending.catch(error => error);
    await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(2));
    await expect(service.detect(input)).rejects.toThrow('busy');
    await service.cancelDetection();
    expect(await caught).toBeInstanceOf(Error);
    expect(sources.list().masks).toEqual([]);
  });
});

describe('private wheel extraction', () => {
  it('keeps package bytes private, rejects case collisions and links, and never overwrites', async () => {
    const destination = path.join(sandbox, 'vendor');
    await fs.mkdir(destination);
    const zip = new AdmZip();
    zip.addFile('cv2/test.py', Buffer.from('original'));
    const file = path.join(sandbox, 'package.whl');
    zip.writeZip(file);
    await extractFaceWheel(file, destination, new AbortController().signal);
    expect(await fs.readFile(path.join(destination, 'cv2/test.py'), 'utf8')).toBe('original');
    await expect(extractFaceWheel(file, destination, new AbortController().signal)).rejects.toThrow();
    const collision = new AdmZip();
    collision.addFile('cv2/A.py', Buffer.from('a'));
    collision.addFile('cv2/a.py', Buffer.from('b'));
    collision.writeZip(file);
    await expect(extractFaceWheel(file, destination, new AbortController().signal)).rejects.toThrow('duplicate');
    const symlink = new AdmZip();
    symlink.addFile('link.py', Buffer.from('target'));
    symlink.getEntries()[0].attr = (0xa000 << 16) >>> 0;
    symlink.writeZip(file);
    await expect(extractFaceWheel(file, destination, new AbortController().signal)).rejects.toThrow('unsafe');
  });
});

it('maps scored illustrated faces without requiring human landmarks', () => {
  const yolo = { ...request, profile: 'illustrated' as const, confidence: 0.5 };
  const detected = raw(1000, 700, [{ frame: 0, box, score: 0.85 }], 'illustrated');
  expect(mapFaceDetections(detected, 1000, 700, yolo).faces[0]).toEqual({
    box: { x: 156, y: 187, width: 126, height: 157 },
    score: 0.85,
  });
  expect(() => mapFaceDetections(detected, 1000, 700, { ...yolo, confidence: 0.9 })).toThrow('confidence');
  expect(() => mapFaceDetections(raw(1000, 700, [{ frame: 0, box }], 'illustrated'), 1000, 700, yolo)).toThrow(
    'confidence',
  );
});

it('reopens illustrated receipts and creates refinement crops, rejecting altered detector identity', async () => {
  const source = await sourceFixture();
  vi.spyOn(service as any, 'verifyInstallation').mockResolvedValue('b'.repeat(64));
  vi.spyOn(service as any, 'runWorker').mockResolvedValue(
    raw(256, 128, [{ frame: 0, box: { x: 15, y: 15, width: 60, height: 70 }, score: 0.85 }], 'illustrated'),
  );
  const receipt = await service.detect({
    ...request,
    profile: 'illustrated',
    confidence: 0.5,
    sourceId: source.id,
    sourceSha256: source.normalized.sha256,
  });
  expect(await service.getDetection(receipt.id)).toEqual(receipt);
  const plan = await service.createRefinementPlan(
    { detectionId: receipt.id, faceIds: receipt.faces.map(f => f.id), denoise: 0.3, contextPadding: 32, seed: '42' },
    ['42'],
  );
  expect(plan.passes).toHaveLength(1);
  expect(plan.source.sha256).toBe(source.normalized.sha256);
  const classic = await service.createRefinementPlan(
    {
      classic: true,
      detectionId: receipt.id,
      faceIds: receipt.faces.map(f => f.id),
      denoise: 0.45,
      contextPadding: 32,
      seed: '42',
    },
    ['42'],
  );
  expect(classic.classic).toBe(true);
  expect(classic.passes[0].crop.settings.contextPadding).toBeGreaterThan(32);
  const { buildFaceRefinementWorkflow } = await import('../src/shared/face-detailer-workflow');
  const { DEFAULT_DRAFT } = await import('../src/shared/defaults');
  const { buildWorkflow } = await import('../src/shared/workflow');
  const draft = {
    ...DEFAULT_DRAFT,
    width: 512,
    height: 512,
    checkpointId: 'checkpoint:test.safetensors',
    modelSampling: { prediction: 'v_prediction' as const, zeroTerminalSnr: true },
  };
  const baseline = buildWorkflow(
    draft,
    [
      {
        id: draft.checkpointId,
        kind: 'checkpoint',
        family: draft.family,
        filename: 'test.safetensors',
        status: 'ready',
      },
    ] as any,
    '42',
    'test',
  );
  const make = (p: typeof plan) =>
    buildFaceRefinementWorkflow(baseline, draft, {
      plan: p,
      sourceFilename: 'source.png',
      maskFilenames: Object.fromEntries(p.passes.map(v => [v.crop.mask.id, 'mask.png'])),
    });
  const graph = make(classic).workflow,
    nodes = Object.values(graph);
  const resize = nodes.find(n => n.class_type === 'ImageScale')!;
  const crop = classic.passes[0].crop.crop;
  expect(Number(resize.inputs.width) / Number(resize.inputs.height)).toBeCloseTo(crop.width / crop.height, 2);
  const blackCanvas = (n: (typeof nodes)[number]) => n.class_type === 'EmptyImage' && n.inputs.color === 0;
  expect(nodes.some(blackCanvas)).toBe(true);
  expect(Object.values(make(plan).workflow).some(blackCanvas)).toBe(false);
  // The fixed face gets the original's broad colour back before it is pasted, so no lighter disc shows.
  const paste = nodes.find(n => n.class_type === 'ImageCompositeMasked' && n.inputs.mask)!;
  const matched = graph[(paste.inputs.source as [string, number])[0]];
  expect(matched).toMatchObject({ class_type: 'ImageBlend', inputs: { blend_mode: 'overlay', blend_factor: 1 } });
  const halved = graph[(matched.inputs.image1 as [string, number])[0]];
  expect(halved.inputs).toMatchObject({ blend_mode: 'difference', blend_factor: 0.5 });
  const mixed = graph[(halved.inputs.image1 as [string, number])[0]];
  expect(mixed.inputs).toMatchObject({ blend_mode: 'normal', blend_factor: 0.5 });
  const fixed = graph[(mixed.inputs.image1 as [string, number])[0]];
  expect(fixed.inputs).toMatchObject({ width: crop.width, height: crop.height });
  const broadOriginal = graph[(mixed.inputs.image2 as [string, number])[0]];
  const smallOriginal = graph[(broadOriginal.inputs.image as [string, number])[0]];
  expect(smallOriginal.inputs.upscale_method).toBe('area');
  expect(graph[(smallOriginal.inputs.image as [string, number])[0]].class_type).toBe('ImageCrop');
  // A picture with characters: the face pass uses that character's words and LoRA.
  const withCharacter = buildFaceRefinementWorkflow(
    baseline,
    {
      ...draft,
      faceCharacters: [
        {
          prompt: 'mika face',
          negativePrompt: 'blurry',
          loras: [{ filename: 'mika.safetensors', weight: 1, clipWeight: 1 }],
        },
      ],
    },
    {
      plan,
      sourceFilename: 'source.png',
      maskFilenames: Object.fromEntries(plan.passes.map(v => [v.crop.mask.id, 'mask.png'])),
    },
  ).workflow;
  const faceSampler = Object.values(withCharacter).find(n => n.class_type === 'KSampler')!;
  expect(withCharacter[(faceSampler.inputs.model as [string, number])[0]].class_type).toBe('LoraLoader');
  expect(withCharacter[(faceSampler.inputs.positive as [string, number])[0]].inputs.text).toBe('mika face');
  expect(Math.max(classic.passes[0].crop.working.width, classic.passes[0].crop.working.height)).toBeLessThanOrEqual(
    1024,
  );
  const { JobService } = await import('../src/main/jobs');
  const { resolvePrompt } = await import('../src/shared/workflow');
  const asset = {
    id: draft.checkpointId,
    kind: 'checkpoint',
    family: draft.family,
    filename: 'test.safetensors',
    status: 'ready',
  } as any;
  for (const frozen of [plan, classic]) {
    const request = {
      ...(frozen.classic ? { classic: true } : {}),
      detectionId: receipt.id,
      faceIds: receipt.faces.map(f => f.id),
      denoise: frozen.passes[0].crop.settings.denoise,
      contextPadding: 32,
      seed: '42',
    };
    const job = { id: 'test', actualSeed: '42', draft: { ...draft, seed: '42', faceDetailer: { request, frozen } } };
    const input = {
      plan: frozen,
      sourceFilename: `source-images/${source.id}/${source.normalizedStoredSeparately ? 'image.png' : 'original.png'}`,
      maskFilenames: Object.fromEntries(
        frozen.passes.map(p => [p.crop.mask.id, `source-images/${p.crop.mask.id}/mask.png`]),
      ),
    };
    const generated = buildFaceRefinementWorkflow(buildWorkflow(job.draft, [asset], '42', 'test'), job.draft, input);
    const context = {
      checkpoint: asset,
      loras: [],
      resolvedPrompt: resolvePrompt(job.draft, [asset]),
      workflowVersion: frozen.version,
      workflow: generated.workflow,
      faceDetailer: { plan: frozen, source, detection: receipt, outputs: generated.outputs },
    };
    const validate = (j = job, c = context) => (JobService.prototype as any).frozenFaceRecipe.call({}, j, c);
    expect(() => validate()).not.toThrow();
    const wrongPadding = structuredClone(context);
    wrongPadding.faceDetailer.plan.passes[0].crop.settings.contextPadding += 1;
    const alteredJob = structuredClone(job);
    alteredJob.draft.faceDetailer.frozen = wrongPadding.faceDetailer.plan;
    expect(() => validate(alteredJob, wrongPadding)).toThrow();
    expect(() =>
      validate({
        ...job,
        draft: {
          ...job.draft,
          faceDetailer: { ...job.draft.faceDetailer, request: { ...request, classic: !frozen.classic } },
        },
      }),
    ).toThrow('refinement settings');
  }
  expect(receipt.preprocessing.version).toBe('fdetailer-face-only@1');
  const legacy = {
    ...receipt,
    detector: {
      ...receipt.detector,
      modelSha256: LEGACY_ILLUSTRATED_DETECTOR.sha256,
      codeRevision: LEGACY_ILLUSTRATED_DETECTOR.revision,
    },
    preprocessing: {
      ...receipt.preprocessing,
      version: 'yolo-letterbox-rgb@1' as const,
      frames: receipt.preprocessing.frames.slice(0, 1),
    },
  };
  store.setState(`face.detection:${receipt.id}`, legacy);
  expect(await service.getDetection(receipt.id)).toEqual(legacy);
  const legacyFallback = {
    ...legacy,
    preprocessing: { ...receipt.preprocessing, version: 'yolo-letterbox-rgb-fallback@2' as const },
  };
  store.setState(`face.detection:${receipt.id}`, legacyFallback);
  expect(await service.getDetection(receipt.id)).toEqual(legacyFallback);
  store.setState(`face.detection:${receipt.id}`, { ...receipt, detector: legacy.detector });
  await expect(service.getDetection(receipt.id)).rejects.toThrow('provenance');
  store.setState(`face.detection:${receipt.id}`, {
    ...receipt,
    detector: { ...receipt.detector, yoloWheelSha256: 'c'.repeat(64) },
  });
  await expect(service.getDetection(receipt.id)).rejects.toThrow('provenance');
});

it('maps the smaller illustrated fallback to original coordinates without lowering confidence', () => {
  const req = { ...request, profile: 'illustrated' as const, confidence: 0.5 };
  expect(detectionFrames(2048, 1024, 'illustrated')).toEqual([
    { width: 640, height: 320 },
    { width: 320, height: 160 },
  ]);
  const result = mapFaceDetections(
    raw(2048, 1024, [{ frame: 1, box: { x: 100, y: 30, width: 80, height: 90 }, score: 0.83 }], 'illustrated'),
    2048,
    1024,
    req,
  );
  expect(result.faces[0].box).toEqual({ x: 640, y: 192, width: 512, height: 576 });
  expect(() =>
    mapFaceDetections(raw(2048, 1024, [{ frame: 1, box, score: 0.49 }], 'illustrated'), 2048, 1024, req),
  ).toThrow('confidence');
});
