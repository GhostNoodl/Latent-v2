import { describe, expect, it } from 'vitest';
import { DEFAULT_DRAFT } from '../src/shared/defaults';
import {
  augmentInpaintStudioWorkflow,
  DEFAULT_INPAINT_STUDIO,
  inpaintPresets,
  inpaintStrength,
  inpaintStudioSettingsSchema,
  inpaintWorkingSize,
  looksLikeInpaintModel,
  maskBoundsFromRgba,
  planInpaintStudio,
  type InpaintStudioSettings,
} from '../src/shared/inpaint-studio';
import type { ComfyWorkflow, GenerationDraft, ModelAsset } from '../src/shared/types';
import { draftSchema } from '../src/shared/validation';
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
const sourceId = 'src_00000000-0000-0000-0000-000000000001';
const maskId = 'mask_00000000-0000-0000-0000-000000000002';
const draftFor = (settings: InpaintStudioSettings, working: { width: number; height: number }): GenerationDraft => ({
  ...DEFAULT_DRAFT,
  family: 'sdxl',
  checkpointId: checkpoint.id,
  prompt: 'a red scarf',
  negativePrompt: 'blurry',
  batchSize: 1,
  ...working,
  imageInput: {
    mode: 'inpaint',
    sourceId,
    sourceSha256: 'a'.repeat(64),
    maskId,
    maskSha256: 'c'.repeat(64),
    denoise: 0.75,
    resize: 'stretch',
    studio: settings,
  },
});
const build = (settings: InpaintStudioSettings, source = { width: 1600, height: 2000 }, denoise = 0.75) => {
  const plan = planInpaintStudio(source, { x: 700, y: 900, width: 120, height: 80 }, settings);
  const draft = draftFor(settings, plan.working);
  const graph = augmentInpaintStudioWorkflow(buildWorkflow(draft, [checkpoint], '42', 'job'), draft, {
    sourceFilename: `source-images/${sourceId}/image.png`,
    maskFilename: `source-images/${maskId}/mask.png`,
    plan,
    settings,
    denoise,
  });
  return { plan, graph, draft };
};
const nodes = (graph: ComfyWorkflow, type: string) => Object.values(graph).filter(node => node.class_type === type);

describe('inpaint studio', () => {
  it('accepts studio settings in a draft', () => {
    const plan = planInpaintStudio(
      { width: 1024, height: 1024 },
      { x: 10, y: 10, width: 50, height: 50 },
      DEFAULT_INPAINT_STUDIO,
    );
    expect(draftSchema.parse(draftFor(DEFAULT_INPAINT_STUDIO, plan.working)).imageInput?.studio).toEqual(
      DEFAULT_INPAINT_STUDIO,
    );
  });

  it('finds the painted bounds', () => {
    const rgba = new Uint8Array(10 * 6 * 4);
    rgba[(2 * 10 + 3) * 4] = 255;
    rgba[(4 * 10 + 7) * 4] = 255;
    expect(maskBoundsFromRgba(rgba, 10, 6)).toEqual({ x: 3, y: 2, width: 5, height: 3 });
    expect(maskBoundsFromRgba(new Uint8Array(10 * 6 * 4), 10, 6)).toBeUndefined();
  });

  it('crops around the paint with room for the edge and the minimum padding, and works near 1 MP', () => {
    const { plan } = build(DEFAULT_INPAINT_STUDIO);
    const reach = DEFAULT_INPAINT_STUDIO.grow + DEFAULT_INPAINT_STUDIO.blur + DEFAULT_INPAINT_STUDIO.padding;
    expect(plan.crop.x).toBeLessThanOrEqual(700 - reach);
    expect(plan.crop.x + plan.crop.width).toBeGreaterThanOrEqual(820 + reach);
    expect(plan.crop.x % 8).toBe(0);
    expect(plan.working.width % 64).toBe(0);
    expect(plan.working.width * plan.working.height).toBeGreaterThan(800_000);
    expect(plan.working.width * plan.working.height).toBeLessThan(1_300_000);
  });

  it('gives bigger paint more room, as a share of its size', () => {
    const paint = { x: 1000, y: 1000, width: 1000, height: 800 };
    const source = { width: 4096, height: 4096 };
    const none = planInpaintStudio(source, paint, { ...DEFAULT_INPAINT_STUDIO, context: 0, grow: 0, blur: 0 });
    const some = planInpaintStudio(source, paint, { ...DEFAULT_INPAINT_STUDIO, context: 0.2, grow: 0, blur: 0 });
    expect(none.crop).toEqual({ x: 968, y: 968, width: 1064, height: 864 });
    expect(some.crop).toEqual({ x: 800, y: 840, width: 1400, height: 1120 });
    // Settings saved before the share existed behave as they did.
    const { context: _context, ...old } = { ...DEFAULT_INPAINT_STUDIO, grow: 0, blur: 0 };
    expect(planInpaintStudio(source, paint, old).crop).toEqual(none.crop);
  });

  it('leaves room for the soft edge on big crops, where a working pixel covers several picture pixels', () => {
    const paint = { x: 1000, y: 1000, width: 2000, height: 2000 };
    const settings = { ...DEFAULT_INPAINT_STUDIO, context: 0, padding: 0, grow: 10, blur: 20 };
    const plan = planInpaintStudio({ width: 4096, height: 4096 }, paint, settings);
    const scale = plan.crop.width / plan.working.width;
    expect(scale).toBeGreaterThan(1.9);
    expect(1000 - plan.crop.x).toBeGreaterThanOrEqual(30 * scale);
    expect(plan.crop.x + plan.crop.width - 3000).toBeGreaterThanOrEqual(30 * scale);
  });

  it('widens thin slivers so the working shape stays one SDXL can draw', () => {
    const settings = { ...DEFAULT_INPAINT_STUDIO, grow: 0, blur: 0 };
    const tall = planInpaintStudio(
      { width: 2000, height: 2000 },
      { x: 990, y: 400, width: 20, height: 1200 },
      settings,
    );
    expect(tall.crop.height / tall.crop.width).toBeLessThanOrEqual(2.4);
    expect(tall.crop.x).toBeLessThanOrEqual(990);
    expect(tall.crop.x + tall.crop.width).toBeGreaterThanOrEqual(1010);
    expect(tall.working.height / tall.working.width).toBeLessThanOrEqual(2.5);
    const wide = planInpaintStudio({ width: 2000, height: 2000 }, { x: 0, y: 1990, width: 1500, height: 10 }, settings);
    expect(wide.crop.width / wide.crop.height).toBeLessThanOrEqual(2.4);
    expect(wide.crop.y + wide.crop.height).toBe(2000);
    // A picture that is itself a sliver can only give what it has.
    const strip = planInpaintStudio({ width: 2000, height: 100 }, { x: 0, y: 40, width: 2000, height: 10 }, settings);
    expect(strip.crop).toEqual({ x: 0, y: 0, width: 2000, height: 96 });
  });

  it('whole picture works on the full frame and keeps its shape', () => {
    const { plan } = build({ ...DEFAULT_INPAINT_STUDIO, area: 'whole' });
    expect(plan.crop).toEqual({ x: 0, y: 0, width: 1600, height: 2000 });
    expect(plan.working.height / plan.working.width).toBeCloseTo(1.25, 1);
  });

  it('keeps working sides inside SDXL limits for long thin crops', () => {
    const size = inpaintWorkingSize(4096, 64, 'high');
    expect(size.width).toBeLessThanOrEqual(2048);
    expect(size.height).toBeGreaterThanOrEqual(256);
  });

  it('builds a soft blended, full size result that keeps unpainted pixels', () => {
    const { graph, plan } = build(DEFAULT_INPAINT_STUDIO);
    expect(nodes(graph, 'EmptyLatentImage')).toHaveLength(0);
    expect(nodes(graph, 'GrowMask')[0].inputs.expand).toBe(8);
    expect(nodes(graph, 'ImageBlur')[0].inputs.blur_radius).toBe(12);
    expect(nodes(graph, 'SetLatentNoiseMask')).toHaveLength(1);
    expect(nodes(graph, 'DifferentialDiffusion')).toHaveLength(1);
    expect(graph['5'].inputs.denoise).toBe(0.75);
    const composite = nodes(graph, 'ImageCompositeMasked').at(-1)!;
    expect(composite.inputs.x).toBe(plan.crop.x);
    expect(composite.inputs.destination).toEqual([
      Object.keys(graph).find(id => graph[id].class_type === 'LoadImage'),
      0,
    ]);
    const save = graph['7'].inputs.images as [string, number];
    expect(graph[save[0]].class_type).toBe('JoinImageWithAlpha');
  });

  it('shapes the edge at the working size, so the numbers mean the same on any picture', () => {
    const { graph, plan } = build(DEFAULT_INPAINT_STUDIO);
    const from = (link: unknown) => graph[(link as [string, number])[0]];
    // paint -> crop -> working size -> crisp -> grow -> blur
    const grow = nodes(graph, 'GrowMask')[0];
    const crisp = from(grow.inputs.mask);
    expect(crisp.class_type).toBe('ThresholdMask');
    const scaled = from(from(crisp.inputs.mask).inputs.image);
    expect(scaled.class_type).toBe('ImageScale');
    expect([scaled.inputs.width, scaled.inputs.height]).toEqual([plan.working.width, plan.working.height]);
    expect(from(from(scaled.inputs.image).inputs.mask).class_type).toBe('CropMask');
    // The blend back uses the same soft mask, sized back to the crop.
    const stitch = from(from(nodes(graph, 'ImageCompositeMasked').at(-1)!.inputs.mask).inputs.image);
    expect([stitch.inputs.width, stitch.inputs.height]).toEqual([plan.crop.width, plan.crop.height]);
    expect(from(from(stitch.inputs.image).inputs.mask)).toBe(from(nodes(graph, 'SetLatentNoiseMask')[0].inputs.mask));
  });

  it('blank fill clears the paint at full strength and blur fill smears it first', () => {
    const settings = { ...DEFAULT_INPAINT_STUDIO, fill: 'blank' as const, soft: false };
    const blank = build(settings, undefined, 1).graph;
    expect(graph4(blank)).toBe('VAEEncodeForInpaint');
    expect(nodes(blank, 'DifferentialDiffusion')).toHaveLength(0);
    expect(() => build(settings, undefined, 0.6)).toThrow(/100%/);
    expect(inpaintStrength(settings, 0.6)).toBe(1);
    expect(inpaintStrength({ ...settings, inpaintModel: true }, 0.6)).toBe(0.6);
    expect(inpaintStrength(DEFAULT_INPAINT_STUDIO, 0.6)).toBe(0.6);
    const blur = build({ ...DEFAULT_INPAINT_STUDIO, fill: 'blur', blur: 0, grow: 0 }).graph;
    expect(nodes(blur, 'ImageBlur')[0].inputs.blur_radius).toBe(31);
    expect(nodes(blur, 'GrowMask')).toHaveLength(0);
    const smear = nodes(blur, 'ImageCompositeMasked')[0];
    expect(blur[(smear.inputs.destination as [string, number])[0]].class_type).toBe('ImageScale');
  });

  it('inpaint models get the masked picture as conditioning', () => {
    const { graph } = build({ ...DEFAULT_INPAINT_STUDIO, inpaintModel: true });
    const [id] = Object.entries(graph).find(([, node]) => node.class_type === 'InpaintModelConditioning')!;
    expect(graph['5'].inputs.positive).toEqual([id, 0]);
    expect(graph['5'].inputs.negative).toEqual([id, 1]);
    expect(graph['5'].inputs.latent_image).toEqual([id, 2]);
    expect(graph['4']).toBeUndefined();
    expect(looksLikeInpaintModel('juggernautXL_v9-inpainting.safetensors')).toBe(true);
  });

  it('every quick setup is a valid setup for both kinds of model', () => {
    for (const inpaintModel of [false, true])
      for (const preset of inpaintPresets(inpaintModel)) {
        const settings = inpaintStudioSettingsSchema.parse({
          ...DEFAULT_INPAINT_STUDIO,
          ...preset.settings,
          inpaintModel,
        });
        expect(() => build(settings, undefined, inpaintStrength(settings, preset.strength))).not.toThrow();
        // Inpaint models get the picture as it is; there is nothing to pre-fill.
        if (inpaintModel) expect(settings.fill).toBe('keep');
      }
    const strengths = Object.fromEntries(inpaintPresets(false).map(preset => [preset.id, preset.strength]));
    expect(strengths).toMatchObject({ face: 0.4, detail: 0.3, change: 0.75, replace: 1 });
  });

  it('refuses a strength of zero and a mismatched working size', () => {
    const { plan, draft } = build(DEFAULT_INPAINT_STUDIO);
    const base = buildWorkflow(draft, [checkpoint], '42', 'job');
    const input = {
      sourceFilename: 'a/image.png',
      maskFilename: 'b/mask.png',
      plan,
      settings: DEFAULT_INPAINT_STUDIO,
      denoise: 0,
    };
    expect(() => augmentInpaintStudioWorkflow(base, draft, input)).toThrow(/Strength/);
    expect(() =>
      augmentInpaintStudioWorkflow(base, { ...draft, width: draft.width + 64 }, { ...input, denoise: 0.5 }),
    ).toThrow(/working size/);
  });
});

function graph4(graph: ComfyWorkflow) {
  return graph['4']?.class_type;
}

describe('inpaint assistant', () => {
  it('writes for the painted spot only, in the model style, with the inpaint settings', async () => {
    const { systemPrompt, userTurn } = await import('../src/main/assistant/prompts');
    const request = {
      target: 'inpaint' as const,
      action: 'describe' as const,
      draft: { ...structuredClone(DEFAULT_DRAFT), family: 'illustrious' as const, prompt: 'red scarf' },
      inpaint: { strength: 0.75, fill: 'keep' as const, area: 'painted' as const },
    };
    const system = systemPrompt(request);
    expect(system).toContain('painted part');
    expect(system).toContain('Danbooru');
    expect(system).toContain('keepExactly');
    const turn = userTurn(request);
    expect(turn).toContain('magenta part is what gets redrawn');
    expect(turn).toContain('"strength": 0.75');
  });

  it('tints the painted pixels and edges them', async () => {
    const { markPaintedArea } = await import('../src/main/assistant/service');
    const rgb = new Uint8Array(10 * 10 * 3).fill(100);
    const mask = new Uint8Array(100);
    for (let y = 2; y < 8; y++) for (let x = 2; x < 8; x++) mask[y * 10 + x] = 255;
    const out = markPaintedArea(rgb, mask, 10, 10);
    expect([...out.subarray(0, 3)]).toEqual([100, 100, 100]);
    const edge = (2 * 10 + 2) * 3;
    expect([...out.subarray(edge, edge + 3)]).toEqual([255, 0, 255]);
    const inside = (5 * 10 + 5) * 3;
    expect(out[inside]).toBeGreaterThan(100);
    expect(out[inside + 1]).toBeLessThan(100);
  });
});
