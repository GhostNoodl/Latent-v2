// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { IPAdapterControls } from '../src/renderer/IPAdapterControls';
import { augmentHiresWorkflow } from '../src/shared/advanced-image-workflow';
import { DEFAULT_DRAFT } from '../src/shared/defaults';
import { IPADAPTER_RELEASE } from '../src/shared/ipadapter-release';
import type { IPAdapterSettings, ReviewedIPAdapterBundle } from '../src/shared/ipadapter-types';
import { augmentIPAdapterWorkflow } from '../src/shared/ipadapter-workflow';
import type { SourceImageAsset } from '../src/shared/source-types';
import type { GenerationDraft, ModelAsset } from '../src/shared/types';
import { buildWorkflow } from '../src/shared/workflow';

const checkpoint: ModelAsset = {
  id: 'checkpoint:example.safetensors',
  name: 'Example',
  filename: 'example.safetensors',
  kind: 'checkpoint',
  family: 'sdxl',
  bytes: 100,
  sha256: 'b'.repeat(64),
  triggers: [],
  status: 'ready',
};
const draft: GenerationDraft = {
  ...DEFAULT_DRAFT,
  family: 'sdxl',
  checkpointId: checkpoint.id,
  prompt: 'a red fox',
  width: 1024,
  height: 1024,
};
const identity = { sha256: 'c'.repeat(64), width: 1200, height: 800, bytes: 10 };
const source = {
  schemaVersion: 1,
  id: 'src_00000000-0000-4000-8000-000000000000',
  name: 'sunset.png',
  createdAt: '2026-12-04T00:00:00.000Z',
  original: identity,
  normalized: { ...identity, mimeType: 'image/png' },
  normalizedStoredSeparately: false,
  normalization: { version: 1, orientationApplied: 1, colorSpace: 'srgb', metadataStripped: true },
} as unknown as SourceImageAsset;
const settings: IPAdapterSettings = {
  sourceId: source.id,
  sourceSha256: identity.sha256,
  mode: 'style',
  framing: 'center-crop',
  weight: 0.8,
  startPercent: 0,
  endPercent: 1,
};
const bundle = (dependencies: ReviewedIPAdapterBundle['dependencies']): ReviewedIPAdapterBundle => ({
  id: 'ipadapter-plus-sdxl-vit-h-v1',
  family: 'sdxl',
  validationScope: 'file-integrity-only',
  models: [
    {
      ...IPADAPTER_RELEASE.models[0],
      validation: {
        format: 'safetensors',
        architecture: 'ipadapter-plus-sdxl-vit-h',
        headerBytes: 19776,
        tensorCount: 191,
        dtypes: ['F16'],
        parameters: '423748864',
      },
    },
    {
      ...IPADAPTER_RELEASE.models[1],
      validation: {
        format: 'safetensors',
        architecture: 'clip-vision-vit-h-14',
        headerBytes: 64184,
        tensorCount: 521,
        dtypes: ['F32', 'I64'],
        parameters: '632077057',
      },
    },
  ],
  code: {
    repository: 'cubiq/ComfyUI_IPAdapter_plus',
    revision: 'a0f451a5113cf9becb0847b92884cb10cbdec0ef',
    directory: 'latent_ipadapter_plus',
    license: 'GPL-3.0',
    files: IPADAPTER_RELEASE.codeFiles,
  },
  provenance: {
    repository: 'h94/IP-Adapter',
    revision: '018e402774aeeddd60609b4ecdb7e298259dc729',
    modelLicense: 'Apache-2.0',
    encoderOriginLicense: 'MIT',
    encoderOriginRevision: '1c2b8495b28150b8a4922ee1c8edee224c284c0c',
    supportFiles: IPADAPTER_RELEASE.supportFiles,
  },
  dependencies,
  verifiedAt: '2026-12-04T00:00:00.000Z',
});
const oldEngine = { ...IPADAPTER_RELEASE.runtimeTarget.dependencies };
const newEngine = { ...oldEngine, Pillow: '12.9.0', einops: '0.9.0' };
const reference = { source, sourceFilename: 'sources/sunset.png' };
const build = (
  value: GenerationDraft,
  assets = bundle(newEngine),
  frozen?: Parameters<typeof augmentIPAdapterWorkflow>[5],
) =>
  augmentIPAdapterWorkflow(buildWorkflow(value, [checkpoint], '7', 'job'), value, settings, reference, assets, frozen);

describe('style from an image recipe', () => {
  it('works on a newer engine, and a picture saved on the old engine can be reused on it', () => {
    const saved = build(draft, bundle(oldEngine)).plan;
    const again = build(draft, bundle(newEngine), saved);
    expect(again.plan).toEqual(saved);
    expect(again.workflow['5'].inputs.model).toEqual([saved.adapterNodeId, 0]);
  });
  it('still refuses a saved recipe whose strength was changed', () => {
    const saved = build(draft).plan;
    expect(() => build(draft, bundle(newEngine), { ...saved, settings: { ...saved.settings, weight: 0.5 } })).toThrow(
      /Pick the style picture again/,
    );
  });
  it('makes batches', () => {
    const result = build({ ...draft, batchSize: 4 });
    expect(result.workflow['4'].inputs.batch_size).toBe(4);
    expect(result.plan.applied).toBe(true);
  });
  it('carries the style into the hires fix pass', () => {
    const hires = { ...draft, hiresFix: undefined } as GenerationDraft;
    const styled = build(hires);
    const plan = augmentHiresWorkflow(
      styled.workflow,
      draft,
      {
        method: 'latent',
        width: 1536,
        height: 1536,
        steps: 8,
        cfg: 5,
        sampler: draft.sampler,
        scheduler: draft.scheduler,
        denoise: 0.4,
        seed: '9',
      } as Parameters<typeof augmentHiresWorkflow>[2],
      '9',
    );
    const samplers = Object.values(plan.workflow).filter(node => node.class_type === 'KSampler');
    expect(samplers).toHaveLength(2);
    for (const sampler of samplers) expect(sampler.inputs.model).toEqual([styled.plan.adapterNodeId, 0]);
  });
  it('Character mode swaps in its own two files and remembers them', () => {
    const files = {
      adapter: { filename: 'noobIPAMARK1_mark1.safetensors', sha256: 'd'.repeat(64) },
      encoder: { filename: 'CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors', sha256: 'e'.repeat(64) },
    };
    const character = { ...settings, mode: 'character' as const, weight: 0.5 };
    const base = buildWorkflow(draft, [checkpoint], '7', 'job');
    const result = augmentIPAdapterWorkflow(base, draft, character, reference, bundle(newEngine), undefined, files);
    const types = Object.fromEntries(Object.values(result.workflow).map(node => [node.class_type, node.inputs]));
    expect(types.IPAdapterModelLoader.ipadapter_file).toBe(files.adapter.filename);
    expect(types.CLIPVisionLoader.clip_name).toBe(files.encoder.filename);
    expect(types.IPAdapterAdvanced.weight_type).toBe('linear');
    expect(result.plan.character).toEqual(files);
    expect(() => augmentIPAdapterWorkflow(base, draft, character, reference, bundle(newEngine))).toThrow();
    expect(build(draft).plan.character).toBeUndefined();
  });
  it('says plainly what it cannot be mixed with', () => {
    expect(() => build({ ...draft, upscale: {} as GenerationDraft['upscale'] })).toThrow();
    expect(() => build({ ...draft, family: 'qwen' as GenerationDraft['family'] })).toThrow();
  });
});

describe('style from an image panel', () => {
  const mount = (status: Parameters<typeof IPAdapterControls>[0]['status'], onSetup = vi.fn(async () => {})) => {
    const onCharacter = vi.fn(async () => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div'),
      root = createRoot(host);
    document.body.append(host);
    let latest: IPAdapterSettings | undefined;
    function Fixture() {
      const [value, setValue] = useState<IPAdapterSettings | undefined>();
      return (
        <IPAdapterControls
          family="sdxl"
          value={value}
          sources={[source]}
          status={status}
          onChange={next => {
            latest = next;
            setValue(next);
          }}
          onImportSource={async () => source}
          onSetup={onSetup}
          onSetupCharacter={onCharacter}
          onCancelSetup={() => {}}
        />
      );
    }
    act(() => root.render(<Fixture />));
    const button = (label: string) =>
      [...host.querySelectorAll('button')].find(item => item.textContent?.includes(label))!;
    return { host, root, button, onSetup, onCharacter, latest: () => latest };
  };
  it('offers one button to get it, with no engine stop or start steps', async () => {
    const view = mount({ state: 'not-installed', message: '', character: { state: 'not-installed', message: '' } });
    try {
      expect(view.host.textContent).not.toMatch(/Stop the engine|Turn on|IP Adapter|reviewed|staged/i);
      await act(async () => view.button('Get it').click());
      expect(view.onSetup).toHaveBeenCalledWith(false);
    } finally {
      act(() => view.root.unmount());
      view.host.remove();
    }
  });
  it('picks a recent picture, starts on Look, and switches what to copy', async () => {
    const view = mount({ state: 'ready', message: '', character: { state: 'not-installed', message: '' } });
    try {
      await act(async () => view.host.querySelector<HTMLButtonElement>('.style-recent button')!.click());
      expect(view.latest()).toMatchObject({ sourceId: source.id, mode: 'style', weight: 0.8 });
      await act(async () => view.button('Layout').click());
      expect(view.latest()).toMatchObject({ mode: 'composition', weight: 0.9 });
      await act(async () => view.button('Character').click());
      expect(view.latest()).toMatchObject({ mode: 'character', weight: 0.5 });
      await act(async () => view.button('Get Character').click());
      expect(view.onCharacter).toHaveBeenCalled();
      await act(async () => view.button('Turn off').click());
      expect(view.latest()).toBeUndefined();
    } finally {
      act(() => view.root.unmount());
      view.host.remove();
    }
  });
});
