import { useState } from 'react';
import { GripVertical, Plus, X } from 'lucide-react';
import type { AppSnapshot, ModelAsset } from '../shared/types';
import { QWEN_LORA_LIMIT } from '../shared/qwen-edit-types';
import type { QwenConversationDraft } from '../shared/qwen-conversation';
import { ModelArtwork, modelDisplayName } from './ModelPicker';
import { WeightBox } from './WeightBox';

export type QwenDraftLora = NonNullable<QwenConversationDraft['loras']>[number];

/** The LoRAs that are switched on and can really be used, in list order. */
export function activeQwenLoras(loras: QwenDraftLora[] | undefined, models: ModelAsset[]) {
  return (loras ?? []).filter(
    lora =>
      !lora.off &&
      models.some(
        model =>
          model.id === lora.modelId && model.kind === 'lora' && model.status === 'ready' && model.family === 'qwen21',
      ),
  );
}

/** The LoRA list for Qwen Image 2.1: same rows as Create (drag to reorder, weight, on or off). */
export function QwenLoras({
  loras,
  snapshot,
  disabled,
  onChange,
  onAdd,
  onInsert,
}: {
  loras: QwenDraftLora[];
  snapshot: AppSnapshot;
  disabled?: boolean;
  onChange(loras: QwenDraftLora[]): void;
  onAdd(): void;
  /** Puts a trigger word into the text box. */
  onInsert(word: string): void;
}) {
  const [drag, setDrag] = useState<number>();
  const showCivitai = snapshot.settings.civitaiDisplayMetadata !== false;
  const update = (index: number, patch: Partial<QwenDraftLora>) =>
    onChange(loras.map((lora, at) => (at === index ? { ...lora, ...patch } : lora)));
  const move = (from: number, to: number) => {
    const next = [...loras];
    next.splice(to, 0, ...next.splice(from, 1));
    onChange(next);
  };
  return (
    <div className="lora-popover ed-lora-list" role="group" aria-label="LoRAs">
      <div className="lora-list-heading">
        <strong>LoRAs</strong>
        <span>
          {loras.length} of {QWEN_LORA_LIMIT}
        </span>
      </div>
      {!loras.length && <p className="ed-lora-empty">None yet. Only LoRAs made for Qwen Image 2.1 work here.</p>}
      {loras.map((lora, index) => {
        const asset = snapshot.models.find(model => model.id === lora.modelId && model.kind === 'lora');
        const usable = asset?.status === 'ready' && asset.family === 'qwen21';
        const name = asset ? modelDisplayName(asset, showCivitai) : 'Missing LoRA';
        return (
          <div
            className="lora-row-group"
            key={lora.modelId}
            data-off={lora.off || !usable || undefined}
            data-drop={(drag !== undefined && drag !== index) || undefined}
            onDragOver={event => {
              if (drag !== undefined) event.preventDefault();
            }}
            onDrop={event => {
              event.preventDefault();
              if (drag !== undefined) move(drag, index);
              setDrag(undefined);
            }}
          >
            <div className="lora-row">
              <button
                type="button"
                className="lora-grip"
                draggable={!disabled}
                disabled={disabled}
                aria-label={`Move ${name}`}
                title="Drag to reorder, or use the arrow keys"
                onDragStart={event => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', String(index));
                  setDrag(index);
                }}
                onDragEnd={() => setDrag(undefined)}
                onKeyDown={event => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  const target = index + (event.key === 'ArrowUp' ? -1 : 1);
                  if (target < 0 || target >= loras.length) return;
                  move(index, target);
                  const list = event.currentTarget.closest('.ed-lora-list');
                  requestAnimationFrame(() => list?.querySelectorAll<HTMLButtonElement>('.lora-grip')[target]?.focus());
                }}
              >
                <GripVertical size={14} />
              </button>
              <span className="lora-row-name" title={asset?.filename ?? lora.modelId}>
                {asset && <ModelArtwork model={asset} history={snapshot.history} showCivitai={showCivitai} />}
                <span>{name}</span>
              </span>
              <label className="toggle lora-switch" title={lora.off ? 'Off' : 'On'}>
                <input
                  type="checkbox"
                  aria-label={`Use ${name}`}
                  checked={!lora.off}
                  disabled={disabled || !usable}
                  onChange={event => update(index, { off: event.target.checked ? undefined : true })}
                />
              </label>
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove ${name}`}
                disabled={disabled}
                onClick={() => onChange(loras.filter((_, at) => at !== index))}
              >
                <X size={14} />
              </button>
            </div>
            {usable ? (
              <div className="lora-weight-line">
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.05}
                  aria-label={`Weight slider for ${name}`}
                  disabled={disabled || lora.off}
                  value={Math.min(2, Math.max(0, lora.weight))}
                  onChange={event => update(index, { weight: Number(event.target.value) })}
                />
                <WeightBox
                  className="lora-row-weight"
                  aria-label={`Weight for ${name}`}
                  title="Weight (type any value)"
                  step={0.05}
                  min={-10}
                  max={10}
                  disabled={disabled || lora.off}
                  value={lora.weight}
                  onChange={weight => update(index, { weight: Math.min(10, Math.max(-10, weight)) })}
                />
              </div>
            ) : (
              <p className="ed-lora-note">
                {!asset || asset.status !== 'ready'
                  ? 'This file is gone. Remove it or add the file again.'
                  : 'Not tagged Qwen Image 2.1. Tag it in Models to use it.'}
              </p>
            )}
            {usable && !lora.off && asset.triggers.length > 0 && (
              <div className="ed-lora-triggers" aria-label={`Trigger words for ${name}`}>
                {asset.triggers.slice(0, 12).map(word => (
                  <button
                    type="button"
                    key={word}
                    disabled={disabled}
                    title="Add to your text"
                    onClick={() => onInsert(word)}
                  >
                    <Plus size={11} />
                    {word}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
      <button
        type="button"
        className="text-button lora-add"
        aria-haspopup="dialog"
        disabled={disabled || loras.length >= QWEN_LORA_LIMIT}
        onClick={onAdd}
      >
        <Plus size={13} />
        Add LoRA
      </button>
    </div>
  );
}
