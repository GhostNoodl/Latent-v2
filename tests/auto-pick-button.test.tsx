// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AutoPickButton } from '../src/renderer/AutoPickButton';
import type { SegmentationStatus } from '../src/shared/segmentation-types';

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

const status = (state: SegmentationStatus['state'], extra: Partial<SegmentationStatus> = {}) =>
  ({
    state,
    installationAvailable: state !== 'not-installed',
    message: 'detail',
    model: 'SAM ViT-B',
    device: 'cpu',
    experimental: true,
    logTail: [],
    ...extra,
  }) as SegmentationStatus;

async function mount(value: SegmentationStatus, onPick = vi.fn()) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const setupSegmentation = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('latent', { setupSegmentation });
  const host = document.createElement('div');
  host.className = 'studio';
  document.body.append(host);
  const root = createRoot(host);
  const render = async (next: SegmentationStatus) =>
    act(async () => root.render(<AutoPickButton status={next} active={false} busy={false} onPick={onPick} />));
  await render(value);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Auto pick"]')!;
  return { host, button, render, onPick, setupSegmentation };
}

it('offers setup right on Edit when auto pick is missing', async () => {
  const view = await mount(status('not-installed'));
  expect(view.button().disabled).toBe(false);
  await act(async () => view.button().click());
  expect(view.onPick).not.toHaveBeenCalled();
  const get = [...view.host.querySelectorAll('button')].find(item => item.textContent === 'Get auto pick')!;
  await act(async () => get.click());
  expect(view.setupSegmentation).toHaveBeenCalledWith(false);

  await view.render(status('installing', { installProgress: 42 }));
  expect(view.host.textContent).toContain('42%');

  await view.render(status('stopped'));
  expect(view.onPick).toHaveBeenCalledTimes(1);
  expect(view.host.querySelector('.ed-pop')).toBeNull();
});

it('picks straight away once set up, and offers a repair after an error', async () => {
  const ready = await mount(status('stopped'));
  await act(async () => ready.button().click());
  expect(ready.onPick).toHaveBeenCalledTimes(1);
  await unmount?.();
  unmount = undefined;

  const broken = await mount(status('error', { message: 'Worker exited.' }));
  await act(async () => broken.button().click());
  expect(broken.host.textContent).toContain('Worker exited.');
  const fix = [...broken.host.querySelectorAll('button')].find(item => item.textContent === 'Fix it')!;
  await act(async () => fix.click());
  expect(broken.setupSegmentation).toHaveBeenCalledWith(true);
});
