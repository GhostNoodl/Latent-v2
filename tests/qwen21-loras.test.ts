import { expect, it } from 'vitest';
import path from 'node:path';
import { bindQwenEditWorkflow, buildQwenEditWorkflow } from '../src/shared/qwen-edit-workflow';
import { qwenEditJobRequestSchema, type QwenEditLoraFile } from '../src/shared/qwen-edit-types';
import { createQwenConversationDraft, qwenConversationSchema } from '../src/shared/qwen-conversation';
import { engineRunsQwen21, PRE_QWEN21_SET_IDS } from '../src/shared/qwen21-release';
import { civitaiWorkflowIssue, sdxlBaseFamily } from '../src/shared/civitai-discovery';
import { isLoraFamilyCompatible, type GenerationRecord, type ModelAsset } from '../src/shared/types';
import type { CivitaiVersion } from '../src/shared/civitai-types';
import type { SourceImageAsset } from '../src/shared/source-types';
import { REVIEWED_RUNTIME_CHANNEL } from '../src/main/reviewed-runtime-channel';
import { inferFamily } from '../src/main/models';
import { JobService } from '../src/main/jobs';
import { qwenReplayDraft } from '../src/renderer/QwenEditor';
import { bundle } from './qwen21.test';

const source = {
  id: 'src_11111111-1111-1111-1111-111111111111',
  normalized: { sha256: 'a'.repeat(64), width: 1664, height: 2432, mimeType: 'image/png' },
} as SourceImageAsset;
const input = {
  source,
  sourceFilename: `source-images/${source.id}/image.png`,
  instruction: 'Give her a red scarf.',
  jobId: 'qwen21-lora-test',
  settings: { profile: 'qwen21' as const, width: 704, height: 1024, seed: '7', resize: 'stretch' as const },
};
const file = (name: string, weight: number): QwenEditLoraFile => ({
  modelId: `lora:${name}.safetensors`,
  name,
  filename: `${name}.safetensors`,
  sha256: (name.length % 10).toString().repeat(64),
  weight,
});
const loras = [file('scarf', 0.8), file('qwen/style-two', 1.25)];

it('chains LoRAs in list order between the model file and the sampler', () => {
  const plan = buildQwenEditWorkflow({ ...input, loras }, bundle);
  expect(plan.workflowVersion).toBe('qwen-image-2.1@1');
  expect(plan.workflow['50']).toEqual({
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: ['1', 0], lora_name: 'scarf.safetensors', strength_model: 0.8 },
  });
  expect(plan.workflow['51'].inputs).toEqual({
    model: ['50', 0],
    lora_name: 'qwen/style-two.safetensors',
    strength_model: 1.25,
  });
  expect(plan.workflow['12'].inputs.model).toEqual(['51', 0]);
  expect(plan.loras).toEqual(loras);
});
it('leaves the plain recipe untouched when no LoRA is used', () => {
  const plain = buildQwenEditWorkflow(input, bundle);
  expect(buildQwenEditWorkflow({ ...input, loras: [] }, bundle)).toEqual(plain);
  expect(plain.workflow['12'].inputs.model).toEqual(['1', 0]);
  expect('loras' in plain).toBe(false);
});
it('refuses LoRAs it cannot use', () => {
  expect(() => buildQwenEditWorkflow({ ...input, loras: [loras[0], loras[0]] }, bundle)).toThrow('once');
  expect(() =>
    buildQwenEditWorkflow({ ...input, loras: Array.from({ length: 9 }, (_, i) => file(`l${i}`, 1)) }, bundle),
  ).toThrow('up to 8');
  expect(() => buildQwenEditWorkflow({ ...input, loras: [{ ...loras[0], filename: 'scarf.ckpt' }] }, bundle)).toThrow();
  expect(() => buildQwenEditWorkflow({ ...input, loras: [{ ...loras[0], weight: Number.NaN }] }, bundle)).toThrow();
  expect(qwenEditJobRequestSchema.shape.loras.safeParse(Array(9).fill({ modelId: 'x', weight: 1 })).success).toBe(
    false,
  );
});
it('saves an edit at the picture size and still refuses painted areas', () => {
  const plan = buildQwenEditWorkflow({ ...input, output: { width: 1664, height: 2432 } }, bundle);
  expect(plan.workflow['17'].inputs).toMatchObject({ width: 1664, height: 2432 });
  expect(plan.output).toMatchObject({ width: 1664, height: 2432 });
  expect(plan.canvas?.output).toMatchObject({ width: 1664, height: 2432 });
  expect(plan.settings).toMatchObject({ width: 704, height: 1024 });
  expect(() =>
    buildQwenEditWorkflow(
      { ...input, area: { maskId: 'mask_11111111-1111-4111-8111-111111111111', maskSha256: 'c'.repeat(64), blend: 8 } },
      bundle,
    ),
  ).toThrow('whole picture');
});

const objects = (loraNames: string[]) => {
  const files = bundle.assets;
  const node = (required: Record<string, unknown>, output: string[], extra = {}) => ({
    input: { required },
    output,
    ...extra,
  });
  return {
    UNETLoader: node({ unet_name: [[files.diffusion.filename.replaceAll('/', '\\')]] }, ['MODEL']),
    CLIPLoader: node({ clip_name: [[files.encoder.filename.replaceAll('/', '\\')]] }, ['CLIP']),
    VAELoader: node({ vae_name: [[files.vae.filename.replaceAll('/', '\\')]] }, ['VAE']),
    LoadImage: node({}, ['IMAGE']),
    ImageScale: node({}, ['IMAGE']),
    KSampler: node({}, ['LATENT']),
    SaveImage: node({}, [], { output_node: true }),
    VAEDecode: node({}, ['IMAGE']),
    TextEncodeQwenImage21: node({}, ['CONDITIONING', 'CONDITIONING', 'LATENT']),
    QwenImage21Cache: node({}, ['MODEL']),
    LatentUpscale: node({}, ['LATENT']),
    LoraLoaderModelOnly: node({ lora_name: ['COMBO', { options: loraNames }] }, ['MODEL']),
  };
};
it('uses the file names the engine lists on Windows, and says which LoRA it cannot see', () => {
  const plan = buildQwenEditWorkflow({ ...input, loras }, bundle);
  const bound = bindQwenEditWorkflow(
    plan,
    objects(['scarf.safetensors', 'qwen\\style-two.safetensors', 'sdxl.safetensors']),
  );
  expect(bound.workflow['51'].inputs.lora_name).toBe('qwen\\style-two.safetensors');
  expect(bound.workflow['50'].inputs.lora_name).toBe('scarf.safetensors');
  expect(() => bindQwenEditWorkflow(plan, objects(['scarf.safetensors']))).toThrow("can't see the LoRA qwen/style-two");
  const { LoraLoaderModelOnly: _gone, ...older } = objects([]);
  expect(() => bindQwenEditWorkflow(plan, older)).toThrow("can't load LoRAs");
  expect(() => bindQwenEditWorkflow(buildQwenEditWorkflow(input, bundle), older)).not.toThrow();
});

it('keeps Qwen Image 2.1 LoRAs and SDXL LoRAs apart', () => {
  expect(isLoraFamilyCompatible('qwen21', 'qwen21')).toBe(true);
  expect(isLoraFamilyCompatible('qwen21', 'sdxl')).toBe(false);
  expect(isLoraFamilyCompatible('illustrious', 'qwen21')).toBe(false);
  expect(isLoraFamilyCompatible('unknown', 'qwen21')).toBe(false);
  expect(isLoraFamilyCompatible('sdxl', 'illustrious')).toBe(true);
  expect(sdxlBaseFamily('Qwen 2.1')).toBe('qwen21');
  expect(sdxlBaseFamily('Qwen')).toBe('unknown');
  const version = { family: 'qwen21', baseModel: 'Qwen 2.1', baseModelType: 'Standard' } as CivitaiVersion;
  expect(civitaiWorkflowIssue({ kind: 'lora' }, version)).toBeNull();
  expect(civitaiWorkflowIssue({ kind: 'checkpoint' }, version)).not.toBeNull();
});
it('tags a LoRA as Qwen Image 2.1 from its name or training notes only when it says 2.1', () => {
  expect(inferFamily('qwen-image-2.1-consistency.safetensors', {})).toBe('qwen21');
  expect(inferFamily('Qwen_Image_2_1_style.safetensors', {})).toBe('qwen21');
  expect(inferFamily('style.safetensors', { ss_base_model_version: 'Qwen-Image-2.1' })).toBe('qwen21');
  expect(inferFamily('Qwen-Image-Edit-2511-Lightning-8steps.safetensors', {})).toBe('unknown');
  expect(inferFamily('qwen-image-2.10-test.safetensors', {})).toBe('unknown');
  expect(inferFamily('cool_IL01.safetensors', { ss_base_model_version: 'sdxl_base_v1-0' })).toBe('sdxl');
});
it('counts every engine after the two old ones as able to run Qwen Image 2.1', () => {
  expect(engineRunsQwen21(undefined)).toBe(false);
  for (const set of REVIEWED_RUNTIME_CHANNEL)
    expect(engineRunsQwen21(set.id)).toBe(set.mandatoryNodes.includes('TextEncodeQwenImage21'));
  expect(PRE_QWEN21_SET_IDS.every(id => REVIEWED_RUNTIME_CHANNEL.some(set => set.id === id))).toBe(true);
  expect(engineRunsQwen21('comfy-0-45-2-image-models-1')).toBe(true);
});

const asset = (lora: QwenEditLoraFile, family: ModelAsset['family'] = 'qwen21'): ModelAsset => ({
  id: lora.modelId,
  name: lora.name,
  filename: lora.filename.replaceAll('/', path.sep),
  kind: 'lora',
  family,
  bytes: 1,
  sha256: lora.sha256,
  triggers: [],
  status: 'ready',
});
function service(models: ModelAsset[]) {
  const jobs = Object.create(JobService.prototype) as any;
  jobs.paths = { inputs: path.resolve('test-inputs') };
  jobs.store = { records: () => [] };
  jobs.sources = {
    resolve: async () => ({
      source,
      normalizedPath: path.join(jobs.paths.inputs, 'source-images', source.id, 'image.png'),
    }),
  };
  jobs.models = { assets: models, refresh: async () => models };
  jobs.qwenEditAssets = { verify: async () => bundle };
  jobs.backend = { status: () => ({ version: '0.45.2' }) };
  jobs.tick = async () => {};
  jobs.accept = (_job: unknown, accepted: unknown) => {
    jobs.context = accepted;
  };
  return jobs;
}
const request = (list: Array<{ modelId: string; weight: number; sha256?: string }>, profile = 'qwen21') => {
  const draft = createQwenConversationDraft();
  return {
    mode: 'qwen-edit',
    operation: 'edit',
    sourceId: source.id,
    sourceSha256: source.normalized.sha256,
    instruction: input.instruction,
    settings: { ...input.settings, profile, seed: 'random' },
    output: { width: 1664, height: 2432 },
    loras: list,
    lineage: { conversationId: draft.id, branchId: draft.branchId },
  };
};
it('queues an edit with its LoRA files pinned, and notices a changed list or file', async () => {
  const jobs = service(loras.map(lora => asset(lora)));
  const job = await jobs.prepareQwenEdit(request(loras.map(({ modelId, weight }) => ({ modelId, weight }))));
  expect(job.draft.qwenEdit.loras).toEqual(loras.map(({ modelId, weight, sha256 }) => ({ modelId, weight, sha256 })));
  expect(job.draft.loras).toEqual([]);
  const plan = jobs.frozenQwenPlan(job, jobs.context);
  expect(plan.loras).toEqual(loras);
  expect(plan.workflow['12'].inputs.model).toEqual(['51', 0]);
  // The engine's Windows names in the saved graph still count as the same recipe.
  jobs.context.workflow['51'].inputs.lora_name = 'qwen\\style-two.safetensors';
  jobs.context.qwenEdit.plan.workflow['51'].inputs.lora_name = 'qwen\\style-two.safetensors';
  expect(() => jobs.frozenQwenPlan(job, jobs.context)).not.toThrow();
  job.draft.qwenEdit.loras[0].weight = 1.5;
  expect(() => jobs.frozenQwenPlan(job, jobs.context)).toThrow('LoRA list');
});
it('turns away LoRAs that are missing, untagged, changed, or sent to another Qwen model', async () => {
  const pick = (lora: QwenEditLoraFile) => ({ modelId: lora.modelId, weight: lora.weight });
  await expect(service([]).prepareQwenEdit(request([pick(loras[0])]))).rejects.toThrow('is missing');
  await expect(service([asset(loras[0], 'illustrious')]).prepareQwenEdit(request([pick(loras[0])]))).rejects.toThrow(
    "isn't tagged as a Qwen Image 2.1 LoRA",
  );
  await expect(
    service([asset(loras[0])]).prepareQwenEdit(request([{ ...pick(loras[0]), sha256: 'f'.repeat(64) }])),
  ).rejects.toThrow('changed since');
  await expect(service([asset(loras[0])]).prepareQwenEdit(request([pick(loras[0])], 'lightning8'))).rejects.toThrow(
    'Pick it under Quality',
  );
});
it('reuses a recipe with the same LoRAs, weights and files', () => {
  const plan = buildQwenEditWorkflow({ ...input, loras }, bundle);
  const draft = createQwenConversationDraft();
  const replay = qwenReplayDraft({
    id: 'a'.repeat(32),
    actualSeed: '7',
    qwenEdit: { plan, lineage: { conversationId: draft.id, branchId: draft.branchId, version: 1 } },
  } as unknown as GenerationRecord);
  expect(replay.loras).toEqual(loras.map(({ modelId, weight }) => ({ modelId, weight })));
  expect(replay.frozenRecipe?.loras).toEqual(loras.map(({ modelId, weight, sha256 }) => ({ modelId, weight, sha256 })));
  expect(
    qwenConversationSchema.safeParse({ schemaVersion: 1, activeConversationId: replay.id, conversations: [replay] })
      .success,
  ).toBe(true);
});
