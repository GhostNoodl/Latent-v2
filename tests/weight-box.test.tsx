// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WeightBox } from '../src/renderer/WeightBox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});
const type = (input: HTMLInputElement, text: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

it('keeps the last weight when the box is emptied, and takes a typed number', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const onChange = vi.fn();
  root = createRoot(host);
  act(() => root!.render(<WeightBox value={0.8} onChange={onChange} aria-label="Weight" />));
  const input = host.querySelector('input')!;
  type(input, '');
  expect(onChange).not.toHaveBeenCalled();
  expect(input.value).toBe('');
  type(input, '0.6');
  expect(onChange).toHaveBeenLastCalledWith(0.6);
  type(input, '');
  act(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(input.value).toBe('0.8');
});
