import { z } from 'zod';
import type { ComfyWorkflow } from './types';
import type { SourceImageAsset } from './source-types';
export const qwenEditProfileSchema = z.enum(['base', 'fast', 'compact', 'lightning8', 'qwen21']);
export type QwenEditProfile = z.infer<typeof qwenEditProfileSchema>;
export const isQwen21Profile = (profile: QwenEditProfile) => profile === 'qwen21';
export const isFastQwenProfile = (profile: QwenEditProfile) => profile !== 'base' && !isQwen21Profile(profile);
export const qwenProfileSteps = (profile: QwenEditProfile) =>
  isQwen21Profile(profile) ? 25 : profile === 'lightning8' ? 8 : isFastQwenProfile(profile) ? 4 : 40;
export const QWEN_LIGHTNING8_IDENTITY = Object.freeze({
  filename: 'qwen-edit-2511/Qwen-Image-Edit-2511-Lightning-8steps-V1.0-fp32.safetensors',
  directory: 'qwen-edit-loras',
  bytes: 1698951104,
  sha256: 'e2e24eda6295bf08222638b0b8278628461e86e8e1bc1b10411c7def13451262',
});
export const QWEN_COMPACT_DIFFUSION = Object.freeze({
  filename: 'qwen-edit-2511/qwen-image-edit-2511-Q4_K_S.gguf',
  directory: 'diffusion_models',
  bytes: 12410747488,
  sha256: 'df952ef0d2b46463bd95d9afbb78e045ec5412316f453a7ad5a3d7bcbb111b72',
});
export const qwenEditWorkflowVersionSchema = z.enum([
  'qwen-image-edit-2511-int8@1',
  'qwen-image-edit-2511-int8@2',
  'qwen-image-edit-2511-gguf-q4ks@1',
  'qwen-image-edit-2511-int8@3',
  'qwen-image-edit-2511-gguf-q4ks@2',
  'qwen-image-2.1@1',
  'qwen-image-2.1-gguf-q4km@1',
]);
export type QwenEditWorkflowVersion = z.infer<typeof qwenEditWorkflowVersionSchema>;
/** Recipes that know extra pictures, painted areas and a separate saved size. */
export const isQwenEditV3 = (version: QwenEditWorkflowVersion | undefined) =>
  version === 'qwen-image-edit-2511-int8@3' || version === 'qwen-image-edit-2511-gguf-q4ks@2';
/** Qwen Image 2.1 can stack LoRAs made for it. Other Qwen models take none yet. */
export const QWEN_LORA_LIMIT = 8;
export const qwenLoraSchema = z
  .object({
    modelId: z.string().min(1).max(500),
    weight: z.number().finite().min(-10).max(10),
    /** Filled in by the app when the edit is queued, so a replay uses the same file. */
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type QwenEditLora = z.infer<typeof qwenLoraSchema>;
/** A LoRA file as it was when the edit was queued. */
export interface QwenEditLoraFile {
  modelId: string;
  name: string;
  filename: string;
  sha256: string;
  weight: number;
}
export const QWEN_MAX_OUTPUT_SIDE = 4096;
export const QWEN_MAX_OUTPUT_PIXELS = 16 * 1024 * 1024;
const areaRectangleSchema = z
  .object({
    x: z.number().int().min(0).max(8191),
    y: z.number().int().min(0).max(8191),
    width: z.number().int().min(8).max(8192),
    height: z.number().int().min(8).max(8192),
  })
  .strict();
/** Only the painted part is edited, then blended back into the untouched picture. */
export const qwenAreaSchema = z
  .object({
    maskId: z.string().regex(/^mask_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    maskSha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** Soft edge in source pixels. */
    blend: z.number().int().min(0).max(64),
    /** Filled in by the app from the mask when the edit is queued. */
    crop: areaRectangleSchema.optional(),
  })
  .strict();
export type QwenEditArea = z.infer<typeof qwenAreaSchema>;
export const qwenOutputSizeSchema = z
  .object({
    width: z.number().int().min(64).max(QWEN_MAX_OUTPUT_SIDE),
    height: z.number().int().min(64).max(QWEN_MAX_OUTPUT_SIDE),
  })
  .strict()
  .refine(value => value.width * value.height <= QWEN_MAX_OUTPUT_PIXELS, 'The saved size is too large.');
export type QwenEditAssetRole = 'diffusion' | 'encoder' | 'vae' | 'lightning';
/** Renderer-safe publisher identities; acquisition additionally verifies tensor-header pins. */
export const QWEN_EDIT_IDENTITIES = Object.freeze({
  diffusion: {
    filename: 'qwen-edit-2511/qwen_image_edit_2511_int8_convrot.safetensors',
    directory: 'diffusion_models',
    bytes: 20499083824,
    sha256: '11b5af5ac601821d73930c84846c9a158e67177356daf927ce1c8d10f3963829',
  },
  encoder: {
    filename: 'qwen-edit-2511/qwen_2.5_vl_7b_fp8_scaled.safetensors',
    directory: 'text_encoders',
    bytes: 9384670680,
    sha256: 'cb5636d852a0ea6a9075ab1bef496c0db7aef13c02350571e388aea959c5c0b4',
  },
  vae: {
    filename: 'qwen-edit-2511/qwen_image_vae.safetensors',
    directory: 'vae',
    bytes: 253806246,
    sha256: 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
  },
  lightning: {
    filename: 'qwen-edit-2511/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors',
    directory: 'qwen-edit-loras',
    bytes: 849608296,
    sha256: '22226e8d05d354bb356627d428809f5afd7819399b077238a2b70a82883a904f',
  },
});
export interface QwenEditAsset {
  role: QwenEditAssetRole;
  filename: string;
  directory: 'diffusion_models' | 'text_encoders' | 'vae' | 'qwen-edit-loras';
  bytes: number;
  sha256: string;
  format: 'safetensors' | 'gguf';
  status: 'ready';
  provenance: {
    repository: string;
    revision: string;
    sourceFile: string;
    sourceUrl: string;
    modelCardUrl: string;
    licenseName: 'Apache-2.0' | 'Qwen Research License';
    licenseUrl: string;
  };
  validation: { headerBytes: number; headerSha256: string; tensorCount: number; dtypes: string[] };
  verifiedAt: string;
}
export interface QwenEditBundle {
  id: 'qwen-edit-2511-native-int8' | 'qwen-edit-2511-gguf-q4ks' | 'qwen-image-2.1-int8' | 'qwen-image-2.1-gguf-q4km';
  profile: QwenEditProfile;
  assets: { diffusion: QwenEditAsset; encoder: QwenEditAsset; vae: QwenEditAsset; lightning?: QwenEditAsset };
  totalBytes: number;
  verifiedAt: string;
  runtime: {
    route: 'native-int8-convrot' | 'gguf-q4ks' | 'qwen21-int8';
    comfySourceCommit: string;
    comfyVersion: string;
    torchVersion: string;
    comfyKitchenVersion: string;
    customNodes: string[];
    cpuTextEncoder: true;
    memoryStatus: 'unverified-16gb';
  };
}
export interface QwenEditAssetsStatus {
  state: 'not-installed' | 'installing' | 'ready' | 'error';
  message: string;
  qwen21Ready?: boolean;
  qwen21Bytes?: number;
  lightning8Ready?: boolean;
  lightning8Bytes?: number;
  compactReady?: boolean;
  compactBytes?: number;
  baseBytes: number;
  fastBytes: number;
  baseReady: boolean;
  fastReady: boolean;
  installedRoles: QwenEditAssetRole[];
  profile?: QwenEditProfile;
  activeRole?: QwenEditAssetRole;
  installProgress?: number;
  bundle?: QwenEditBundle;
  verification?: {
    state: 'verifying' | 'complete' | 'error' | 'cancelled';
    profile: QwenEditProfile;
    role?: QwenEditAssetRole;
    completedBytes: number;
    totalBytes: number;
    hashedBytes: number;
    cachedBytes: number;
    progress: number;
    startedAt: string;
    finishedAt?: string;
    message: string;
  };
}
export const qwenEditSettingsSchema = z
  .object({
    profile: qwenEditProfileSchema,
    width: z.number().int().min(256).max(1024).multipleOf(16),
    height: z.number().int().min(256).max(1024).multipleOf(16),
    seed: z
      .string()
      .regex(/^\d+$/)
      .refine(value => BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)),
    resize: z.enum(['stretch', 'center-crop']),
    steps: z.number().int().min(1).max(60).optional(),
    guidance: z.number().finite().min(1).max(8).optional(),
  })
  .strict()
  .refine(
    value =>
      !isFastQwenProfile(value.profile) ||
      ((value.steps === undefined || value.steps === qwenProfileSteps(value.profile)) &&
        (value.guidance === undefined || value.guidance === 1)),
    'The fast profile uses its matching Lightning step count and CFG 1 recipe.',
  );
export type QwenEditSettings = z.infer<typeof qwenEditSettingsSchema>;
export const qwenEditJobRequestSchema = z
  .object({
    mode: z.literal('qwen-edit'),
    sourceId: z
      .string()
      .regex(/^src_[a-f0-9-]{36}$/)
      .optional(),
    sourceSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    operation: z.enum(['edit', 'create']).optional(),
    transparent: z.boolean().optional(),
    references: z
      .array(
        z
          .object({ sourceId: z.string().regex(/^src_[a-f0-9-]{36}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
          .strict(),
      )
      .max(2)
      .optional(),
    area: qwenAreaSchema.optional(),
    output: qwenOutputSizeSchema.optional(),
    loras: z.array(qwenLoraSchema).max(QWEN_LORA_LIMIT).optional(),
    instruction: z
      .string()
      .min(1)
      .max(4000)
      .refine(value => value.trim().length > 0 && !value.includes('\0')),
    negativePrompt: z
      .string()
      .max(4000)
      .refine(value => !value.includes('\0'))
      .optional(),
    settings: qwenEditSettingsSchema.safeExtend({
      width: z.number().int().min(256).max(1024).multipleOf(64),
      height: z.number().int().min(256).max(1024).multipleOf(64),
      seed: z
        .string()
        .refine(
          value => value === 'random' || (/^\d+$/.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)),
        ),
    }),
    lineage: z
      .object({
        conversationId: z.uuid(),
        branchId: z.uuid(),
        parentRecordId: z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .optional(),
        /** Tries queued together for one step share a group. */
        group: z.uuid().optional(),
      })
      .strict(),
    assetHashes: z
      .object({
        diffusion: z.string().regex(/^[a-f0-9]{64}$/),
        encoder: z.string().regex(/^[a-f0-9]{64}$/),
        vae: z.string().regex(/^[a-f0-9]{64}$/),
        lightning: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict()
      .optional(),
    workflowVersion: qwenEditWorkflowVersionSchema.optional(),
  })
  .strict();
export type QwenEditJobRequest = z.infer<typeof qwenEditJobRequestSchema>;
export interface QwenEditRecord {
  plan: QwenEditWorkflowPlan;
  lineage: QwenEditJobRequest['lineage'] & { version: number };
}
export interface QwenEditWorkflowInput {
  source?: SourceImageAsset;
  sourceFilename?: string;
  operation?: 'edit' | 'create';
  transparent?: boolean;
  references?: Array<{ source: SourceImageAsset; filename: string }>;
  area?: QwenEditArea;
  maskFilename?: string;
  output?: { width: number; height: number };
  loras?: QwenEditLoraFile[];
  instruction: string;
  negativePrompt?: string;
  jobId: string;
  settings: QwenEditSettings;
  workflowVersion?: QwenEditWorkflowVersion;
  /** 'default' runs the text encoder on the graphics card (extra graphics memory); older recipes use 'cpu'. */
  textEncoderDevice?: 'cpu' | 'default';
}
export interface QwenEditWorkflowPlan {
  workflow: ComfyWorkflow;
  workflowVersion: QwenEditWorkflowVersion;
  bundle: QwenEditBundle;
  source?: SourceImageAsset;
  operation?: 'edit' | 'create';
  transparent?: boolean;
  references?: Array<{ source: SourceImageAsset; filename: string }>;
  /** Painted-area edit: the crop that was edited and blended back. */
  area?: QwenEditArea & { crop: NonNullable<QwenEditArea['crop']> };
  /** Qwen Image 2.1 only: the LoRAs applied, in order. */
  loras?: QwenEditLoraFile[];
  instruction: string;
  negativePrompt: string;
  settings: QwenEditSettings & { steps: number; guidance: number };
  sampler: {
    nodeId: string;
    name: 'euler';
    scheduler: 'simple';
    denoise: 1;
    modelShift: 3.1 | null;
    cfgNorm: 1 | null;
    textEncoderDevice: 'cpu' | 'default';
  };
  output: { nodeId: '7'; filenamePrefix: string; width: number; height: number; batchSize: 1 };
  expectedOutputCount: 1;
  /** Absent only on exact legacy @1 recipes. */
  canvas?: {
    sourceFitting: { width: number; height: number; mode: QwenEditSettings['resize'] };
    inference: { width: number; height: number };
    reference: { width: number; height: number };
    output: { width: number; height: number; method: 'lanczos' };
  };
}
