// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TagPrompt } from '../src/renderer/TagPrompt';
import { WILDCARD_PACKS } from '../src/shared/wildcard-packs';
import { activeWildcardNames, randomWildcardName } from '../src/shared/wildcard-mixer';
vi.mock('../src/renderer/tag-search', () => ({
  findTags: vi.fn(async () => [{ name: 'red_scarf', sources: ['danbooru'], count: 100 }]),
}));

const packs = (plain: boolean) => WILDCARD_PACKS.filter(pack => (pack.group === 'plain') === plain).map(p => p.id);

it('picks a list that fits the model and is not in the prompt yet', () => {
  const tags = packs(false);
  const first = randomWildcardName('a cat', {}, false, () => 0)!;
  expect(first).toBe(tags[0]);
  expect(randomWildcardName(`a cat, __${first}__`, {}, false, () => 0)).toBe(tags[1]);
  expect(randomWildcardName(`a cat, __starter_${first}__`, {}, false, () => 0)).toBe(tags[1]);
  expect(packs(true)).toContain(randomWildcardName('a cat', {}, true, () => 0.5));
  expect(tags).toContain(randomWildcardName('a cat', {}, false, () => 0.999999));
});

it('offers your own lists, skips empty ones, and stops when all are used', () => {
  const saved = {
    'mine/hats': ['top hat', 'beret'],
    empty: ['# just a note', ' '],
    [`starter_${packs(false)[0]}`]: [],
  };
  expect(randomWildcardName('', saved, false, () => 0.999999)).toBe('mine/hats');
  expect(randomWildcardName('', saved, true, () => 0.999999)).toBe('mine/hats');
  // A starter list emptied by the person has nothing to pick from.
  expect(randomWildcardName('', saved, false, () => 0)).toBe(packs(false)[1]);
  const everything = [...packs(false), 'mine/hats'].map(name => `__${name}__`).join(', ');
  expect(randomWildcardName(everything, saved, false)).toBeUndefined();
  // Whatever it returns always parses back as a wildcard.
  for (let i = 0; i < 40; i++) {
    const name = randomWildcardName('', saved, i % 2 === 0)!;
    expect(activeWildcardNames(`x, __${name}__`).has(name)).toBe(true);
  }
});

it('suggests tags in a bare box without adding layout of its own', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    fn(0);
    return 0;
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Fixture() {
    const [value, change] = useState('red');
    return <TagPrompt bare className="character-avoid" aria-label="Avoid" value={value} onChange={change} />;
  }
  try {
    await act(async () => root.render(<Fixture />));
    const textarea = host.querySelector('textarea')!;
    expect(host.querySelector('.tag-prompt-bare')).not.toBeNull();
    expect(textarea.className).toBe('character-avoid');
    expect(host.querySelector('.tag-source-picker')).toBeNull();
    await act(async () => {
      textarea.setSelectionRange(3, 3);
      textarea.focus();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 150));
    });
    expect(document.querySelector('[role=option]')?.textContent).toContain('red scarf');
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe('red scarf, ');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
