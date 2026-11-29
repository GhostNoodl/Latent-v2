import { SCHEDULERS } from '../shared/defaults';
import { IMAGE_MODEL_IDS, IMAGE_MODELS } from '../shared/image-models';
import type { GenerationDraft, GenerationRecord } from '../shared/types';
import {
  bestFor,
  effectiveDraft,
  loraList,
  modelChoices,
  modelName,
  POPULAR_SAMPLERS,
  sizeChoices,
  type ControlContext,
  type SettingKey,
  type TelegramOverrides,
} from './telegram-controls';

/**
 * The bot's menus. Each screen is one message that buttons edit in place, so tapping around
 * never fills the chat. Callback data stays short: Telegram caps it at 64 bytes.
 *
 *   m:<screen>[:page]   open a screen
 *   set:<key>:<value>   change a setting (same as typing /<key> <value>)
 *   lora:t:<n>          LoRA on/off (adds it when it isn't in the list yet)
 *   lora:w:<n>:<w>      LoRA weight
 */
export type Button = { text: string; callback_data: string };
export interface Screen {
  text: string;
  buttons: Button[][];
}
export const SCREENS = ['home', 'model', 'size', 'loras', 'more', 'sampler', 'scheduler', 'preset'] as const;
export type ScreenName = (typeof SCREENS)[number];
export const isScreen = (value: string): value is ScreenName => (SCREENS as readonly string[]).includes(value);

/** Where a tap on a setting lands: single picks go back up, toggles and steppers stay put. */
export function screenAfter(key: SettingKey): ScreenName {
  switch (key) {
    case 'model':
    case 'size':
    case 'preset':
      return 'home';
    case 'lora':
      return 'loras';
    default:
      return 'more';
  }
}

const PAGE = 8;
const tick = (on: boolean, text: string) => (on ? `✓ ${text}` : text);
const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const rows = <T>(items: T[], width: number) =>
  Array.from({ length: Math.ceil(items.length / width) }, (_, index) =>
    items.slice(index * width, index * width + width),
  );
const back = (to: ScreenName = 'home'): Button[] => [{ text: '‹ Back', callback_data: `m:${to}` }];
const set = (key: SettingKey, value: string | number, text: string): Button => ({
  text,
  callback_data: `set:${key}:${value}`,
});
/** One page of a long list, with ‹ › to flip through it. */
function paged<T>(items: T[], page: number, screen: ScreenName) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * PAGE;
  const nav: Button[] = [];
  if (pages > 1) {
    if (current > 1) nav.push({ text: '‹', callback_data: `m:${screen}:${current - 1}` });
    nav.push({ text: `${current} / ${pages}`, callback_data: 'noop' });
    if (current < pages) nav.push({ text: '›', callback_data: `m:${screen}:${current + 1}` });
  }
  return { items: items.slice(start, start + PAGE), start, nav };
}
/** The page an item sits on, so a list opens where the current pick is. */
const pageOf = (index: number) => (index < 0 ? 1 : Math.floor(index / PAGE) + 1);

export interface ScreenInput {
  ctx: ControlContext;
  overrides: TelegramOverrides;
  page?: number;
}

/** "Alpha XL + Detail Tweaker" / "832×1216 · 28 steps · CFG 5" */
export function setupLines(ctx: ControlContext, draft: GenerationDraft) {
  const name = (id: string) => ctx.models.find(model => model.id === id)?.name ?? 'missing LoRA';
  const loras = draft.imageModel ? [] : draft.loras.filter(lora => !lora.off);
  const model = modelName(draft, ctx.models);
  const lines = [
    loras.length
      ? `${model} + ${loras.length > 2 ? `${loras.length} LoRAs` : loras.map(lora => name(lora.modelId)).join(', ')}`
      : model,
    `${draft.width}×${draft.height} · ${draft.steps} steps · CFG ${draft.cfg}${draft.batchSize > 1 ? ` · ${draft.batchSize} at a time` : ''}`,
  ];
  const extras = [
    draft.hiresFix ? 'hires fix' : '',
    draft.autoFace ? 'face fix' : '',
    draft.seed !== 'random' ? `seed ${draft.seed}` : '',
  ].filter(Boolean);
  if (extras.length) lines.push(extras.join(' · ').replace(/^./, letter => letter.toUpperCase()));
  return lines;
}

export function homeScreen({ ctx, overrides }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const changed = Object.keys(overrides).length > 0;
  const text = [
    ...setupLines(ctx, draft),
    '',
    'Send a prompt and I’ll make it. Reply to any picture to change it.',
    changed ? 'Anything you didn’t change here follows the PC.' : '',
  ]
    .filter((line, index, all) => line || all[index + 1])
    .join('\n')
    .trim();
  const buttons: Button[][] = [
    [
      { text: '🎨 Model', callback_data: 'm:model' },
      { text: '📐 Size', callback_data: 'm:size' },
    ],
    [
      ...(draft.imageModel ? [] : [{ text: '🧩 LoRAs', callback_data: 'm:loras' }]),
      { text: '⚙️ More', callback_data: 'm:more' },
    ],
    [
      { text: '⭐ Saved prompts', callback_data: 'm:prompts' },
      { text: '🎬 Video', callback_data: 'm:video' },
    ],
    [
      { text: '📋 Queue', callback_data: 'm:queue' },
      ...(changed ? [{ text: '↺ Match the PC', callback_data: 'do:reset' }] : []),
    ],
  ];
  return { text, buttons };
}

export function modelScreen({ ctx, overrides, page }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const choices = modelChoices(ctx);
  if (!choices.length) return { text: 'No models are installed on the PC yet.', buttons: [back()] };
  const isCurrent = (choice: (typeof choices)[number]) =>
    choice.kind === 'newer'
      ? draft.imageModel === choice.id
      : !draft.imageModel && draft.checkpointId === choice.asset.id;
  const view = paged(choices, page ?? pageOf(choices.findIndex(isCurrent)), 'model');
  const missing = IMAGE_MODEL_IDS.length - (ctx.imageModels?.length ?? 0);
  return {
    text: [
      `Model: ${modelName(draft, ctx.models)}`,
      draft.imageModel ? `Best for it: ${bestFor(draft.imageModel)}` : '',
      missing > 0 ? `${missing} more newer model${missing === 1 ? ' is' : 's are'} ready to download on the PC.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: [
      ...view.items.map((choice, index) => [
        set(
          'model',
          view.start + index + 1,
          tick(isCurrent(choice), `${short(choice.name, 36)}${choice.kind === 'newer' ? ' ✦' : ''}`),
        ),
      ]),
      ...(view.nav.length ? [view.nav] : []),
      back(),
    ],
  };
}

export function sizeScreen({ ctx, overrides }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const sizes = sizeChoices(ctx, draft).slice(0, 24);
  return {
    text: `Size: ${draft.width}×${draft.height}${draft.imageModel ? `\nThese suit ${IMAGE_MODELS[draft.imageModel].name}.` : ''}\nOr type one, like /size 896x1152.`,
    buttons: [
      ...rows(
        sizes.map((size, index) =>
          set(
            'size',
            index + 1,
            tick(
              size.width === draft.width && size.height === draft.height,
              `${size.name} ${size.width}×${size.height}`,
            ),
          ),
        ),
        2,
      ),
      back(),
    ],
  };
}

const roundWeight = (value: number) => Math.round(value * 100) / 100;
export function loraScreen({ ctx, overrides, page }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const loras = loraList(ctx.models);
  if (draft.imageModel)
    return {
      text: `${IMAGE_MODELS[draft.imageModel].name} makes pictures from text only, so LoRAs sit this one out.`,
      buttons: [back()],
    };
  if (!loras.length) return { text: 'No LoRAs are installed on the PC yet.', buttons: [back()] };
  const used = new Map(draft.loras.map(lora => [lora.modelId, lora]));
  const firstUsed = loras.findIndex(lora => used.has(lora.id));
  const view = paged(loras, page ?? pageOf(firstUsed), 'loras');
  const on = draft.loras.filter(lora => !lora.off).length;
  const buttons: Button[][] = view.items.map((lora, index) => {
    const n = view.start + index + 1;
    const active = used.get(lora.id);
    const label = active
      ? `${active.off ? '○' : '✅'} ${short(lora.name, 24)} · ${active.weight}`
      : `○ ${short(lora.name, 30)}`;
    const toggle: Button = { text: label, callback_data: `lora:t:${n}` };
    if (!active || active.off) return [toggle];
    const weight = (delta: number) => roundWeight(Math.min(10, Math.max(-10, active.weight + delta)));
    return [
      toggle,
      { text: '−', callback_data: `lora:w:${n}:${weight(-0.1)}` },
      { text: '+', callback_data: `lora:w:${n}:${weight(0.1)}` },
    ];
  });
  return {
    text: [
      on ? `${on} on. Tap one to switch it on or off, − and + change its weight.` : 'Tap one to switch it on.',
      draft.autoTriggers ? 'Trigger words get added for you.' : '',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: [
      ...buttons,
      ...(view.nav.length ? [view.nav] : []),
      [...(draft.loras.length ? [set('lora', 'clear', 'Clear all')] : []), ...back()],
    ],
  };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export function moreScreen({ ctx, overrides }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const steps = (delta: number) => clamp(draft.steps + delta, 1, 100);
  const cfg = (delta: number) => clamp(Math.round((draft.cfg + delta) * 10) / 10, 0, 30);
  const buttons: Button[][] = [
    [
      set('steps', steps(-2), '−'),
      { text: `${draft.steps} steps`, callback_data: 'noop' },
      set('steps', steps(2), '+'),
    ],
    [set('cfg', cfg(-0.5), '−'), { text: `CFG ${draft.cfg}`, callback_data: 'noop' }, set('cfg', cfg(0.5), '+')],
    [1, 2, 3, 4].map(count => set('batch', count, tick(draft.batchSize === count, `${count}×`))),
  ];
  if (draft.seed !== 'random') buttons.push([set('seed', 'random', `Seed ${draft.seed} · tap for random`)]);
  if (!draft.imageModel) {
    buttons.push(
      [set('hires', draft.hiresFix ? 'off' : 'on', draft.hiresFix ? '✓ Hires fix' : 'Hires fix')],
      [
        set('faces', 'off', tick(!draft.autoFace, 'No face fix')),
        set('faces', 'on illustrated', tick(draft.autoFace?.profile === 'illustrated', 'Drawn')),
        set('faces', 'on anime', tick(draft.autoFace?.profile === 'anime', 'Anime')),
        set('faces', 'on photographic', tick(draft.autoFace?.profile === 'photographic', 'Photo')),
      ],
      [set('triggers', draft.autoTriggers ? 'off' : 'on', tick(draft.autoTriggers, 'Add LoRA trigger words'))],
    );
  }
  buttons.push(
    [
      { text: `Sampler: ${draft.sampler}`, callback_data: 'm:sampler' },
      { text: `Scheduler: ${draft.scheduler}`, callback_data: 'm:scheduler' },
    ],
    [{ text: 'Load a preset', callback_data: 'm:preset' }, ...back()],
  );
  return {
    text: [
      draft.imageModel ? `Best for ${IMAGE_MODELS[draft.imageModel].name}: ${bestFor(draft.imageModel)}` : '',
      `Negative: ${draft.negativePrompt ? short(draft.negativePrompt, 300) : 'none'}`,
      'Change it with /neg <text>, or /neg off.',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons,
  };
}

export function samplerScreen({ ctx, overrides }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  const names = POPULAR_SAMPLERS.includes(draft.sampler) ? POPULAR_SAMPLERS : [draft.sampler, ...POPULAR_SAMPLERS];
  return {
    text: 'Sampler. Any other one works typed, like /sampler lcm.',
    buttons: [
      ...rows(
        names.map(name => set('sampler', name, tick(name === draft.sampler, name))),
        2,
      ),
      back('more'),
    ],
  };
}

export function schedulerScreen({ ctx, overrides }: ScreenInput): Screen {
  const draft = effectiveDraft(ctx.studio, overrides, '');
  return {
    text: 'Scheduler',
    buttons: [
      ...rows(
        SCHEDULERS.map(name => set('scheduler', name, tick(name === draft.scheduler, name))),
        3,
      ),
      back('more'),
    ],
  };
}

export function presetScreen({ ctx, page }: ScreenInput): Screen {
  if (!ctx.presets.length) return { text: 'No presets saved on the PC yet.', buttons: [back('more')] };
  const view = paged(ctx.presets, page ?? 1, 'preset');
  return {
    text: 'Load a preset: its model, LoRAs and settings.',
    buttons: [
      ...view.items.map((preset, index) => [set('preset', view.start + index + 1, short(preset.name, 40))]),
      ...(view.nav.length ? [view.nav] : []),
      back('more'),
    ],
  };
}

export function screen(name: ScreenName, input: ScreenInput): Screen {
  switch (name) {
    case 'home':
      return homeScreen(input);
    case 'model':
      return modelScreen(input);
    case 'size':
      return sizeScreen(input);
    case 'loras':
      return loraScreen(input);
    case 'more':
      return moreScreen(input);
    case 'sampler':
      return samplerScreen(input);
    case 'scheduler':
      return schedulerScreen(input);
    case 'preset':
      return presetScreen(input);
  }
}

/** What made a picture, for the ⚙️ button under it. */
export function describeRecord(ctx: ControlContext, record: GenerationRecord) {
  const draft = record.draft;
  if (!draft) return 'I don’t have the settings for that one.';
  const lines = setupLines(ctx, { ...draft, seed: 'random' });
  if (record.actualSeed) lines.push(`Seed ${record.actualSeed} · ${draft.sampler} / ${draft.scheduler}`);
  const prompt = (draft.prompt || record.resolvedPrompt || '').trim();
  if (prompt) lines.push('', short(prompt, 900));
  if (draft.negativePrompt) lines.push('', `Negative: ${short(draft.negativePrompt, 300)}`);
  return lines.join('\n');
}

/** A little bar for the live status message. */
export function progressBar(fraction: number, width = 12) {
  const filled = Math.round(clamp(fraction, 0, 1) * width);
  return `${'▓'.repeat(filled)}${'░'.repeat(width - filled)}`;
}
