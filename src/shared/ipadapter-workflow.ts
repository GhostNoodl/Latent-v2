import { samplingValidationGraph } from './workflow';
import { nodeAllocator } from './graph-builder';
import type { ComfyWorkflow, GenerationDraft } from './types';
import type { SourceImageAsset } from './source-types';
import { draftSchema } from './validation';
import {
  characterFilesSchema,
  type CharacterFiles,
  ipAdapterBundleSchema,
  ipAdapterPlanSchema,
  ipAdapterSettingsSchema,
  type IPAdapterPlan,
  type IPAdapterSettings,
  type IPAdapterWorkflowResult,
  type ReviewedIPAdapterBundle,
} from './ipadapter-types';

export function ipAdapterReferenceRectangle(width: number, height: number, framing: IPAdapterSettings['framing']) {
  if (
    ![width, height].every(side => Number.isSafeInteger(side) && side > 0 && side <= 8192) ||
    width * height > 4 * 1024 * 1024
  )
    throw new Error('Style pictures can be up to 4 megapixels. Pick a smaller one.');
  if (framing === 'stretch') return { x: 0, y: 0, width, height };
  if (framing !== 'center-crop') throw new Error('Unknown style picture framing.');
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** What a picture with a style image can't also use. Batches, hires fix and LoRAs are fine. */
export const STYLE_IMAGE_BLOCKERS =
  'Style from an image works on pictures made from text. Turn off Start from an image, ControlNet, Characters and resize first.';
const CANNOT_COMBINE =
  'Style from an image can’t be mixed with the other extras on this picture. Turn them off and try again.';
function validateBase(graph: ComfyWorkflow, draft: GenerationDraft): [string, 0] {
  graph = samplingValidationGraph(graph, draft);
  const expected: Record<string, string> = {
    '1': 'CheckpointLoaderSimple',
    '2': 'CLIPTextEncode',
    '3': 'CLIPTextEncode',
    '4': 'EmptyLatentImage',
    '5': 'KSampler',
    '6': 'VAEDecode',
    '7': 'SaveImage',
  };
  for (const [id, type] of Object.entries(expected))
    if (graph[id]?.class_type !== type) throw new Error(CANNOT_COMBINE);
  for (const [id, node] of Object.entries(graph))
    if (!/^\d{1,6}$/.test(id) || (!expected[id] && node.class_type !== 'LoraLoader')) throw new Error(CANNOT_COMBINE);
  const links = [
    [graph['5'].inputs.latent_image, ['4', 0]],
    [graph['5'].inputs.positive, ['2', 0]],
    [graph['5'].inputs.negative, ['3', 0]],
    [graph['6'].inputs.samples, ['5', 0]],
    [graph['6'].inputs.vae, ['1', 2]],
    [graph['7'].inputs.images, ['6', 0]],
  ];
  if (
    links.some(([actual, expected]) => !same(actual, expected)) ||
    graph['4'].inputs.width !== draft.width ||
    graph['4'].inputs.height !== draft.height ||
    graph['4'].inputs.batch_size !== draft.batchSize
  )
    throw new Error(CANNOT_COMBINE);
  const model = graph['5'].inputs.model;
  if (
    !Array.isArray(model) ||
    typeof model[0] !== 'string' ||
    model[1] !== 0 ||
    !same(graph['2'].inputs.clip, [model[0], 1]) ||
    !same(graph['3'].inputs.clip, [model[0], 1])
  )
    throw new Error(CANNOT_COMBINE);
  const visited = new Set<string>();
  let current = model[0];
  while (current !== '1') {
    if (visited.has(current)) throw new Error(CANNOT_COMBINE);
    visited.add(current);
    const node = graph[current];
    const previous = node?.inputs.model;
    if (
      node?.class_type !== 'LoraLoader' ||
      !Array.isArray(previous) ||
      typeof previous[0] !== 'string' ||
      previous[1] !== 0 ||
      !same(node.inputs.clip, [previous[0], 1])
    )
      throw new Error(CANNOT_COMBINE);
    current = previous[0];
  }
  if (Object.entries(graph).some(([id, node]) => node.class_type === 'LoraLoader' && !visited.has(id)))
    throw new Error(CANNOT_COMBINE);
  return [draft.modelSampling ? '49' : model[0], 0];
}
export function augmentIPAdapterWorkflow(
  base: ComfyWorkflow,
  draft: GenerationDraft,
  input: IPAdapterSettings,
  reference: { source: SourceImageAsset; sourceFilename: string },
  bundle: ReviewedIPAdapterBundle,
  frozenPlan?: IPAdapterPlan,
  characterFiles?: CharacterFiles,
): IPAdapterWorkflowResult {
  draftSchema.parse(draft);
  const settings = ipAdapterSettingsSchema.parse(input);
  const assets = ipAdapterBundleSchema.parse(bundle);
  // Character mode swaps in its own two files; the other modes never carry them.
  const character = settings.mode === 'character' ? characterFilesSchema.parse(characterFiles) : undefined;
  if (
    !['sdxl', 'illustrious'].includes(draft.family) ||
    draft.qwenEdit ||
    draft.imageInput ||
    draft.upscale ||
    draft.controlNet ||
    draft.regionalPrompts?.settings.enabled
  )
    throw new Error(
      ['sdxl', 'illustrious'].includes(draft.family)
        ? STYLE_IMAGE_BLOCKERS
        : 'Style from an image works with SDXL and Illustrious models.',
    );
  const source = reference.source;
  if (source.id !== settings.sourceId || source.normalized.sha256 !== settings.sourceSha256)
    throw new Error('The style picture changed after it was picked. Pick it again.');
  const filename = reference.sourceFilename;
  if (
    typeof filename !== 'string' ||
    filename.length > 512 ||
    !/\.png$/i.test(filename) ||
    filename
      .split('/')
      .some(
        part =>
          !/^[a-z0-9][a-z0-9_. -]{0,239}$/i.test(part) ||
          part.endsWith('.') ||
          part.endsWith(' ') ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  )
    throw new Error('Latent couldn’t read the style picture. Pick it again.');
  const rectangle = ipAdapterReferenceRectangle(source.normalized.width, source.normalized.height, settings.framing);
  const model = validateBase(base, draft);
  const graph = structuredClone(base);
  const weightType = (
    { balanced: 'linear', character: 'linear', style: 'style transfer', composition: 'composition' } as const
  )[settings.mode];
  const add = nodeAllocator(graph);
  let adapterNodeId: string | undefined;
  if (settings.weight > 0) {
    const loaded = add('LoadImage', { image: filename });
    const prepared =
      settings.framing === 'center-crop'
        ? add('ImageCrop', { image: [loaded, 0], ...rectangle })
        : add('ImageScale', {
            image: [loaded, 0],
            upscale_method: 'bicubic',
            width: 224,
            height: 224,
            crop: 'disabled',
          });
    const adapter = add('IPAdapterModelLoader', {
      ipadapter_file: character?.adapter.filename ?? assets.models[0].filename,
    });
    const encoder = add('CLIPVisionLoader', { clip_name: character?.encoder.filename ?? assets.models[1].filename });
    adapterNodeId = add('IPAdapterAdvanced', {
      model,
      ipadapter: [adapter, 0],
      image: [prepared, 0],
      clip_vision: [encoder, 0],
      weight: settings.weight,
      weight_type: weightType,
      combine_embeds: 'concat',
      start_at: settings.startPercent,
      end_at: settings.endPercent,
      embeds_scaling: 'V only',
    });
    graph['5'].inputs.model = [adapterNodeId, 0];
  }
  const computed = ipAdapterPlanSchema.parse({
    version: 'sdxl-ipadapter-reference@1',
    settings,
    source: {
      id: source.id,
      sha256: source.normalized.sha256,
      name: source.name,
      width: source.normalized.width,
      height: source.normalized.height,
    },
    assets,
    ...(character ? { character } : {}),
    preprocessing: {
      version: 'explicit-square-then-upstream-clip224@1',
      sourceRectangle: rectangle,
      cropNode: settings.framing === 'center-crop' ? 'ImageCrop' : 'none',
      explicitResize: settings.framing === 'stretch' ? 'bicubic-224-stretch' : 'none',
      upstream: 'clip_preprocess-bicubic-antialias-round-u8-normalize',
      encoderSize: 224,
      alpha: 'RGB-encoder-ignores-alpha',
    },
    conditioning: { weightType, combineEmbeds: 'concat', embedsScaling: 'V only', inputModel: model },
    samplerNodeId: '5',
    applied: settings.weight > 0,
    adapterNodeId,
  });
  if (frozenPlan) {
    const frozen = ipAdapterPlanSchema.parse(frozenPlan);
    // When the files were checked and which engine packages sat beside them can differ between
    // runs; the picture, the style files and the settings must still match the saved recipe.
    const comparison = structuredClone(computed);
    comparison.assets.verifiedAt = frozen.assets.verifiedAt;
    comparison.assets.dependencies = frozen.assets.dependencies;
    if (!same(frozen, comparison))
      throw new Error('The style picture or its settings changed since this was saved. Pick the style picture again.');
    return { workflow: graph, workflowVersion: computed.version, plan: frozen };
  }
  return { workflow: graph, workflowVersion: computed.version, plan: computed };
}

export function validateIPAdapterCapabilities(
  objects: Record<string, any>,
  bundle: ReviewedIPAdapterBundle,
  character?: CharacterFiles,
) {
  const assets = ipAdapterBundleSchema.parse(bundle);
  for (const name of ['IPAdapterModelLoader', 'IPAdapterAdvanced', 'CLIPVisionLoader'])
    if (!objects[name]) throw new Error('The engine hasn’t loaded the style tools. Restart the engine and try again.');
  const allowed = (node: string, key: string) => {
    const definition = objects[node]?.input?.required?.[key];
    return definition?.[0] === 'COMBO' ? definition[1]?.options : definition?.[0];
  };
  for (const [node, key, values] of [
    ['IPAdapterModelLoader', 'ipadapter_file', [character?.adapter.filename ?? assets.models[0].filename]],
    ['CLIPVisionLoader', 'clip_name', [character?.encoder.filename ?? assets.models[1].filename]],
    ['IPAdapterAdvanced', 'weight_type', ['linear', 'style transfer', 'composition']],
    ['IPAdapterAdvanced', 'combine_embeds', ['concat']],
    ['IPAdapterAdvanced', 'embeds_scaling', ['V only']],
  ] as Array<[string, string, string[]]>) {
    const options = allowed(node, key);
    if (!Array.isArray(options) || values.some(value => !options.includes(value)))
      throw new Error(
        'This engine’s style tools don’t match what Latent expects. Repair them under Style from an image.',
      );
  }
}
