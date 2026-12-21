import type { ComfyWorkflow, GenerationDraft } from './types';
import { nodeAllocator } from './graph-builder';
import { faceRefinementPlanSchema, type FaceRefinementPlan } from './face-detailer-types';
export { faceRefinementPlanSchema, type FaceRefinementPlan } from './face-detailer-types';
import { augmentCropInpaintWorkflow } from './crop-inpaint-workflow';
import { canonicalModelPaths } from './workflow-model-paths';

export interface FaceRefinementWorkflowInput {
  plan: FaceRefinementPlan;
  sourceFilename: string;
  maskFilenames: Record<string, string>;
}
export interface FaceRefinementOutput {
  nodeId: string;
  role: 'face-pass' | 'final';
  passIndex: number;
  faceId: string;
  seed: string;
  width: number;
  height: number;
  batchSize: 1;
  filenamePrefix: string;
}

/** A single graph holds sequential passes; each pass crops the previous composite. */
export function buildFaceRefinementWorkflow(
  baseline: ComfyWorkflow,
  draft: GenerationDraft,
  input: FaceRefinementWorkflowInput,
) {
  const plan = faceRefinementPlanSchema.parse(input.plan);
  if (
    draft.width !== 512 ||
    draft.height !== 512 ||
    draft.batchSize !== 1 ||
    draft.imageInput ||
    draft.hiresFix ||
    draft.upscale ||
    draft.controlNet ||
    draft.qwenEdit ||
    draft.regionalPrompts?.settings.enabled ||
    ('ipAdapter' in draft && draft.ipAdapter)
  )
    throw new Error(
      'Face refinement requires baseline SDXL/Illustrious, batch 1, 512 square working size, and no other advanced image transform.',
    );
  if (draft.faceCharacters && draft.faceCharacters.length !== plan.passes.length)
    throw new Error('Each face needs its own character entry.');
  if (baseline['4']?.inputs.width !== draft.width || baseline['4']?.inputs.height !== draft.height)
    throw new Error('The baseline dimensions do not match the face draft.');
  // Reuse the existing strict baseline and private filename validation for every mask.
  for (const pass of plan.passes) {
    const workingDraft = { ...draft, width: pass.crop.working.width, height: pass.crop.working.height };
    const validationBase = structuredClone(baseline);
    validationBase['4'].inputs.width = workingDraft.width;
    validationBase['4'].inputs.height = workingDraft.height;
    augmentCropInpaintWorkflow(validationBase, workingDraft, {
      sourceFilename: input.sourceFilename,
      maskFilename: input.maskFilenames[pass.crop.mask.id],
      plan: pass.crop,
    });
  }
  const graph = structuredClone(baseline);
  const sampling = structuredClone(graph['5'].inputs);
  const prefix = String(graph['7'].inputs.filename_prefix);
  delete graph['4'];
  delete graph['5'];
  delete graph['6'];
  delete graph['7'];
  const add = nodeAllocator(graph, 7);
  type Link = [string, number];
  const loaded = add('LoadImage', { image: input.sourceFilename });
  let previous: Link = [loaded, 0];
  const outputs: FaceRefinementOutput[] = [];
  for (const [passIndex, pass] of plan.passes.entries()) {
    const c = pass.crop;
    const scale = Math.min(c.working.width / c.crop.width, c.working.height / c.crop.height);
    const content = plan.classic
      ? { width: Math.max(1, Math.round(c.crop.width * scale)), height: Math.max(1, Math.round(c.crop.height * scale)) }
      : { width: 512, height: 512 };
    if (c.settings.denoise > 0) {
      const mask = add('LoadImageMask', { image: input.maskFilenames[c.mask.id], channel: 'red' });
      const crop = add('ImageCrop', { image: previous, ...c.crop });
      const cropMask = add('CropMask', { mask: [mask, 0], ...c.crop });
      let image = add('ImageScale', { image: [crop, 0], upscale_method: 'lanczos', ...content, crop: 'disabled' });
      const maskImage = add('MaskToImage', { mask: [cropMask, 0] });
      let maskScaled = add('ImageScale', {
        image: [maskImage, 0],
        upscale_method: 'bilinear',
        ...content,
        crop: 'disabled',
      });
      if (plan.classic) {
        const canvas = add('EmptyImage', { width: c.working.width, height: c.working.height, batch_size: 1, color: 0 });
        image = add('ImageCompositeMasked', {
          destination: [canvas, 0],
          source: [image, 0],
          x: 0,
          y: 0,
          resize_source: false,
        });
        maskScaled = add('ImageCompositeMasked', {
          destination: [canvas, 0],
          source: [maskScaled, 0],
          x: 0,
          y: 0,
          resize_source: false,
        });
      }
      const workingMask = add('ImageToMask', { image: [maskScaled, 0], channel: 'red' });
      const encoded = add('VAEEncode', { pixels: [image, 0], vae: ['1', 2] });
      const latent = add('SetLatentNoiseMask', { samples: [encoded, 0], mask: [workingMask, 0] });
      const character = draft.faceCharacters?.[passIndex];
      let conditioning = {};
      if (character) {
        let model = sampling.model as Link;
        let clip = graph['2'].inputs.clip as Link;
        for (const lora of character.loras) {
          const loader = add('LoraLoader', {
            model,
            clip,
            lora_name: lora.filename,
            strength_model: lora.weight,
            strength_clip: lora.clipWeight,
          });
          model = [loader, 0];
          clip = [loader, 1];
        }
        conditioning = {
          model,
          positive: [add('CLIPTextEncode', { text: character.prompt, clip }), 0],
          negative: [add('CLIPTextEncode', { text: character.negativePrompt, clip }), 0],
        };
      }
      const sampler = add('KSampler', {
        ...sampling,
        ...conditioning,
        latent_image: [latent, 0],
        seed: Number(pass.seed),
        denoise: c.settings.denoise,
      });
      const decoded = add('VAEDecode', { samples: [sampler, 0], vae: ['1', 2] });
      const unpadded = plan.classic ? add('ImageCrop', { image: [decoded, 0], x: 0, y: 0, ...content }) : decoded;
      const returned = add('ImageScale', {
        image: [unpadded, 0],
        upscale_method: 'lanczos',
        width: c.crop.width,
        height: c.crop.height,
        crop: 'disabled',
      });
      // A low-strength pass drifts the whole face lighter or darker, which shows as a disc
      // where the mask ends. Put the original's broad colour back and keep the new detail:
      // matched = fixed + blur(original) - blur(fixed).
      const small = {
        width: Math.max(2, Math.round(c.crop.width / 16)),
        height: Math.max(2, Math.round(c.crop.height / 16)),
      };
      const full = { width: c.crop.width, height: c.crop.height };
      const broad = (image: Link): Link => {
        const down = add('ImageScale', { image, upscale_method: 'area', ...small, crop: 'disabled' });
        return [add('ImageScale', { image: [down, 0], upscale_method: 'bilinear', ...full, crop: 'disabled' }), 0];
      };
      // ImageBlend clamps to 0..1, so work at half scale and double at the end.
      const mixed = add('ImageBlend', {
        image1: [returned, 0],
        image2: broad([crop, 0]),
        blend_factor: 0.5,
        blend_mode: 'normal',
      });
      const halved = add('ImageBlend', {
        image1: [mixed, 0],
        image2: broad([returned, 0]),
        blend_factor: 0.5,
        blend_mode: 'difference',
      });
      const white = add('EmptyImage', { ...full, batch_size: 1, color: 0xffffff });
      const matched = add('ImageBlend', {
        image1: [halved, 0],
        image2: [white, 0],
        blend_factor: 1,
        blend_mode: 'overlay',
      });
      const composite = add('ImageCompositeMasked', {
        destination: previous,
        source: [matched, 0],
        x: c.crop.x,
        y: c.crop.y,
        resize_source: false,
        mask: [cropMask, 0],
      });
      previous = [composite, 0];
    }
    const alpha = add('JoinImageWithAlpha', { image: previous, alpha: [loaded, 1] });
    const final = passIndex === plan.passes.length - 1;
    const filenamePrefix = final ? prefix : `${prefix}_face_${passIndex + 1}`;
    const nodeId = final ? '7' : add('SaveImage', { images: [alpha, 0], filename_prefix: filenamePrefix });
    if (final)
      graph['7'] = { class_type: 'SaveImage', inputs: { images: [alpha, 0], filename_prefix: filenamePrefix } };
    outputs.push({
      nodeId,
      role: final ? 'final' : 'face-pass',
      passIndex,
      faceId: pass.faceId,
      seed: pass.seed,
      width: plan.source.width,
      height: plan.source.height,
      batchSize: 1,
      filenamePrefix,
    });
    // SaveImage returns its input only after publishing the PNG. This dependency
    // makes earlier passes durable before later sampling; split RGBA back to RGB.
    if (!final) previous = [add('SplitImageWithAlpha', { image: [nodeId, 0] }), 0];
  }
  if (plan.passes.every(pass => pass.crop.settings.denoise === 0)) {
    for (const [id, node] of Object.entries(graph))
      if (['CheckpointLoaderSimple', 'LoraLoader', 'CLIPTextEncode', 'ModelSamplingDiscrete'].includes(node.class_type))
        delete graph[id];
  }
  return { workflow: graph, workflowVersion: 'sdxl-face-refinement@1' as const, plan, outputs };
}

export function validateFaceRefinementCapabilities(objects: Record<string, any>) {
  if (
    objects.SaveImage?.output?.[0] !== 'IMAGE' ||
    objects.SaveImage?.output_node !== true ||
    objects.SplitImageWithAlpha?.output?.[0] !== 'IMAGE' ||
    objects.SplitImageWithAlpha?.input?.required?.image?.[0] !== 'IMAGE'
  )
    throw new Error(
      'This engine cannot guarantee saved intermediate face passes. Restore the reviewed SaveImage and SplitImageWithAlpha nodes.',
    );
}

export function validateFrozenFaceRefinementWorkflow(
  workflow: ComfyWorkflow,
  baseline: ComfyWorkflow,
  draft: GenerationDraft,
  input: FaceRefinementWorkflowInput,
) {
  const expected = buildFaceRefinementWorkflow(baseline, draft, input).workflow;
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
      return `{${Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
        .join(',')}}`;
    return JSON.stringify(value);
  };
  if (canonical(canonicalModelPaths(workflow)) !== canonical(canonicalModelPaths(expected)))
    throw new Error('The frozen face-refinement graph differs from its saved masks, pass ordering or recipe.');
}
