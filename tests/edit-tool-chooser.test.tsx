// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { EditToolChooser } from '../src/renderer/EditToolChooser';
import { SaveCopyButton } from '../src/renderer/SaveCopyButton';

async function mount(node: React.ReactNode) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    host,
    button: (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.includes(text))!,
    async done() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

it('offers both Edit tools, focuses the one used last, and reports the pick', async () => {
  const choose = vi.fn();
  const close = vi.fn();
  const view = await mount(<EditToolChooser last="inpaint" onChoose={choose} onClose={close} />);
  try {
    expect(document.activeElement).toBe(view.button('Inpaint'));
    expect(view.button('Inpaint').textContent).toContain('Used last');
    expect(view.button('Qwen Edit').textContent).not.toContain('Used last');
    await act(async () => view.button('Qwen Edit').click());
    expect(choose).toHaveBeenCalledWith('qwen');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(close).toHaveBeenCalled();
  } finally {
    await view.done();
  }
});

it('saves a copy, says so, and lets you retry after a failure', async () => {
  const exportOutput = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(Error('Disk is full'));
  vi.stubGlobal('latent', { exportOutput });
  Object.assign(window, { latent: { exportOutput } });
  const view = await mount(<SaveCopyButton recordId="rec-1" />);
  try {
    await act(async () => view.button('Save').click());
    expect(exportOutput).toHaveBeenCalledWith('rec-1');
    expect(view.host.textContent).toBe('Saved');
    // Closing the dialog is not a save and not an error.
    await act(async () => view.button('Saved').click());
    expect(view.host.textContent).toBe('Save');
    await act(async () => view.button('Save').click());
    expect(view.host.textContent).toBe('Try saving again');
    expect(view.host.querySelector('button')!.title).toContain('Disk is full');
  } finally {
    await view.done();
  }
});
