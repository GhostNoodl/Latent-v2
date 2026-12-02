import { dialog, shell } from 'electron';
import { z } from 'zod';
import { exportWildcardFolder, readWildcardPaths } from '../wildcard-files';
import { modelTransferNeedsAttention } from '../model-transfer-notifications';
import { RecycleFailed } from '../model-locations';
import type { HandlerContext, StudioMethods } from '../main';

const deleteRequest = z.object({ modelId: z.string().min(1).max(500), expectedSha256: z.string() }).strict();
type DeleteRequest = z.infer<typeof deleteRequest>;

/**
 * Deletes models in one go. The engine keeps running; only files it has open are retried once
 * with it paused, so deleting a few LoRAs no longer costs an engine restart.
 */
async function deleteModels(ctx: HandlerContext, requests: DeleteRequest[]) {
  const deleted: string[] = [];
  const errors: { modelId: string; message: string }[] = [];
  const locked: DeleteRequest[] = [];
  const recycle = (filename: string) => shell.trashItem(filename);
  const attempt = async (list: DeleteRequest[], retryLocked: boolean) => {
    for (const request of list) {
      try {
        await ctx.modelLocations.deleteModel(request, recycle);
        deleted.push(request.modelId);
      } catch (error) {
        if (retryLocked && error instanceof RecycleFailed) locked.push(request);
        else errors.push({ modelId: request.modelId, message: ctx.errorMessage(error) });
      }
    }
  };
  await ctx.changeModelFiles(() => attempt(requests, true), { keepEngine: true });
  if (locked.length) await ctx.changeModelFiles(() => attempt(locked, false));
  ctx.broadcast();
  if (requests.length === 1 && errors.length) throw new Error(errors[0].message);
  return { deleted, errors };
}

/** Model library: folders, external roots, collections and Civitai. */
export function libraryHandlers(ctx: HandlerContext) {
  return {
    chooseExternalModelRoot: async input => {
      const kind = z.enum(['checkpoint', 'lora']).parse(input);
      const blocked = ctx.modelChangeBlockedReason();
      if (blocked) throw new Error(blocked);
      const result = await dialog.showOpenDialog(ctx.window!, {
        title: `Use an existing ${kind === 'lora' ? 'LoRA' : 'checkpoint'} folder read-only`,
        properties: ['openDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      await ctx.changeModelFiles(() => ctx.modelLocations.registerExternalRoot(kind, result.filePaths[0]));
      void ctx.civitai.autoMetadata();
      ctx.broadcast();
      return ctx.modelLocations.snapshot();
    },
    unregisterExternalModelRoot: async rootId => {
      await ctx.changeModelFiles(() => ctx.modelLocations.unregisterExternalRoot(ctx.id.parse(rootId)));
      void ctx.civitai.autoMetadata();
      ctx.broadcast();
      return ctx.modelLocations.snapshot();
    },
    createModelFolder: async request => {
      await ctx.changeModelFiles(() => ctx.modelLocations.createFolder(request));
      void ctx.civitai.autoMetadata();
      ctx.broadcast();
      return ctx.modelLocations.snapshot();
    },
    deleteModel: async request => {
      await deleteModels(ctx, [request]);
      return ctx.snapshot();
    },
    deleteModels: async requests => {
      const result = await deleteModels(ctx, z.array(deleteRequest).min(1).max(500).parse(requests));
      return { ...ctx.snapshot(), deletedModelIds: result.deleted, modelDeleteErrors: result.errors };
    },
    moveModel: async request => {
      await ctx.changeModelFiles(() => ctx.modelLocations.moveModel(request));
      void ctx.civitai.autoMetadata();
      ctx.broadcast();
      return ctx.modelLocations.snapshot();
    },
    recoverModelLocations: async () => {
      await ctx.changeModelFiles(() => ctx.modelLocations.recover());
      void ctx.civitai.autoMetadata();
      ctx.broadcast();
      return ctx.modelLocations.snapshot();
    },
    createCollection: async (kind, name) => ctx.collections.create(kind, name),
    renameCollection: async (collectionId, name) => ctx.collections.rename(collectionId, name),
    removeCollection: async collectionId => ctx.collections.remove(collectionId),
    addCollectionMembers: async (collectionId, memberIds) => ctx.collections.addMembers(collectionId, memberIds),
    removeCollectionMembers: async (collectionId, memberIds) => ctx.collections.removeMembers(collectionId, memberIds),
    saveWildcards: entries => ctx.wildcards.save(entries),
    importWildcards: async input => {
      const folder = z.boolean().parse(input);
      const result = await dialog.showOpenDialog(ctx.window!, {
        title: folder ? 'Pick a folder of wildcard files' : 'Pick wildcard files',
        properties: folder ? ['openDirectory'] : ['openFile', 'multiSelections'],
        ...(folder ? {} : { filters: [{ name: 'Wildcard lists', extensions: ['txt', 'yaml', 'yml', 'json'] }] }),
      });
      if (result.canceled || !result.filePaths.length) return null;
      return readWildcardPaths(result.filePaths, folder);
    },
    exportWildcards: async input => {
      const entries = z.record(z.string().max(128), z.array(z.string().max(16_000)).max(100_000)).parse(input);
      const result = await dialog.showOpenDialog(ctx.window!, {
        title: 'Pick a folder to save your wildcard lists in',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return exportWildcardFolder(result.filePaths[0], entries);
    },
    fetchModelCivitaiMetadata: async modelId => {
      await ctx.civitai.fetchLocalMetadata(z.string().max(1000).parse(modelId));
      return ctx.snapshot();
    },
    civitaiSearch: async request => ctx.civitai.search(request),
    civitaiDetail: async modelId => ctx.civitai.detail(modelId),
    civitaiFindByHash: async sha256 => ctx.civitai.findByHash(sha256),
    civitaiDownload: async request => {
      try {
        const asset = await ctx.civitai.download(request);
        ctx.notify('notifyDownload', 'Model ready', asset.name);
        void ctx.civitai.autoMetadata();
        return asset;
      } catch (error) {
        if (modelTransferNeedsAttention(error))
          ctx.notify('notifyError', 'Model download needs attention', ctx.errorMessage(error));
        throw error;
      }
    },
    cancelCivitai: async () => ctx.civitai.cancel(),
    getCivitaiSettings: async () => ctx.civitai.settings(),
    setCivitaiKey: async value => {
      ctx.civitai.setApiKey(value);
    },
    revealModel: async modelId => {
      shell.showItemInFolder(await ctx.modelLocations.modelFile(z.string().min(1).max(1000).parse(modelId)));
    },
    openCivitaiModel: async (modelId, versionId) => {
      const url = new URL(`https://civitai.com/models/${z.number().int().positive().parse(modelId)}`);
      if (versionId !== undefined)
        url.searchParams.set('modelVersionId', String(z.number().int().positive().parse(versionId)));
      await shell.openExternal(url.href);
    },
  } satisfies Partial<StudioMethods>;
}
