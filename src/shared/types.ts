import type { AppUpdateSettings, AppUpdateStatus } from './app-update-types';
import type {
  AssistantConversation,
  AssistantModelOption,
  AssistantReply,
  AssistantRequest,
  AssistantSettings,
  AssistantStatus,
  CloudProviderId,
  LocalAssistantModelId,
} from './assistant-types';
import type { SourceImageAsset, SourceImageInventory, SourceMaskAsset, SourceMaskSaveOptions } from './source-types';
import type {
  CivitaiDownloadRequest,
  CivitaiHashMatch,
  CivitaiModel,
  CivitaiPermissions,
  CivitaiReadResult,
  CivitaiSearchPage,
  CivitaiSearchRequest,
  CivitaiSettings,
} from './civitai-types';
import type { SegmentationRequest, SegmentationStatus, SegmentationSuggestion } from './segmentation-types';
import type { AdvancedImagePlan, HiresFixSettings, UpscaleSettings, UpscalerStatus } from './advanced-image-types';
import type { DynamicPromptAuthoring, DynamicPromptRecipe, WildcardSnapshot } from './dynamic-prompt-recipe';
import type { ControlNetPlan, ControlNetSettings, ControlNetStatus, RetainedControlMap } from './controlnet-types';
import type { CollectionKind, CollectionSnapshot } from './collections-types';
import type { RuntimeIdentitySnapshot } from './runtime-identity';
import type { SnapshotChanges } from './snapshot-changes';
import type { CropInpaintPlan, CropInpaintSettings } from './crop-inpaint-types';
import type { CreateModelFolderRequest, ModelLocationsSnapshot, MoveModelRequest } from './model-locations';
import type { QwenEditAssetsStatus, QwenEditJobRequest, QwenEditProfile, QwenEditRecord } from './qwen-edit-types';
import type { QwenConversationStore } from './qwen-conversation';
import type { RegionalPromptPlan, RegionalPromptSettings } from './regional-prompt-types';
import type { IPAdapterPlan, IPAdapterSettings, IPAdapterStatus } from './ipadapter-types';
import type { RuntimeUpdateSettings, RuntimeUpdateStatus } from './runtime-update-types';
import type {
  FaceDetectionReceipt,
  FaceDetectionRequest,
  FaceDetailerStatus,
  FaceRefinementRequest,
} from './face-detailer-types';
import type { FaceRefinementPlan, FaceRefinementOutput } from './face-detailer-workflow';
import type { DownloadStorageSnapshot, PackageStorageSnapshot, StorageOverviewSnapshot } from './storage-types';
import type { BackendActivitySnapshot, SubmittedJobQueueState } from './backend-activity-types';
import type { VideoAvailability, VideoDraft, VideoHistoryRecord } from './video-types';
import type { VideoAssetBundle } from './video-assets';
import type { VideoConversation } from './video-conversation';
import type { ModelTransferRecovery, ModelTransferRetryRequest } from './model-transfer-types';
import type {
  HardwareProfilesStatus,
  HardwareRecommendationReport,
  HardwareProfileApplication,
  HardwareOomAdvice,
} from './hardware-profile-types';
export interface FaceDetailerRecipe {
  plan: FaceRefinementPlan;
  detection: FaceDetectionReceipt;
  source: SourceImageAsset;
  outputs: FaceRefinementOutput[];
}
export interface CivitaiProvenance {
  creator?: string;
  description?: string;
  trainedWords?: string[];
  previewUrl?: string;
  fetchedAt?: string;
  modelId: number;
  versionId: number;
  fileId: number;
  modelName: string;
  versionName: string;
  baseModel: string;
  sourceUrl: string;
  permissions: CivitaiPermissions;
}
export type ModelFamily = 'sdxl' | 'illustrious';
/** Both checkpoint families share the SDXL LoRA architecture; unknown families remain blocked.
 * Qwen Image 2.1 LoRAs only fit Qwen Image 2.1 (pass 'qwen21' as the family being used). */
export function isLoraFamilyCompatible(loraFamily: string | undefined, checkpointFamily: string | undefined): boolean {
  if (loraFamily === 'qwen21' || checkpointFamily === 'qwen21') return loraFamily === checkpointFamily;
  return ['sdxl', 'illustrious'].includes(loraFamily ?? '') && ['sdxl', 'illustrious'].includes(checkpointFamily ?? '');
}
/** LoRAs made for Qwen Image 2.1. They only work on the Edit page, never with SDXL checkpoints. */
export const QWEN21_LORA_FAMILY = 'qwen21';
/** A LoRA can also belong to Qwen Image 2.1, which has no checkpoint in the model list. */
export type LoraFamily = ModelFamily | typeof QWEN21_LORA_FAMILY;
export type ModelKind = 'checkpoint' | 'lora';
export interface ModelProvenance {
  repository: string;
  revision: string;
  licenseName: string;
  version?: string;
  baseModel?: string;
}
export interface ModelAsset {
  civitai?: CivitaiProvenance;
  id: string;
  name: string;
  filename: string;
  kind: ModelKind;
  family: LoraFamily | 'unknown';
  bytes: number;
  sha256?: string;
  triggers: string[];
  sourceUrl?: string;
  licenseUrl?: string;
  provenance?: ModelProvenance;
  status: 'ready' | 'missing';
}
/** One character's words and LoRA files, for a face pass on that character. */
export interface FaceCharacter {
  prompt: string;
  negativePrompt: string;
  loras: Array<{ filename: string; weight: number; clipWeight: number }>;
}
export interface LoraSelection {
  modelId: string;
  weight: number;
  clipWeight: number;
  /** Switched off in the LoRA list: kept in the draft but left out of the image. */
  off?: boolean;
}
export interface GenerationDraft {
  autoFace?: {
    profile: 'illustrated' | 'anime' | 'photographic';
    strength: number;
    classic?: boolean;
    applyLoras?: boolean;
    steps?: number;
    cfg?: number;
    sampler?: string;
    scheduler?: string;
  };
  autoFaceParentRecordId?: string;
  faceCharacters?: Array<FaceCharacter | null>;
  enhance?: { parentRecordId: string; standard?: boolean; method?: 'image' };
  faceDetailer?: { request: FaceRefinementRequest; frozen?: FaceRefinementPlan };
  ipAdapter?: { settings: IPAdapterSettings; frozen?: IPAdapterPlan };
  regionalPrompts?: { settings: RegionalPromptSettings; frozen?: RegionalPromptPlan };
  qwenEdit?: QwenEditJobRequest;
  variationOfRecordId?: string;
  /** Marks one cell of a Compare settings grid; every cell carries the grid's labels. */
  sweep?: {
    id: string;
    index: number;
    columnLabel: string;
    columns: string[];
    rowLabel?: string;
    rows: string[];
  };
  /**
   * Pause and tweak. `stop` saves a look at the image partway through; `before` finishes it,
   * replaying the first part with the prompt it was paused with.
   */
  split?: {
    atStep: number;
    stop?: true;
    before?: { prompt: string; negativePrompt: string; cfg: number };
  };
  controlNet?: ControlNetSettings;
  dynamicPrompts?: DynamicPromptAuthoring;
  hiresFix?: HiresFixSettings;
  upscale?: UpscaleSettings;
  imageInput?: {
    mode: 'img2img' | 'inpaint';
    sourceId: string;
    sourceSha256: string;
    maskId?: string;
    maskSha256?: string;
    denoise: number;
    resize: 'stretch' | 'center-crop';
    crop?: CropInpaintSettings;
    cropPlan?: CropInpaintPlan;
    /** Made in the Inpaint studio on the Edit page. */
    studio?: import('./inpaint-studio').InpaintStudioSettings;
  };
  family: ModelFamily;
  checkpointId: string;
  /** A newer image model (Anima, Z-Image…) loaded from its own files instead of the checkpoint. */
  imageModel?: import('./image-models').ImageModelId;
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  modelSampling?: { prediction: 'eps' | 'v_prediction' | 'lcm' | 'x0'; zeroTerminalSnr: boolean };
  sampler: string;
  scheduler: string;
  seed: string;
  batchSize: number;
  loras: LoraSelection[];
  autoTriggers: boolean;
  triggerResolutionVersion?: 'legacy@1' | 'punctuation@2' | 'visible@3';
  promptTriggerSpans?: import('./visible-triggers').PromptTriggerSpan[];
  triggerWords?: Record<string, string[]>;
  assetHashes?: Record<string, string>;
}
export interface Preset {
  id: string;
  name: string;
  draft: GenerationDraft;
}
export interface AppSettings {
  civitaiAutoMetadata?: boolean;
  civitaiDisplayMetadata?: boolean;
  showGenerationPreview: boolean;
  theme: 'system' | 'dark' | 'light';
  accent: 'iris' | 'sea-glass' | 'rose' | 'sky' | 'amber' | 'peach' | 'mint' | 'lilac';
  sizePresets?: { name: string; width: number; height: number }[];
  rememberPositivePrompt: boolean;
  rememberNegativePrompt: boolean;
  desktopNotifications?: boolean;
  notifyGeneration: boolean;
  notifyDownload: boolean;
  notifyError: boolean;
  backendAutoStart: boolean;
  deviceMode: 'auto' | 'lowvram' | 'cpu';
  /** Opt-in reduced-precision NVIDIA math (`--fast`); results may differ very slightly. */
  fastMath?: boolean;
  /** Global SageAttention (`--use-sage-attention`) when the reviewed optional packages are installed. */
  sageAttention?: boolean;
  /** Bigger limits and GPU text encoding on 20 GB+ cards. Unset means on when the card is big enough. */
  extraVram?: boolean;
  /** Show an image's original, hires fix and face fix as one gallery card; the flags keep stages as their own tiles too. */
  imageVersions?: { group: boolean; showOriginal: boolean; showRefined: boolean; showFaceSteps: boolean };
  /** Simple shows the everyday Create controls; Advanced shows every tool. */
  createMode?: 'simple' | 'advanced';
  /** Prompts kept beside the prompt box in Create. */
  savedPrompts?: { id: string; text: string }[];
  /** Reusable sets of tags that drop into the prompt at the cursor. */
  promptSnippets?: { id: string; name: string; text: string }[];
  /** Show the Create prompt as draggable pieces instead of plain text. */
  promptPieces?: boolean;
  /** Which side of Create the Tune panel sits on. */
  tuneSide?: 'left' | 'right';
}
export interface AppPaths {
  root: string;
  runtime: string;
  backend: string;
  python: string;
  models: string;
  outputs: string;
  inputs: string;
  temp: string;
  user: string;
  cache: string;
  logs: string;
  database: string;
}
export interface HardwareInfo {
  os: string;
  arch: string;
  ramBytes: number;
  gpuName?: string;
  vramMiB?: number;
  driver?: string;
}
export interface SageAttentionStatus {
  state: 'checking' | 'unsupported' | 'unavailable' | 'missing' | 'installing' | 'installed' | 'error';
  message: string;
}
export interface BackendStatus {
  state: 'not-installed' | 'installing' | 'stopped' | 'starting' | 'ready' | 'error';
  message: string;
  url?: string;
  version?: string;
  installProgress?: number;
  setupDownload?: { filename: string; receivedBytes: number; totalBytes?: number; phase: 'downloading' | 'verifying' };
  logTail: string[];
}
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface QueueJobBase {
  queueState?: SubmittedJobQueueState;
  id: string;
  createdAt: string;
  updatedAt: string;
  actualSeed: string;
  status: JobStatus;
  promptId?: string;
  progress: number;
  progressMax: number;
  currentNode?: string;
  phase?: string;
  error?: string;
  outputIds: string[];
  previewUrl?: string;
}
export interface GenerationJob extends QueueJobBase {
  kind?: 'image';
  draft: GenerationDraft;
  autoFaceFinished?: boolean;
  autoFaceResults?: Record<string, { state: 'queued' | 'skipped' | 'failed'; jobId?: string; message?: string }>;
}
export interface VideoJob extends QueueJobBase {
  kind: 'video';
  video: VideoDraft;
  frames: number;
  durationSeconds: number;
  finalization?: 'pending' | 'failed';
}
export type StudioJob = GenerationJob | VideoJob;
export function isImageJob(job: StudioJob): job is GenerationJob {
  return job.kind !== 'video';
}
export function isVideoJob(job: StudioJob): job is VideoJob {
  return job.kind === 'video';
}
/**
 * A saved picture as the library and the window hold it. The engine graphs it was made with stay on
 * disk (see StoredGenerationRecord): nothing shows them, and they are most of a record's size.
 */
export interface GenerationRecord {
  faceDetailer?: FaceDetailerRecipe;
  facePass?: { index: number; faceId: string; seed: string; parentRecordId?: string; parentOutputNodeId?: string };
  ipAdapter?: IPAdapterPlan;
  ipAdapterSource?: SourceImageAsset;
  regionalPrompts?: RegionalPromptPlan;
  qwenEdit?: Omit<QwenEditRecord, 'plan'> & { plan: Omit<QwenEditRecord['plan'], 'workflow'> };
  imageModel?: import('./image-models').ImageModelBundle;
  cropInpaint?: CropInpaintPlan;
  /** Inpaint studio crop and working size. */
  inpaintStudio?: import('./inpaint-studio').InpaintStudioPlan;
  runtimeIdentity?: RuntimeIdentitySnapshot;
  controlNet?: { plan: Omit<ControlNetPlan, 'workflow'>; map?: RetainedControlMap };
  dynamicPromptRecipe?: DynamicPromptRecipe;
  advancedImage?: Omit<AdvancedImagePlan, 'workflow'>;
  outputRole?: 'base' | 'face-pass' | 'final';
  outputNodeId?: string;
  outputBatchIndex?: number;
  baseRecordId?: string;
  imageInput?: { source: SourceImageAsset; mask?: SourceMaskAsset };
  id: string;
  jobId: string;
  createdAt: string;
  filename: string;
  imageUrl: string;
  draft: GenerationDraft;
  actualSeed: string;
  resolvedPrompt: string;
  width: number;
  height: number;
  checkpoint?: ModelAsset;
  loras: Array<ModelAsset & { weight: number; clipWeight: number }>;
  workflowVersion: string;
  backendVersion: string;
  appVersion: string;
  durationMs: number;
}
/** The whole saved record, engine graphs included. Anything that saves a record needs this one. */
export interface StoredGenerationRecord extends GenerationRecord {
  workflow: ComfyWorkflow;
  qwenEdit?: QwenEditRecord;
  controlNet?: { plan: ControlNetPlan; map?: RetainedControlMap };
  advancedImage?: AdvancedImagePlan;
}
export interface DownloadStatus {
  id: string;
  name: string;
  /** Main-owned managed destination; absent on older or non-model transfers. */
  modelKind?: ModelKind;
  destinationDirectory?: string;
  state: 'downloading' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  receivedBytes: number;
  totalBytes: number;
  error?: string;
}
export interface ModelDownloadRequest {
  url: string;
  filename: string;
  kind: ModelKind;
  family: LoraFamily;
  sha256?: string;
  triggers?: string[];
  sourceUrl?: string;
  licenseUrl?: string;
  provenance?: ModelProvenance;
  civitai?: CivitaiProvenance;
}
/**
 * What an action hands back: everything except the image library and the job list. Those can be
 * tens of megabytes, so they only arrive with the first snapshot and then as pushed changes.
 */
export type ActionSnapshot = Omit<AppSnapshot, 'history' | 'jobs'>;
export interface AppSnapshot {
  setupActivity?: import('./setup-activity').SetupActivity[];
  appUpdates?: AppUpdateStatus;
  telegram?: import('./telegram-types').TelegramStatus;
  phone?: import('./phone-types').PhoneStatus;
  dismissedActivity?: { queue: string[]; notifications: string[] };
  /** Finished jobs whose pictures were all deleted; the queue leaves them out. */
  hiddenJobIds?: string[];
  notifications?: Array<{
    id: string;
    title: string;
    body: string;
    at: string;
    preference: 'notifyGeneration' | 'notifyError' | 'notifyDownload';
  }>;
  video: VideoAvailability;
  backendActivity: BackendActivitySnapshot;
  hardwareProfiles: HardwareProfilesStatus;
  faceDetailer: FaceDetailerStatus;
  runtimeUpdates: RuntimeUpdateStatus;
  ipAdapter: IPAdapterStatus;
  qwenEdit: QwenEditAssetsStatus;
  imageModels: import('./image-models').ImageModelsStatus;
  modelLocations: ModelLocationsSnapshot;
  collections: CollectionSnapshot;
  controlNet: ControlNetStatus;
  wildcards: WildcardSnapshot;
  upscaler: UpscalerStatus;
  sageAttention: SageAttentionStatus;
  segmentation: SegmentationStatus;
  sourceImages: SourceImageInventory;
  assistant: AssistantStatus;
  backend: BackendStatus;
  models: ModelAsset[];
  history: GenerationRecord[];
  previewSelectedRecordId: string | null;
  jobs: StudioJob[];
  settings: AppSettings;
  draft: GenerationDraft;
  presets: Preset[];
  paths: AppPaths;
  hardware: HardwareInfo;
  downloads: DownloadStatus[];
}
export type ComfyInput = string | number | boolean | [string, number];
export type ComfyWorkflow = Record<
  string,
  { class_type: string; inputs: Record<string, ComfyInput>; _meta?: { title: string } }
>;
export interface LatentAPI {
  saveAppUpdateSettings(settings: Partial<AppUpdateSettings>): Promise<void>;
  checkAppUpdates(): Promise<void>;
  downloadAppUpdate(): Promise<void>;
  installAppUpdate(): Promise<void>;
  cancelAppUpdate(): Promise<void>;
  getSetupPreflight(capability: import('./setup').SetupCapability): Promise<import('./setup').SetupPreflight>;
  runGuidedSetup(capability: import('./setup').SetupCapability): Promise<void>;
  getModelTransferRecovery(): Promise<ModelTransferRecovery>;
  retryModelTransfer(request: ModelTransferRetryRequest): Promise<void>;
  cancelModelTransfer(id: string): Promise<void>;
  getVideoConversation(): Promise<VideoConversation | null>;
  saveVideoConversation(value: VideoConversation): Promise<void>;
  getShotBoard(): Promise<import('./shot-board').ShotBoard>;
  saveShotBoard(value: import('./shot-board').ShotBoard): Promise<void>;
  getVideoPlaybackFixture(): Promise<VideoHistoryRecord>;
  trashVideo(id: string): Promise<void>;
  getVideoHistory(): Promise<{ records: VideoHistoryRecord[]; warnings: string[] }>;
  restoreVideoParameters(id: string): Promise<VideoDraft>;
  setupVideoAssets(profile: VideoDraft['profile']): Promise<VideoAssetBundle>;
  verifyVideoAssets(profile: VideoDraft['profile']): Promise<VideoAssetBundle>;
  cancelVideoAssetSetup(): Promise<void>;
  installVideoExtra(id: import('./video-extras').VideoExtraId): Promise<void>;
  cancelVideoExtra(): Promise<void>;
  revealVideo(id: string): Promise<void>;
  openVideoLicense(): Promise<void>;
  getStorageOverview(): Promise<StorageOverviewSnapshot>;
  getModelDownloadStorage(): Promise<DownloadStorageSnapshot>;
  getPackageStorage(packageId: string): Promise<PackageStorageSnapshot>;
  revealStorageDestination(id: string): Promise<void>;
  refreshHardwareProfiles(): Promise<HardwareProfilesStatus>;
  recommendHardwareProfiles(draft: GenerationDraft): Promise<HardwareRecommendationReport>;
  applyHardwareProfile(request: {
    reportId: string;
    profileId: string;
    draft: GenerationDraft;
  }): Promise<HardwareProfileApplication>;
  applyHardwareBackendRecommendation(reportId: string): Promise<ActionSnapshot>;
  getJobMemoryAdvice(jobId: string): Promise<HardwareOomAdvice>;
  setupFaceDetailer(repair?: boolean): Promise<void>;
  cancelFaceDetailerSetup(): Promise<void>;
  detectFaces(request: FaceDetectionRequest): Promise<FaceDetectionReceipt>;
  cancelFaceDetection(): Promise<void>;
  getFaceDetection(id: string): Promise<FaceDetectionReceipt>;
  getRuntimeUpdateStatus(): Promise<RuntimeUpdateStatus>;
  saveRuntimeUpdateSettings(settings: Partial<RuntimeUpdateSettings>): Promise<void>;
  checkRuntimeUpdates(): Promise<void>;
  prepareRuntimeEnvironmentRepair(): Promise<void>;
  stageRuntimeUpdate(kind: 'update' | 'refresh'): Promise<void>;
  activateRuntimeUpdate(): Promise<void>;
  rollbackRuntimeUpdate(): Promise<void>;
  recoverRuntimeUpdate(): Promise<void>;
  cancelRuntimeUpdate(): Promise<void>;
  getIPAdapterStatus(): Promise<IPAdapterStatus>;
  /** Downloads the style tools if needed, then restarts the engine by itself to load them. */
  setupIPAdapter(repair?: boolean): Promise<void>;
  /** Downloads the extra files for Character mode (5.1 GB). */
  setupIPAdapterCharacter(): Promise<void>;
  cancelIPAdapterSetup(): Promise<void>;
  getQwenConversation(): Promise<QwenConversationStore | null>;
  saveQwenConversation(value: QwenConversationStore): Promise<void>;
  setupQwenEdit(profile: QwenEditProfile, repair?: boolean): Promise<void>;
  cancelQwenEditSetup(): Promise<void>;
  setupImageModel(id: import('./image-models').ImageModelId): Promise<void>;
  cancelImageModelSetup(): Promise<void>;
  openImageModelPage(id: import('./image-models').ImageModelId, page: 'source' | 'license'): Promise<void>;
  enqueueQwenEdit(request: QwenEditJobRequest): Promise<GenerationJob>;
  chooseExternalModelRoot(kind: ModelKind): Promise<ModelLocationsSnapshot | null>;
  unregisterExternalModelRoot(rootId: string): Promise<ModelLocationsSnapshot>;
  createModelFolder(request: CreateModelFolderRequest): Promise<ModelLocationsSnapshot>;
  moveModel(request: MoveModelRequest): Promise<ModelLocationsSnapshot>;
  recoverModelLocations(): Promise<ModelLocationsSnapshot>;
  createCollection(kind: CollectionKind, name: string): Promise<CollectionSnapshot>;
  renameCollection(id: string, name: string): Promise<CollectionSnapshot>;
  removeCollection(id: string): Promise<CollectionSnapshot>;
  addCollectionMembers(id: string, memberIds: string[]): Promise<CollectionSnapshot>;
  removeCollectionMembers(id: string, memberIds: string[]): Promise<CollectionSnapshot>;
  setupControlNet(repair?: boolean): Promise<void>;
  cancelControlNet(): Promise<void>;
  saveWildcards(entries: Record<string, string[]>): Promise<WildcardSnapshot>;
  /** Opens a picker; null when cancelled. */
  importWildcards(folder: boolean): Promise<{ lists: Record<string, string[]>; skipped: string[] } | null>;
  /** Saves each list as a .txt file in a folder the person picks; null when cancelled. */
  exportWildcards(entries: Record<string, string[]>): Promise<{ folder: string; files: number } | null>;
  setupUpscaler(repair?: boolean): Promise<void>;
  cancelUpscaler(): Promise<void>;
  fetchModelCivitaiMetadata(modelId: string): Promise<ActionSnapshot>;
  civitaiSearch(request: CivitaiSearchRequest): Promise<CivitaiReadResult<CivitaiSearchPage>>;
  civitaiDetail(modelId: number): Promise<CivitaiReadResult<CivitaiModel>>;
  civitaiDownload(request: CivitaiDownloadRequest): Promise<ModelAsset>;
  civitaiFindByHash(sha256: string): Promise<CivitaiHashMatch | null>;
  cancelCivitai(): Promise<void>;
  getCivitaiSettings(): Promise<CivitaiSettings>;
  setCivitaiKey(value: string | null): Promise<void>;
  saveTelegramSettings(settings: Partial<import('./telegram-types').TelegramSettings>): Promise<void>;
  setTelegramToken(value: string | null): Promise<void>;
  savePhoneSettings(settings: Partial<import('./phone-types').PhoneSettings>): Promise<void>;
  newPhoneCode(): Promise<void>;
  forgetPhones(): Promise<void>;
  openCivitaiModel(modelId: number, versionId?: number): Promise<void>;
  /** Shows a checkpoint or LoRA file in Explorer. */
  revealModel(modelId: string): Promise<void>;
  setupSegmentation(repair?: boolean): Promise<void>;
  startSegmentation(): Promise<void>;
  stopSegmentation(): Promise<void>;
  suggestMask(request: SegmentationRequest): Promise<SegmentationSuggestion>;
  cancelSegmentation(): Promise<void>;
  importSourceImage(): Promise<SourceImageAsset | null>;
  useOutputAsSource(id: string): Promise<SourceImageAsset>;
  importDroppedImage(bytes: Uint8Array, name: string): Promise<SourceImageAsset>;
  importLiveSketch(bytes: Uint8Array): Promise<SourceImageAsset>;
  discardLiveSketches(ids: string[]): Promise<number>;
  keepSource(id: string): Promise<SourceImageAsset>;
  forgetSources(ids: string[] | null): Promise<number>;
  saveSourceMask(sourceId: string, pngBytes: Uint8Array, options?: SourceMaskSaveOptions): Promise<SourceMaskAsset>;
  assistantSuggest(request: AssistantRequest): Promise<AssistantReply>;
  assistantCancel(): Promise<void>;
  assistantSaveSettings(patch: Partial<AssistantSettings>): Promise<AssistantStatus>;
  assistantSetKey(provider: CloudProviderId, key: string | null): Promise<void>;
  assistantListModels(provider: CloudProviderId): Promise<AssistantModelOption[]>;
  assistantInstallLocal(model?: LocalAssistantModelId): Promise<void>;
  assistantCancelInstall(): Promise<void>;
  assistantRemoveLocal(model: LocalAssistantModelId): Promise<void>;
  assistantStopLocal(): Promise<void>;
  getAssistantConversation(target: 'image' | 'video'): Promise<AssistantConversation | null>;
  saveAssistantConversation(conversation: AssistantConversation, target: 'image' | 'video'): Promise<void>;
  copyText(text: string): Promise<void>;
  dismissActivity(scope: 'queue' | 'notifications', keys: string[] | null): Promise<ActionSnapshot>;
  getSnapshot(): Promise<AppSnapshot>;
  changeStorageLocation(kind: 'models' | 'outputs'): Promise<void>;
  saveDraft(draft: GenerationDraft): Promise<void>;
  savePreviewSelection(recordId: string | null): Promise<void>;
  updateSettings(settings: Partial<AppSettings>): Promise<ActionSnapshot>;
  setupBackend(): Promise<void>;
  startBackend(): Promise<void>;
  stopBackend(): Promise<void>;
  checkSageAttention(): Promise<SageAttentionStatus>;
  installSageAttention(): Promise<void>;
  installSolAttention(): Promise<void>;
  openComfyUI(): Promise<void>;
  refreshModels(): Promise<ActionSnapshot>;
  importModels(kind: ModelKind): Promise<ActionSnapshot>;
  deleteModel(request: { modelId: string; expectedSha256: string }): Promise<ActionSnapshot>;
  /** Moves several models to the Recycle Bin at once; says which ones went and which didn't. */
  deleteModels(
    requests: { modelId: string; expectedSha256: string }[],
  ): Promise<ActionSnapshot & { deletedModelIds: string[]; modelDeleteErrors: { modelId: string; message: string }[] }>;
  updateModel(id: string, changes: { family?: LoraFamily | 'unknown'; triggers?: string[] }): Promise<ActionSnapshot>;
  downloadModel(request: ModelDownloadRequest): Promise<void>;
  cancelDownload(id: string): Promise<void>;
  queueGeneration(draft: GenerationDraft): Promise<GenerationJob>;
  cancelJob(id: string): Promise<void>;
  retryJob(id: string): Promise<StudioJob>;
  queueVideo(draft: VideoDraft): Promise<VideoJob>;
  retryVideoSave(id: string): Promise<void>;
  reorderJobs(ids: string[]): Promise<void>;
  savePreset(preset: Preset): Promise<ActionSnapshot>;
  deletePreset(id: string): Promise<ActionSnapshot>;
  copyOutput(id: string): Promise<void>;
  /** Puts the image file itself on the clipboard, so it pastes as a file (Windows). */
  copyOutputFile(id: string): Promise<void>;
  revealOutput(id: string): Promise<void>;
  /** Asks where, then saves a copy of the picture there. False when the dialog was closed. */
  exportOutput(id: string): Promise<boolean>;
  openOutput(id: string): Promise<void>;
  /** Moves saved images to the Recycle Bin; restoring them there brings them back. */
  /** Hides the pictures now and moves them to the Recycle Bin a few seconds later. */
  trashOutputs(ids: string[]): Promise<{ undoId: string }>;
  /** Brings pictures back while they're still waiting; false when it's too late. */
  undoTrashOutputs(undoId: string): Promise<boolean>;
  /** Receives the top-level snapshot fields that changed since the last delivery. */
  onSnapshot(listener: (changes: SnapshotChanges) => void): () => void;
  onBeforeClose(listener: () => Promise<void>): () => void;
  onCloseCancelled(listener: () => void): () => void;
}
declare global {
  interface Window {
    latent: LatentAPI;
  }
}
