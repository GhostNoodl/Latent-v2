import { ModelFolders, MODEL_DRAG_TYPE } from './ModelFolders';
import { LocalModelMetadata } from './LocalModelMetadata';
import { ModelMenu } from './ModelMenu';
import { ModelArtwork, modelDisplayName } from './ModelPicker';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Boxes, ExternalLink, FileInput, Pencil, RefreshCw, Save, Search, Trash2, X } from 'lucide-react';
import type { ActionSnapshot, AppSnapshot, ModelAsset, ModelKind } from '../shared/types';
import type { CollectionActions, CollectionSnapshot } from '../shared/collections-types';
import { skippedModelsMessage } from '../shared/model-locations';
import { Busy, ConfirmDialog, Field, Modal, Notice, bytes, type RunAction } from './ui';
import { ModelLocationsUI } from './ModelLocationsUI';
import { CollectionMembershipButton } from './Collections';

// Keep effect ownership stable even if the context bridge returns a new proxy on access.

export function Models({
  snapshot,
  receive,
  run,
  busy,
  onUse,
  collections,
  collectionActions,
  onCollectionChange,
}: {
  snapshot: AppSnapshot;
  receive: (snapshot: AppSnapshot | ActionSnapshot) => void;
  run: RunAction;
  busy: Record<string, boolean>;
  onUse: (model: ModelAsset) => void;
  collections?: CollectionSnapshot;
  collectionActions?: CollectionActions;
  onCollectionChange?: (snapshot: CollectionSnapshot) => void;
}) {
  const [contextModel, setContextModel] = useState<ModelAsset>();
  const [menu, setMenu] = useState<{ model: ModelAsset; x: number; y: number }>();
  const [folderPending, setFolderPending] = useState(false);
  const [folderError, setFolderError] = useState('');
  const folderActive = useRef(false);
  const [kind, setKind] = useState<ModelKind>('checkpoint');
  const [query, setQuery] = useState('');
  const [collectionId, setCollectionId] = useState<string>();
  const [editing, setEditing] = useState<ModelAsset>();
  const [editedFamily, setEditedFamily] = useState<ModelAsset['family']>('unknown');
  const [editedTriggers, setEditedTriggers] = useState('');
  const [metadataSaving, setMetadataSaving] = useState(false);
  /** Cards picked with Ctrl or Shift click, to delete several at once. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const pickAnchor = useRef<string | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState<ModelAsset[]>();
  /** Models on their way to the Recycle Bin: hidden right away. */
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(() => new Set());
  const editorRevision = useRef(0),
    savingMetadata = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      editorRevision.current++;
    };
  }, []);
  const search = query.toLowerCase();
  const collection = collections?.collections.find(item => item.kind === 'model' && item.id === collectionId);
  const members = collection ? new Set(collection.memberIds) : undefined;
  const models = snapshot.models.filter(
    model =>
      !deleting.has(model.id) &&
      (!members || members.has(model.id)) &&
      model.kind === kind &&
      `${modelDisplayName(model, snapshot.settings.civitaiDisplayMetadata !== false)} ${model.name} ${model.filename} ${model.family} ${model.triggers.join(' ')}`
        .toLowerCase()
        .includes(search),
  );
  const folders = (collections?.collections ?? [])
    .filter(item => item.kind === 'model')
    .sort((a, b) => a.name.localeCompare(b.name));
  useEffect(() => {
    if (collectionId && !collections?.collections.some(item => item.id === collectionId)) setCollectionId(undefined);
  }, [collectionId, collections]);
  async function folderMutation(task: () => Promise<void>): Promise<boolean> {
    if (folderActive.current || !collectionActions || !onCollectionChange) return false;
    folderActive.current = true;
    setFolderPending(true);
    setFolderError('');
    try {
      await task();
      return true;
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      folderActive.current = false;
      setFolderPending(false);
    }
  }
  async function moveToFolder(modelId: string, destination: string) {
    if (
      !snapshot.models.some(model => model.id === modelId) ||
      !folders.some(folder => folder.id === destination) ||
      destination === collectionId
    )
      return;
    const source = collectionId;
    await folderMutation(async () => {
      // Add first: if removing the old membership fails, the model remains in both folders.
      onCollectionChange!(await collectionActions!.addMembers(destination, [modelId]));
      if (source) onCollectionChange!(await collectionActions!.removeMembers(source, [modelId]));
    });
  }
  const deletable = (model: ModelAsset) => !model.id.startsWith('external:') && Boolean(model.sha256);
  const pickedModels = models.filter(model => picked.has(model.id));
  /** Ctrl-click toggles one card, Shift-click picks the run from the last one. False for a plain click. */
  function pickClick(model: ModelAsset, event: React.MouseEvent) {
    if ((event.target as HTMLElement).closest('button,input,select,summary,a,details')) return false;
    if (event.shiftKey && pickAnchor.current && models.some(item => item.id === pickAnchor.current)) {
      const from = models.findIndex(item => item.id === pickAnchor.current);
      const to = models.findIndex(item => item.id === model.id);
      const span = models.slice(Math.min(from, to), Math.max(from, to) + 1).filter(deletable);
      setPicked(current => new Set([...current, ...span.map(item => item.id)]));
      return true;
    }
    if (event.ctrlKey || event.metaKey) {
      pickAnchor.current = model.id;
      if (!deletable(model)) return true;
      setPicked(current => {
        const next = new Set(current);
        if (!next.delete(model.id)) next.add(model.id);
        return next;
      });
      return true;
    }
    pickAnchor.current = model.id;
    return false;
  }
  function deleteModels(list: ModelAsset[]) {
    const targets = list.filter(deletable);
    if (!targets.length) return;
    const ids = targets.map(model => model.id);
    setDeleting(current => new Set([...current, ...ids]));
    setPicked(current => new Set([...current].filter(id => !ids.includes(id))));
    void run(
      `delete-models-${ids[0]}`,
      async () => {
        try {
          const result = await window.latent.deleteModels(
            targets.map(model => ({ modelId: model.id, expectedSha256: model.sha256! })),
          );
          if (mounted.current) receive(result);
          if (result.modelDeleteErrors.length) {
            const first = result.modelDeleteErrors[0];
            const name = targets.find(model => model.id === first.modelId)?.name ?? 'A model';
            throw new Error(
              result.modelDeleteErrors.length === 1
                ? `${name} wasn't deleted. ${first.message}`
                : `${result.modelDeleteErrors.length} models weren't deleted. ${first.message}`,
            );
          }
        } finally {
          if (mounted.current) setDeleting(current => new Set([...current].filter(id => !ids.includes(id))));
        }
      },
      targets.length === 1 ? `${targets[0].name} deleted.` : `${targets.length} models deleted.`,
    );
  }
  const familyName = (family: ModelAsset['family']) =>
    family === 'unknown'
      ? 'Family not tagged'
      : family === 'sdxl'
        ? 'SDXL'
        : family === 'qwen21'
          ? 'Qwen Image 2.1'
          : 'Illustrious';
  function edit(model: ModelAsset) {
    editorRevision.current++;
    setEditing(model);
    setEditedFamily(model.family);
    setEditedTriggers(model.triggers.join(', '));
  }
  function closeEditor() {
    editorRevision.current++;
    setEditing(undefined);
  }
  async function saveMetadata() {
    if (!editing || savingMetadata.current || busy['edit-model']) return;
    const revision = editorRevision.current,
      modelId = editing.id;
    const patch = {
      family: editedFamily,
      triggers: editedTriggers
        .split(',')
        .map(value => value.trim())
        .filter(Boolean),
    };
    savingMetadata.current = true;
    setMetadataSaving(true);
    try {
      await run(
        'edit-model',
        async () => {
          const result = await window.latent.updateModel(modelId, patch);
          if (!mounted.current) return;
          receive(result);
          // The saved snapshot belongs in the library; only its unchanged editor may close.
          if (editorRevision.current === revision) closeEditor();
        },
        'Model details saved.',
      );
    } finally {
      savingMetadata.current = false;
      if (mounted.current) setMetadataSaving(false);
    }
  }

  const skippedModels = skippedModelsMessage(snapshot.modelLocations?.skippedFiles, 10);
  return (
    <div className="page-content models-content">
      <div className="models-toolbar">
        <div className="family">
          <button aria-pressed={kind === 'checkpoint'} onClick={() => setKind('checkpoint')}>
            Checkpoints
          </button>
          <button aria-pressed={kind === 'lora'} onClick={() => setKind('lora')}>
            LoRAs
          </button>
        </div>
        <div className="button-row">
          <ModelLocationsUI
            snapshot={snapshot.modelLocations}
            models={snapshot.models}
            actions={{
              createFolder: window.latent.createModelFolder,
              moveModel: window.latent.moveModel,
              recover: window.latent.recoverModelLocations,
              chooseExternalRoot: window.latent.chooseExternalModelRoot,
              unregisterExternalRoot: window.latent.unregisterExternalModelRoot,
            }}
            onChange={() => {
              void run('refresh-locations', async () => receive(await window.latent.getSnapshot()));
            }}
          />

          <button
            disabled={busy['refresh-models']}
            onClick={() =>
              void run(
                'refresh-models',
                async () => receive(await window.latent.refreshModels()),
                'Model library refreshed.',
              )
            }
          >
            <RefreshCw size={15} />
            Refresh
          </button>

          <button
            className="primary"
            disabled={busy.import}
            onClick={() => void run('import', async () => receive(await window.latent.importModels(kind)))}
          >
            <Busy active={busy.import} />
            {!busy.import && <FileInput size={16} />}Import {kind === 'checkpoint' ? 'checkpoint' : 'LoRA'}
          </button>
        </div>
      </div>
      <Notice>
        Your models stay in this studio. Import a copy, browse Discover, or add files to{' '}
        <span className="inline-path">{snapshot.paths.models}</span> and refresh. Ctrl or Shift click cards to pick
        several.
      </Notice>
      <label className="search-field">
        <Search size={17} />
        <input
          aria-label="Search models"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder={`Find a ${kind === 'checkpoint' ? 'checkpoint' : 'LoRA'}…`}
        />
      </label>

      {skippedModels && <Notice error>{skippedModels}</Notice>}
      {folderError && <Notice error>{folderError}</Notice>}
      <div className="model-folder-layout">
        {collections && collectionActions && onCollectionChange && (
          <ModelFolders
            error={folderError}
            folders={folders}
            selectedId={collectionId}
            pending={folderPending}
            total={snapshot.models.filter(model => model.kind === kind).length}
            count={id =>
              snapshot.models.filter(
                model => model.kind === kind && folders.find(folder => folder.id === id)?.memberIds.includes(model.id),
              ).length
            }
            onSelect={setCollectionId}
            onCreate={name =>
              folderMutation(async () => {
                const result = await collectionActions.create('model', name);
                onCollectionChange(result);
                setCollectionId(
                  result.collections.find(
                    folder => folder.kind === 'model' && !collections.collections.some(old => old.id === folder.id),
                  )?.id,
                );
              })
            }
            onRename={(id, name) =>
              folderMutation(async () => onCollectionChange(await collectionActions.rename(id, name)))
            }
            onRemove={id =>
              folderMutation(async () => {
                onCollectionChange(await collectionActions.remove(id));
                if (collectionId === id) setCollectionId(undefined);
              })
            }
            onDropModel={(modelId, id) => {
              void moveToFolder(modelId, id);
            }}
          />
        )}
        <div className="model-folder-content">
          <div className="section-heading" style={{ marginBottom: 14 }}>
            <h2>{collection ? collection.name : 'In your studio'}</h2>
            <span className="muted small">
              {models.length} {kind === 'checkpoint' ? 'checkpoints' : 'LoRAs'}
            </span>
          </div>
          {pickedModels.length > 0 && (
            <div className="history-picked" role="toolbar" aria-label="Picked models">
              <span>
                {pickedModels.length} picked · {bytes(pickedModels.reduce((sum, model) => sum + model.bytes, 0))}
              </span>
              <button type="button" className="danger-button" onClick={() => setConfirmDelete(pickedModels)}>
                <Trash2 size={14} /> Delete
              </button>
              <button type="button" className="text-button" onClick={() => setPicked(new Set())}>
                <X size={13} /> Clear
              </button>
            </div>
          )}
          {deleting.size > 0 && (
            <p className="muted small" role="status">
              <Busy active /> Deleting {deleting.size === 1 ? 'a model' : `${deleting.size} models`}…
            </p>
          )}
          {models.length ? (
            <div className="model-grid">
              {models.map(model => (
                <article
                  className={`model-card ${picked.has(model.id) ? 'picked' : ''}`}
                  key={model.id}
                  aria-selected={picked.size ? picked.has(model.id) : undefined}
                  onClick={event => {
                    if (pickClick(model, event)) event.preventDefault();
                    else if (
                      picked.size &&
                      !(event.target as HTMLElement).closest('button,input,select,summary,a,details')
                    )
                      setPicked(new Set());
                  }}
                  draggable={Boolean(collectionActions) && !folderPending}
                  onDragStart={event => {
                    if ((event.target as HTMLElement).closest('button,input,select,summary,a')) {
                      event.preventDefault();
                      return;
                    }
                    event.dataTransfer.setData(MODEL_DRAG_TYPE, model.id);
                    event.dataTransfer.effectAllowed = 'move';
                  }}
                  tabIndex={0}
                  onContextMenu={event => {
                    if ((event.target as HTMLElement).closest('input,select,textarea')) return;
                    event.preventDefault();
                    setMenu({ model, x: event.clientX, y: event.clientY });
                  }}
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setMenu({ model, x: rect.left + 12, y: rect.top + 12 });
                    }
                    if (event.key === 'Delete') {
                      event.preventDefault();
                      const list = picked.size ? pickedModels : [model];
                      if (list.some(deletable)) setConfirmDelete(list.filter(deletable));
                    }
                    if (event.key === 'Escape' && picked.size) {
                      event.preventDefault();
                      setPicked(new Set());
                    }
                  }}
                >
                  <ModelArtwork
                    model={model}
                    showCivitai={snapshot.settings.civitaiDisplayMetadata !== false}
                    history={snapshot.history}
                  />
                  <div className="model-description">
                    <h3>{modelDisplayName(model, snapshot.settings.civitaiDisplayMetadata !== false)}</h3>
                    {snapshot.settings.civitaiDisplayMetadata !== false && model.civitai && (
                      <p className="muted small">
                        {model.civitai.versionName}
                        {model.civitai.creator && ` · by ${model.civitai.creator}`}
                      </p>
                    )}
                    <div className="model-badges">
                      <span className="badge">{familyName(model.family)}</span>
                      <span>{bytes(model.bytes)}</span>
                      {model.status === 'missing' && <span className="inline-error">File missing</span>}
                    </div>
                    {model.triggers.length > 0 && (
                      <p className="trigger-preview">Trigger words: {model.triggers.join(', ')}</p>
                    )}
                    <details className="model-management">
                      <summary>Manage</summary>
                      <p className="model-filename">{model.filename}</p>
                      {collectionActions && (
                        <div className="model-folder-actions">
                          <select
                            aria-label={`Move ${model.name} to folder`}
                            value=""
                            disabled={folderPending || !folders.some(folder => folder.id !== collectionId)}
                            onChange={event => {
                              void moveToFolder(model.id, event.target.value);
                            }}
                          >
                            <option value="">{collectionId ? 'Move to folder…' : 'Add to folder…'}</option>
                            {folders
                              .filter(folder => folder.id !== collectionId)
                              .map(folder => (
                                <option key={folder.id} value={folder.id}>
                                  {folder.name}
                                </option>
                              ))}
                          </select>
                          {collectionId && (
                            <button
                              type="button"
                              disabled={folderPending}
                              aria-label={`Remove ${model.name} from folder`}
                              onClick={() => {
                                void folderMutation(async () =>
                                  onCollectionChange!(await collectionActions.removeMembers(collectionId, [model.id])),
                                );
                              }}
                            >
                              Remove from folder
                            </button>
                          )}
                        </div>
                      )}
                      <button className="text-button" onClick={() => setContextModel(model)}>
                        Details / manage file
                      </button>
                      <button className="text-button" onClick={() => edit(model)}>
                        <Pencil size={12} />
                        Edit family / triggers
                      </button>
                      {collections && collectionActions && onCollectionChange && (
                        <CollectionMembershipButton
                          snapshot={collections}
                          kind="model"
                          memberId={model.id}
                          memberLabel={model.name}
                          actions={collectionActions}
                          onChange={onCollectionChange}
                        />
                      )}
                      {model.sourceUrl && (
                        <div className="button-row">
                          <a className="text-button" href={model.sourceUrl} target="_blank" rel="noreferrer">
                            Model source <ExternalLink size={11} />
                          </a>
                          {model.licenseUrl && (
                            <a className="text-button" href={model.licenseUrl} target="_blank" rel="noreferrer">
                              License <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                      )}
                    </details>
                  </div>
                  <button disabled={model.status !== 'ready'} onClick={() => onUse(model)}>
                    Use
                    <ArrowRight size={15} />
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <div className="page-empty">
              <span className="seed-mark">
                <Boxes size={28} />
              </span>
              <h2>
                {query || collection
                  ? 'No installed matches'
                  : `No ${kind === 'checkpoint' ? 'checkpoints' : 'LoRAs'} installed yet`}
              </h2>
              <p>
                {collection
                  ? 'No models match this collection, type, and search. Try the other model type or choose All models.'
                  : query
                    ? 'Try another model name or clear your search.'
                    : 'Import a model from your computer or find one in Discover.'}
              </p>
              {!query && !collection && (
                <button
                  disabled={busy.import}
                  onClick={() => void run('import', async () => receive(await window.latent.importModels(kind)))}
                >
                  <FileInput size={16} />
                  Import from your computer
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {menu && (
        <ModelMenu
          model={menu.model}
          name={modelDisplayName(menu.model, snapshot.settings.civitaiDisplayMetadata !== false)}
          x={menu.x}
          y={menu.y}
          showCivitai={snapshot.settings.civitaiDisplayMetadata !== false}
          onClose={() => setMenu(undefined)}
          onDetails={() => setContextModel(menu.model)}
          onDelete={() =>
            setConfirmDelete(picked.has(menu.model.id) && pickedModels.length > 1 ? pickedModels : [menu.model])
          }
          run={run}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={
            confirmDelete.length === 1
              ? `Delete ${modelDisplayName(confirmDelete[0], snapshot.settings.civitaiDisplayMetadata !== false)}?`
              : `Delete ${confirmDelete.length} models?`
          }
          confirmLabel="Delete"
          onClose={() => setConfirmDelete(undefined)}
          onConfirm={() => deleteModels(confirmDelete)}
        >
          <p>
            {confirmDelete.every(model => model.status === 'missing')
              ? confirmDelete.length === 1
                ? 'It comes off the list. The file is already gone.'
                : 'They come off the list. The files are already gone.'
              : `${bytes(confirmDelete.reduce((sum, model) => sum + (model.status === 'missing' ? 0 : model.bytes), 0))} goes to the Recycle Bin. Restore it from there if you change your mind.`}
          </p>
        </ConfirmDialog>
      )}
      {contextModel && (
        <LocalModelMetadata model={contextModel} onClose={() => setContextModel(undefined)} onUpdated={receive} />
      )}
      {editing && (
        <Modal title={`Edit ${editing.name}`} onClose={closeEditor}>
          <form
            onSubmit={event => {
              event.preventDefault();
              void saveMetadata();
            }}
          >
            <Field label="Model family" hint="Use the family listed by the model's creator.">
              <select
                autoFocus
                value={editedFamily}
                onChange={event => {
                  editorRevision.current++;
                  setEditedFamily(event.target.value as ModelAsset['family']);
                }}
              >
                <option value="unknown">Not tagged</option>
                <option value="illustrious">Illustrious</option>
                <option value="sdxl">SDXL</option>
                {editing.kind === 'lora' && <option value="qwen21">Qwen Image 2.1 (Edit page)</option>}
              </select>
            </Field>
            {editing.kind === 'lora' && (
              <Field
                label="Trigger words"
                hint="Separate words or phrases with commas. These are added at generation time when automatic triggers are enabled."
              >
                <textarea
                  rows={3}
                  value={editedTriggers}
                  onChange={event => {
                    editorRevision.current++;
                    setEditedTriggers(event.target.value);
                  }}
                />
              </Field>
            )}
            <button className="primary" disabled={metadataSaving || busy['edit-model']}>
              <Busy active={metadataSaving || busy['edit-model']} />
              {!metadataSaving && !busy['edit-model'] && <Save size={15} />}Save details
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
