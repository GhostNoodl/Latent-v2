import type { ModelKind } from './types';
export interface ModelLocationBinding {
  deletedAt?: string;
  modelId: string;
  kind: ModelKind;
  relativePath: string;
  sha256: string;
  /** Reserved previous paths, including the original legacy model-ID path. */
  aliases: string[];
  createdAt: string;
  updatedAt: string;
}
export interface ModelFolder {
  kind: ModelKind;
  relativePath: string;
}
export interface ExternalModelRoot {
  id: string;
  kind: ModelKind;
  label: string;
  /** An explicitly chosen read-only directory, shown for user review. */
  path: string;
  active: boolean;
  modelCount: number;
  error?: string;
}
/** Main-owned launch configuration; never accept these paths from renderer IPC. */
export interface BackendModelRoot {
  id: string;
  kind: ModelKind;
  path: string;
}
export interface ExternalModelFile {
  id: string;
  rootId: string;
  kind: ModelKind;
  filename: string;
  sha256: string;
  bytes: number;
  status: 'ready' | 'missing';
  header?: Record<string, string>;
}
/** A model file that shares its bytes with another name on disk (a hard link), so Latent leaves it out. */
export interface SkippedModelFile {
  kind: ModelKind;
  filename: string;
  /** The model folder it was found in, as shown to the user. */
  folder: string;
}
export interface ModelLocationsSnapshot {
  schemaVersion: 1;
  folders: ModelFolder[];
  bindings: ModelLocationBinding[];
  recoveryRequired: boolean;
  changeBlockedReason?: string;
  error?: string;
  externalRoots?: ExternalModelRoot[];
  /** Linked files left out of the library. The rest of the library and the engine keep working. */
  skippedFiles?: SkippedModelFile[];
}
export interface CreateModelFolderRequest {
  kind: ModelKind;
  parent: string;
  name: string;
}
export interface MoveModelRequest {
  filename?: string;
  modelId: string;
  destinationFolder: string;
  expectedSha256: string;
}
export interface ModelLocationsActions {
  createFolder(request: CreateModelFolderRequest): Promise<ModelLocationsSnapshot>;
  moveModel(request: MoveModelRequest): Promise<ModelLocationsSnapshot>;
  recover(): Promise<ModelLocationsSnapshot>;
  /** Only kind crosses IPC. Main asks the user to choose a directory. */
  chooseExternalRoot?(kind: ModelKind): Promise<ModelLocationsSnapshot | null>;
  unregisterExternalRoot?(rootId: string): Promise<ModelLocationsSnapshot>;
}
/** Main-owned lookup only; these are not renderer IPC methods. */
export interface ModelLocationLookup {
  scanBindings(): readonly ModelLocationBinding[];
  assertDestinationAvailable(kind: ModelKind, relativePath: string): void | Promise<void>;
  scanExternalModels?(): Promise<ExternalModelFile[]>;
  /** Linked files the scan above left out of the library. */
  skippedModelFiles?(): readonly SkippedModelFile[];
  verifyExternalModels?(modelIds: readonly string[]): Promise<void>;
}
/** Names the skipped files and says what to do about them; undefined when nothing was skipped. */
export function skippedModelsMessage(files: readonly SkippedModelFile[] = [], limit = 3): string | undefined {
  if (!files.length) return undefined;
  const one = files.length === 1;
  const names = files.slice(0, limit).map(file => `${file.filename} (${file.folder})`);
  const more = files.length - names.length;
  return (
    `Skipped ${one ? 'a model file' : `${files.length} model files`} shared with another folder: ` +
    `${names.join(', ')}${more ? ` and ${more} more` : ''}. Your other models still work. ` +
    `To use ${one ? 'it' : 'them'} again, replace ${one ? 'it with a separate copy' : 'each with a separate copy'} and refresh Models.`
  );
}
