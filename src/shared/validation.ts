import { z } from 'zod';
import { imageModelIdSchema } from './image-models';
import type { AppSettings } from './types';
import { SAMPLERS, SCHEDULERS } from './defaults';
import { dynamicPromptAuthoringSchema } from './dynamic-prompt-recipe';
import { controlNetSettingsSchema } from './controlnet-types';
import { cropInpaintSettingsSchema, cropInpaintPlanSchema } from './crop-inpaint-types';
import { inpaintStudioSettingsSchema } from './inpaint-studio';
import { qwenEditJobRequestSchema } from './qwen-edit-types';
import { regionalPromptPlanSchema, regionalPromptSettingsSchema } from './regional-prompt-types';
import { ipAdapterPlanSchema, ipAdapterSettingsSchema } from './ipadapter-types';
import { faceRefinementRequestSchema, faceRefinementPlanSchema } from './face-detailer-types';
const advancedDimension = z.number().int().min(1).max(4096);
export const draftSchema = z
  .object({
    modelSampling: z
      .object({ prediction: z.enum(['eps', 'v_prediction', 'lcm', 'x0']), zeroTerminalSnr: z.boolean() })
      .strict()
      .optional(),
    autoFace: z
      .object({
        profile: z.enum(['illustrated', 'anime', 'photographic']),
        strength: z.number().finite().min(0.05).max(0.8),
        classic: z.boolean().optional(),
        applyLoras: z.boolean().optional(),
        steps: z.number().int().min(1).max(100).optional(),
        cfg: z.number().min(0).max(30).optional(),
        sampler: z.enum(SAMPLERS as [string, ...string[]]).optional(),
        scheduler: z.enum(SCHEDULERS as [string, ...string[]]).optional(),
      })
      .strict()
      .optional(),
    autoFaceParentRecordId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
    /** Face fix on a picture with characters: each face pass uses its own character's words and LoRAs. */
    faceCharacters: z
      .array(
        z
          .object({
            prompt: z.string().max(8000),
            negativePrompt: z.string().max(8000),
            loras: z
              .array(
                z
                  .object({
                    filename: z.string().min(1).max(1000),
                    weight: z.number().finite(),
                    clipWeight: z.number().finite(),
                  })
                  .strict(),
              )
              .max(4),
          })
          .strict()
          .nullable(),
      )
      .max(4)
      .optional(),
    enhance: z
      .object({
        standard: z.boolean().optional(),
        method: z.literal('image').optional(),
        parentRecordId: z.string().regex(/^[a-f0-9]{32}$/),
      })
      .strict()
      .optional(),
    faceDetailer: z
      .object({ request: faceRefinementRequestSchema, frozen: faceRefinementPlanSchema.optional() })
      .strict()
      .optional(),
    ipAdapter: z
      .object({ settings: ipAdapterSettingsSchema, frozen: ipAdapterPlanSchema.optional() })
      .strict()
      .optional(),
    regionalPrompts: z
      .object({ settings: regionalPromptSettingsSchema, frozen: regionalPromptPlanSchema.optional() })
      .strict()
      .optional(),
    qwenEdit: qwenEditJobRequestSchema.optional(),
    variationOfRecordId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
    sweep: z
      .object({
        id: z.string().regex(/^sw-[a-z0-9]{4,24}$/),
        index: z.number().int().min(0).max(15),
        columnLabel: z.string().max(80),
        columns: z.array(z.string().max(40)).min(1).max(8),
        rowLabel: z.string().max(80).optional(),
        rows: z.array(z.string().max(40)).max(8),
      })
      .strict()
      .optional(),
    split: z
      .object({
        atStep: z.number().int().min(1).max(99),
        stop: z.literal(true).optional(),
        before: z
          .object({
            prompt: z.string().max(16000),
            negativePrompt: z.string().max(16000),
            cfg: z.number().min(0).max(30),
          })
          .strict()
          .optional(),
      })
      .strict()
      .refine(value => !(value.stop && value.before), 'A paused image cannot also be a finished one.')
      .optional(),
    controlNet: controlNetSettingsSchema.optional(),
    dynamicPrompts: dynamicPromptAuthoringSchema.optional(),
    upscale: z
      .object({
        mode: z.enum(['resize', 'learned']),
        width: advancedDimension,
        height: advancedDimension,
        resize: z.enum(['stretch', 'center-crop']),
      })
      .strict()
      .optional(),
    hiresFix: z
      .object({
        classic: z.boolean().optional(),
        workflowVersion: z.enum(['sdxl-hires-latent@1', 'sdxl-hires-latent@2']).optional(),
        scaleFactor: z.number().min(1.01).max(4).optional(),
        method: z.enum(['latent', 'image']),
        interpolation: z.enum(['nearest-exact', 'bilinear', 'area', 'bicubic']).optional(),
        width: advancedDimension.min(64).multipleOf(8),
        height: advancedDimension.min(64).multipleOf(8),
        steps: z.number().int().min(1).max(100),
        cfg: z.number().min(0).max(30),
        sampler: z.enum(SAMPLERS as [string, ...string[]]),
        scheduler: z.enum(SCHEDULERS as [string, ...string[]]),
        denoise: z.number().min(0).max(1),
        seed: z
          .string()
          .refine(
            value => value === 'random' || (/^\d+$/.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)),
          ),
      })
      .strict()
      .refine(
        value => value.workflowVersion === undefined || value.method === 'latent',
        'A latent hires version cannot be used for image refinement.',
      )
      .optional(),
    imageInput: z
      .object({
        cropPlan: cropInpaintPlanSchema.optional(),
        crop: cropInpaintSettingsSchema.optional(),
        studio: inpaintStudioSettingsSchema.optional(),
        mode: z.enum(['img2img', 'inpaint']),
        sourceId: z.string().regex(/^src_[a-f0-9-]{36}$/),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
        maskId: z
          .string()
          .regex(/^mask_[a-f0-9-]{36}$/)
          .optional(),
        maskSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        denoise: z.number().min(0).max(1),
        resize: z.enum(['stretch', 'center-crop']),
      })
      .strict()
      .optional(),
    family: z.enum(['sdxl', 'illustrious']),
    checkpointId: z.string().max(500),
    imageModel: imageModelIdSchema.optional(),
    prompt: z.string().max(16000),
    negativePrompt: z.string().max(16000),
    // Above 2048 is only allowed for Enhance with extra graphics memory; jobs check that.
    width: z.number().int().min(256).max(3072).multipleOf(64),
    height: z.number().int().min(256).max(3072).multipleOf(64),
    steps: z.number().int().min(1).max(100),
    cfg: z.number().min(0).max(30),
    sampler: z.enum(SAMPLERS as [string, ...string[]]),
    scheduler: z.enum(SCHEDULERS as [string, ...string[]]),
    seed: z
      .string()
      .refine(
        value => value === 'random' || (/^\d+$/.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)),
        'Use random or an integer seed between 0 and 9007199254740991.',
      ),
    batchSize: z.number().int().min(1).max(4),
    autoTriggers: z.boolean(),
    triggerResolutionVersion: z.enum(['legacy@1', 'punctuation@2', 'visible@3']).optional(),
    loras: z
      .array(
        z
          .object({
            modelId: z.string().min(1).max(500),
            weight: z.number().finite(),
            clipWeight: z.number().finite(),
            off: z.boolean().optional(),
          })
          .strict(),
      )
      .max(8),
    promptTriggerSpans: z
      .array(
        z
          .object({
            start: z.number().int().min(0).max(16000),
            text: z.string().min(1).max(404),
            word: z.string().min(1).max(200),
          })
          .strict(),
      )
      .max(400)
      .optional(),
    triggerWords: z
      .record(z.string().max(500), z.array(z.string().max(200)).max(50))
      .refine(value => Object.keys(value).length <= 9)
      .optional(),
    assetHashes: z
      .record(z.string().max(500), z.string().regex(/^[a-f0-9]{64}$/i))
      .refine(value => Object.keys(value).length <= 9)
      .optional(),
  })
  .strict();
export const settingsSchema = z
  .object({
    showGenerationPreview: z.boolean(),
    theme: z.enum(['system', 'dark', 'light']),
    accent: z.enum(['iris', 'sea-glass', 'rose', 'sky', 'amber', 'peach', 'mint', 'lilac']),
    sizePresets: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(30),
            width: z.number().int().min(256).max(2048).multipleOf(8),
            height: z.number().int().min(256).max(2048).multipleOf(8),
          })
          .strict(),
      )
      .min(1)
      .max(16)
      .refine(
        items => new Set(items.map(item => item.name.toLowerCase())).size === items.length,
        'Use a different name for each size preset.',
      )
      .optional(),
    rememberPositivePrompt: z.boolean(),
    rememberNegativePrompt: z.boolean(),
    civitaiAutoMetadata: z.boolean().default(false),
    civitaiDisplayMetadata: z.boolean().default(true),
    desktopNotifications: z.boolean().default(false),
    notifyGeneration: z.boolean(),
    notifyDownload: z.boolean(),
    notifyError: z.boolean(),
    backendAutoStart: z.boolean(),
    deviceMode: z.enum(['auto', 'lowvram', 'cpu']),
    fastMath: z.boolean().default(false),
    sageAttention: z.boolean().default(false),
    extraVram: z.boolean().optional(),
    imageVersions: z
      .object({
        group: z.boolean(),
        showOriginal: z.boolean(),
        showRefined: z.boolean(),
        showFaceSteps: z.boolean(),
      })
      .strict()
      .default({ group: true, showOriginal: false, showRefined: false, showFaceSteps: false }),
    createMode: z.enum(['simple', 'advanced']).default('simple'),
    savedPrompts: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9-]{1,40}$/),
            text: z.string().trim().min(1).max(4000),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    promptSnippets: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9-]{1,40}$/),
            name: z.string().trim().min(1).max(60),
            text: z.string().trim().min(1).max(4000),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    promptPieces: z.boolean().optional(),
    tuneSide: z.enum(['left', 'right']).optional(),
  })
  .strict();
/** Zod applies field defaults inside .partial(), which would silently reset settings the patch never named. */
export function parseSettingsPatch(patch: unknown): Partial<AppSettings> {
  const parsed = settingsSchema.partial().parse(patch);
  const named = new Set(Object.keys(patch as object));
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => named.has(key))) as Partial<AppSettings>;
}
const httpsUrl = z
  .url()
  .max(4000)
  .refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  }, 'Use an HTTPS URL without embedded credentials.');
export const downloadSchema = z
  .object({
    civitai: z
      .object({
        creator: z.string().max(150).optional(),
        description: z.string().max(8000).optional(),
        trainedWords: z.array(z.string().max(200)).max(50).optional(),
        previewUrl: httpsUrl
          .refine(value => ['image.civitai.com', 'imagecache.civitai.com'].includes(new URL(value).hostname))
          .optional(),
        fetchedAt: z.iso.datetime().optional(),
        modelId: z.number().int().positive(),
        versionId: z.number().int().positive(),
        fileId: z.number().int().positive(),
        modelName: z.string().max(500),
        versionName: z.string().max(500),
        baseModel: z.string().max(100),
        sourceUrl: httpsUrl.refine(value => {
          const url = new URL(value);
          return (
            url.origin === 'https://civitai.com' &&
            /^\/models\/\d+$/.test(url.pathname) &&
            [...url.searchParams.keys()].every(key => key === 'modelVersionId')
          );
        }),
        permissions: z
          .object({
            allowNoCredit: z.boolean().nullable(),
            allowDerivatives: z.boolean().nullable(),
            allowDifferentLicense: z.boolean().nullable(),
            allowCommercialUse: z.array(z.string().max(100)).max(20).nullable(),
          })
          .strict(),
      })
      .strict()
      .optional(),
    url: httpsUrl,
    filename: z
      .string()
      .regex(/^[\w .()-]+\.safetensors$/i, 'Use a simple .safetensors filename.')
      .max(180),
    kind: z.enum(['checkpoint', 'lora']),
    family: z.enum(['sdxl', 'illustrious', 'qwen21']),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    triggers: z.array(z.string().min(1).max(200)).max(50).optional(),
    sourceUrl: httpsUrl.optional(),
    licenseUrl: httpsUrl.optional(),
    provenance: z
      .object({
        repository: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/)
          .max(200),
        revision: z.string().regex(/^[a-f0-9]{40}$/i),
        licenseName: z.string().trim().min(1).max(200),
        version: z.string().trim().min(1).max(100).optional(),
        baseModel: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/)
          .max(200)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
