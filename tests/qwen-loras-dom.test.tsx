// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { QwenEditor } from '../src/renderer/QwenEditor';
import { createQwenConversationDraft, type QwenConversationDraft } from '../src/shared/qwen-conversation';
import { qwenSameSize } from '../src/shared/qwen-area';
import type { AppSnapshot, LatentAPI, ModelAsset } from '../src/shared/types';

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  vi.unstubAllGlobals();
});

const sourceId = `src_${'a'.repeat(8)}-aaaa-4aaa-8aaa-${'a'.repeat(12)}`;
const lora = (name: string, family: ModelAsset['family'], triggers: string[] = []): ModelAsset => ({
  id: `lora:${name}.safetensors`,
  name,
  filename: `${name}.safetensors`,
  kind: 'lora',
  family,
  bytes: 150_000_000,
  sha256: 'd'.repeat(64),
  triggers,
  status: 'ready',
});
const models = [lora('Scarf', 'qwen21', ['red scarf']), lora('Glow', 'qwen21'), lora('PonyStyle', 'illustrious')];
const snapshot = {
  history: [],
  jobs: [],
  models,
  collections: { collections: [] },
  sourceImages: {
    sources: [
      {
        id: sourceId,
        name: 'Portrait',
        normalized: { sha256: 'a'.repeat(64), width: 1600, height: 2400, bytes: 10, mimeType: 'image/png' },
      },
    ],
  },
  settings: { showGenerationPreview: false },
  backend: { state: 'ready' },
  qwenEdit: { state: 'ready', qwen21Ready: true, lightning8Ready: true, fastReady: true, message: 'Ready' },
  // The current engine, newer than the one Qwen Image 2.1 first shipped with.
  runtimeUpdates: { state: 'idle', current: { setId: 'comfy-0-45-2-image-models-1' } },
} as unknown as AppSnapshot;

async function mount(draft: QwenConversationDraft) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const enqueue = vi.fn().mockImplementation(async () => ({ id: 'job-1' }));
  window.latent = {
    getQwenConversation: async () => ({ schemaVersion: 1, activeConversationId: draft.id, conversations: [draft] }),
    saveQwenConversation: vi.fn().mockResolvedValue(undefined),
    enqueueQwenEdit: enqueue,
    getSnapshot: async () => snapshot,
  } as unknown as LatentAPI;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () =>
    root.render(
      <QwenEditor
        embedded
        snapshot={snapshot}
        run={async (_key, task) => {
          await task();
          return true;
        }}
        busy={{}}
        onClose={() => {}}
      />,
    ),
  );
  const button = (text: string | RegExp) =>
    [...document.body.querySelectorAll('button')].find(item =>
      typeof text === 'string' ? item.textContent?.trim() === text : text.test(item.textContent ?? ''),
    )!;
  return { host, enqueue, button };
}
const editDraft = (patch: Partial<QwenConversationDraft> = {}): QwenConversationDraft => ({
  ...createQwenConversationDraft(),
  source: { id: sourceId, sha256: 'a'.repeat(64) },
  instruction: 'Give her a scarf.',
  settings: { profile: 'lightning8', width: 1024, height: 1024, seed: '41', resize: 'center-crop' },
  ...patch,
});

it('offers LoRAs only once Qwen Image 2.1 is picked, and sends the ones switched on', async () => {
  const { host, enqueue, button } = await mount(
    editDraft({
      mode: 'area',
      loras: [
        { modelId: models[0].id, weight: 0.8 },
        { modelId: models[1].id, weight: 1, off: true },
        { modelId: models[2].id, weight: 1 },
      ],
    }),
  );
  expect(button(/^LoRAs/)).toBeUndefined();
  await act(async () => button(/^Quality/).click());
  await act(async () => button(/^Qwen Image 2\.1/).click());
  // Only the Qwen LoRA that is on counts; the SDXL one is never sent.
  expect(button(/^LoRAs/).textContent).toContain('1');
  expect(button('Painted area').disabled).toBe(true);
  expect(host.querySelector('.ed-go small')!.textContent).toContain('25 steps');
  await act(async () => button(/^Edit$/).click());
  expect(enqueue).toHaveBeenCalledTimes(1);
  const request = enqueue.mock.calls[0][0];
  expect(request.loras).toEqual([{ modelId: models[0].id, weight: 0.8 }]);
  expect(request.settings).toMatchObject({ profile: 'qwen21', width: 704, height: 1024 });
  expect(request.output).toEqual(qwenSameSize(1600, 2400));
  expect(request.area).toBeUndefined();
});

it('leaves LoRAs out for the other edit qualities', async () => {
  const { enqueue, button } = await mount(editDraft({ loras: [{ modelId: models[0].id, weight: 0.8 }] }));
  await act(async () => button(/^Edit$/).click());
  expect(enqueue.mock.calls[0][0].loras).toBeUndefined();
  expect(enqueue.mock.calls[0][0].settings.profile).toBe('lightning8');
});

it('lets you switch a LoRA off, reorder, remove, add its trigger word, and pick another', async () => {
  const { host, enqueue, button } = await mount(
    editDraft({
      settings: { profile: 'qwen21', width: 1024, height: 1024, seed: '41', resize: 'stretch' },
      loras: [
        { modelId: models[0].id, weight: 0.8 },
        { modelId: models[2].id, weight: 1 },
      ],
    }),
  );
  await act(async () => button(/^LoRAs/).click());
  const list = host.querySelector('.ed-lora-list')!;
  expect(list.textContent).toContain('2 of 8');
  expect(list.textContent).toContain('Not tagged Qwen Image 2.1');
  await act(async () => button(/red scarf/).click());
  expect(host.querySelector<HTMLTextAreaElement>('.ed-text textarea')!.value).toBe('Give her a scarf. red scarf');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove PonyStyle"]')!.click());
  expect(host.querySelector('.ed-lora-list')!.textContent).toContain('1 of 8');

  await act(async () => button('Add LoRA').click());
  const cards = [...document.querySelectorAll<HTMLButtonElement>('.visual-model-card')];
  // The picker lists Qwen Image 2.1 LoRAs only; the one already added can't be added twice.
  expect(cards.map(card => card.querySelector('strong')!.textContent)).toEqual(['Scarf', 'Glow']);
  expect(cards[0].disabled).toBe(true);
  await act(async () => cards[1].click());
  expect(host.querySelector('.ed-lora-list')!.textContent).toContain('2 of 8');

  const grip = host.querySelector<HTMLButtonElement>('[aria-label="Move Glow"]')!;
  await act(async () => grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Use Scarf"]')!.click());
  await act(async () => button(/^Edit$/).click());
  expect(enqueue.mock.calls[0][0].loras).toEqual([{ modelId: models[1].id, weight: 1 }]);
});
