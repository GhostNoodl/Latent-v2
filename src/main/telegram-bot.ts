import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  BackendStatus,
  GenerationDraft,
  GenerationJob,
  GenerationRecord,
  ModelAsset,
  Preset,
  StudioJob,
  VideoJob,
} from '../shared/types';
import { isImageJob, isVideoJob } from '../shared/types';
import type { VideoDraft } from '../shared/video-types';
import type { VideoAssetsStatus } from '../shared/video-assets';
import type { SourceImageAsset } from '../shared/source-types';
import type { QwenEditJobRequest, QwenEditProfile } from '../shared/qwen-edit-types';
import { qwenSameSize, qwenWorkingSize } from '../shared/qwen-area';
import { enhancementActionLabel, prepareOneClickEnhancement } from '../shared/enhancement';
import { ENHANCE_MAX_SIDE } from '../shared/vram';
import {
  applyVideoSetting,
  describeVideo,
  isVideoKey,
  qualityMissing,
  qualityName,
  splitVideoFlags,
  videoDraftFor,
  VIDEO_LENGTHS,
  VIDEO_QUALITY,
  VIDEO_SIZES,
  type TelegramVideoOverrides,
} from './telegram-video';
import { IMAGE_MODEL_IDS, type ImageModelId } from '../shared/image-models';
import { telegramSettingsSchema, type TelegramSettings, type TelegramStatus } from '../shared/telegram-types';
import type { StudioStore } from './store';
import {
  describeRecord,
  isScreen,
  progressBar,
  screen,
  screenAfter,
  setupLines,
  type Button,
  type Screen,
  type ScreenName,
} from './telegram-screens';
import {
  applySetting,
  telegramDraft,
  isCreateImage,
  settingsFromRecord,
  effectiveDraft,
  isSettingKey,
  loraList,
  splitPromptFlags,
  type ControlContext,
  type SettingKey,
  type TelegramOverrides,
} from './telegram-controls';

export { telegramDraft } from './telegram-controls';
export interface TelegramCredentialCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?(): string;
}
export interface TelegramBotPorts {
  store: Pick<StudioStore, 'getState' | 'setState' | 'recordsForJob'>;
  crypto?: TelegramCredentialCrypto;
  fetch: typeof fetch;
  /** The studio's current Create settings, which Telegram chats start from. */
  draft(): GenerationDraft;
  models(): ModelAsset[];
  presets(): Preset[];
  sizes(): { name: string; width: number; height: number }[];
  /** Newer models whose files are downloaded and checked. */
  imageModels?(): ImageModelId[];
  /** Prompts saved beside the prompt box in Create. */
  savedPrompts?(): { id: string; text: string }[];
  /** Studio images, newest first. */
  records?(): readonly GenerationRecord[];
  /** A saved image, to enhance or edit it. */
  record?(id: string): GenerationRecord | undefined;
  /** Imports a picture from the chat so the engine can use it. */
  importImage?(bytes: Uint8Array, name: string): Promise<SourceImageAsset>;
  /** Uses a studio image as a source, keeping the link to it. */
  useOutputAsSource?(recordId: string): Promise<SourceImageAsset>;
  /** Largest side Enhance may make on this PC. */
  enhanceMaxSide?(): number;
  /** The Qwen Edit setup to use, or undefined when none is downloaded. */
  editProfile?(): QwenEditProfile | undefined;
  queueEdit?(request: QwenEditJobRequest): Promise<GenerationJob>;
  /** The Video page's open setup. */
  videoDraft?(): unknown;
  videoStatus?(): { canGenerate: boolean; message: string; assets?: VideoAssetsStatus };
  queueVideo?(draft: VideoDraft): Promise<VideoJob>;
  readVideo?(recordId: string): Promise<Buffer>;
  queue(draft: GenerationDraft): Promise<GenerationJob>;
  jobs(): readonly StudioJob[];
  cancel(id: string): Promise<void>;
  backend(): BackendStatus;
  /** Why the studio cannot queue right now (closing, moving storage), if anything. */
  blockedReason(): string | undefined;
  readOutput(record: GenerationRecord): Promise<Buffer>;
  changed(): void;
  log(message: string): void;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
}
interface TelegramUser {
  id: number;
}
interface TelegramChat {
  id: number;
  type: string;
}
interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}
interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: { file_id: string; mime_type?: string; file_size?: number };
  reply_to_message?: TelegramMessage;
}
interface TelegramCallback {
  id: string;
  from: TelegramUser;
  message?: { message_id?: number; chat: TelegramChat };
  data?: string;
}
interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallback;
}
interface RemoteJob {
  chatId: number;
  prompt: string;
  /** What kind of job, for the live status wording. */
  kind?: 'image' | 'edit' | 'enhance' | 'video';
  /** "Alpha XL · 832×1216 · 28 steps", shown under the progress bar. */
  summary?: string;
  /** The live status message that tracks this job, edited as it moves along. */
  status?: number;
  /** The image finished; its automatic face fix is still on the way. */
  waitingFaces?: boolean;
  /** Sending failed; try again at `at` (ms), skipping the `sent` pictures that already went out. */
  retry?: { attempts: number; at: number; sent: number };
}
/** A dropped connection should not lose the picture: a failed send is tried this many times in all. */
const DELIVERY_ATTEMPTS = 4;
const RETRY_DELAY_MS = 30_000;
interface ChatState {
  overrides: TelegramOverrides;
  video?: TelegramVideoOverrides;
  lastPrompt?: string;
  /** SDXL tweaks put aside while this chat uses a newer model. */
  classic?: TelegramOverrides;
}
type Sent = { message_id?: number };
type Reply = (text: string, buttons?: Button[][]) => Promise<Sent | undefined>;
/** A picture the bot asked about ("what should change?"), waiting for the user's answer. */
interface Ask {
  kind: 'edit' | 'video';
  recordId?: string;
  fileId?: string;
}

const SETTINGS_STATE = 'telegram.settings.v1';
const TOKEN_STATE = 'telegram.encrypted-token.v1';
const OFFSET_STATE = 'telegram.offset.v1';
const JOBS_STATE = 'telegram.jobs.v1';
const CHATS_STATE = 'telegram.chats.v1';
/** Which studio image each sent photo is, so replies and Enhance taps find it again. */
const SENT_STATE = 'telegram.sent.v1';
const SENT_KEPT = 300;
/** Photos people sent without a caption, so the buttons under the bot's answer can find them. */
const PHOTOS_STATE = 'telegram.photos.v1';
/** "What should change?" questions, so the answer to one knows which picture it's about. */
const ASKS_STATE = 'telegram.asks.v1';
const ASKS_KEPT = 100;
/** Telegram allows about one edit a second per chat; this keeps progress well under that. */
const STATUS_EVERY_MS = 3500;
/** Jobs that came from Telegram, so /last skips them and finds the last image made on the PC. */
const REMOTE_IDS_STATE = 'telegram.job-ids.v1';
const REMOTE_IDS_KEPT = 500;
/** Telegram bots can download files up to 20 MB and upload up to 50 MB. */
const DOWNLOAD_LIMIT = 20 * 1024 * 1024;
const UPLOAD_LIMIT = 50 * 1024 * 1024;
const API = 'https://api.telegram.org';
const POLL_SECONDS = 25;
const tokenPattern = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/;
const storedTokenSchema = z
  .object({
    version: z.literal(1),
    ciphertext: z
      .string()
      .min(4)
      .max(32_768)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
const DEFAULT_SETTINGS: TelegramSettings = { enabled: false, allowedUserIds: [] };
const HELP = [
  'Send me a prompt and I’ll make it on your PC.',
  '',
  '/menu - model, size, LoRAs and the rest, as buttons',
  '/again - last prompt, new seed',
  '/video <what happens> - make a clip',
  '/last - use the settings from your last picture on the PC',
  '',
  'Reply to any picture to change it, like: make it night time.',
  'Quick one-off tweaks go after the prompt: a fox in the snow --steps 35 --size portrait',
  '',
  '/commands lists everything you can type.',
].join('\n');
const COMMANDS = [
  'Making pictures',
  '/gen <prompt> - same as just sending the prompt',
  '/again - last prompt, new seed',
  '/prompts - your saved prompts',
  '/queue - what’s waiting or running',
  '/cancel - stop your latest one',
  '',
  'Settings (send one by itself to get buttons)',
  '/menu - everything as buttons',
  '/model · /size 832x1216 · /loras',
  '/lora <name> [weight] · /lora off|on|remove <name> · /lora clear',
  '/steps 30 · /cfg 6.5 · /seed 1234 or random · /batch 1-4',
  '/sampler · /scheduler · /preset',
  '/neg <negative prompt> or /neg off',
  '/hires on [scale] [denoise] or off',
  '/faces on [illustrated|anime|photographic] [strength] or off',
  '/triggers on|off - add LoRA trigger words for you',
  '/last - use the settings from your last picture on the PC',
  '/reset - match the PC’s Create settings again',
  '',
  'Pictures',
  'Reply to a picture with what to change, or send a photo with the change as its caption.',
  'Buttons under each picture: again, enhance, change, animate, and the settings it used.',
  '',
  'Video',
  '/video <what happens> · /video by itself for quality, length and shape',
  'Animate a picture: reply to it with /video <what happens>',
  '/videoreset - match the Video page again',
  '',
  'Tweaks inside a prompt: a fox in the snow --size landscape --steps 35 --seed 7',
  'Wildcards work too: a __species__ in {spring|winter} · {2$$__colors__} · {3::cat|dog}',
  '',
  'Newer models (Anima, Z-Image and friends) pick their own best settings and skip LoRAs, hires fix and face fix.',
  '',
  '/status - is the engine running? · /id - your Telegram user ID',
].join('\n');
/** The short list Telegram shows when you type "/". */
const MENU_COMMANDS = [
  { command: 'menu', description: 'Settings and everything else' },
  { command: 'again', description: 'Last prompt, new seed' },
  { command: 'video', description: 'Make a clip' },
  { command: 'prompts', description: 'Your saved prompts' },
  { command: 'queue', description: 'What’s waiting or running' },
  { command: 'cancel', description: 'Stop your latest one' },
  { command: 'last', description: 'Use your last PC picture’s settings' },
  { command: 'help', description: 'How this works' },
];
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const hasPicture = (value: TelegramMessage | undefined): boolean =>
  Boolean(value?.photo?.length || value?.document?.mime_type?.startsWith('image/'));

class TelegramApiError extends Error {
  constructor(
    public code: number,
    text: string,
    public retryAfter?: number,
  ) {
    super(text);
  }
}

/** Optional remote control: long-polls Telegram, so nothing on the PC has to accept connections. */
export class TelegramBotService {
  private state: TelegramStatus['state'] = 'off';
  private statusMessage = 'Telegram remote is off.';
  private botUsername?: string;
  private controller?: AbortController;
  private running?: Promise<void>;
  private sweepTimer?: NodeJS.Timeout;
  private sweeping = false;
  private disposed = false;
  /** Jobs being sent right now, so a repeated finish or a sweep never sends them twice. */
  private delivering = new Set<string>();
  /** What each live status message says right now, and when it last changed. */
  private shown = new Map<string, { text: string; at: number }>();
  private refreshing = false;
  constructor(private ports: TelegramBotPorts) {}

  settings(): TelegramSettings {
    const parsed = telegramSettingsSchema.safeParse(this.ports.store.getState(SETTINGS_STATE, DEFAULT_SETTINGS));
    return parsed.success ? parsed.data : structuredClone(DEFAULT_SETTINGS);
  }
  status(): TelegramStatus {
    return {
      ...this.settings(),
      hasToken: storedTokenSchema.safeParse(this.ports.store.getState(TOKEN_STATE, null)).success,
      state: this.state,
      message: this.statusMessage,
      botUsername: this.botUsername,
    };
  }
  async saveSettings(patch: unknown): Promise<void> {
    const next = telegramSettingsSchema.parse({ ...this.settings(), ...telegramSettingsSchema.partial().parse(patch) });
    this.ports.store.setState(SETTINGS_STATE, next);
    await this.restart();
  }
  async setToken(value: string | null): Promise<void> {
    if (value === null) {
      this.ports.store.setState(TOKEN_STATE, null);
      this.ports.store.setState(OFFSET_STATE, 0);
      await this.restart();
      return;
    }
    const token = typeof value === 'string' ? value.trim() : '';
    if (!tokenPattern.test(token))
      throw new Error('That does not look like a bot token. Copy the whole token BotFather gave you.');
    let ciphertext: string;
    try {
      ciphertext = this.secureCrypto().encryptString(token).toString('base64');
    } catch (error) {
      throw new Error(`Windows secure credential storage could not protect this token. ${message(error)}`);
    }
    this.ports.store.setState(TOKEN_STATE, storedTokenSchema.parse({ version: 1, ciphertext }));
    this.ports.store.setState(OFFSET_STATE, 0);
    await this.restart();
  }
  start() {
    // Face fixes finish as separate jobs after their image; check on them until they land.
    this.sweepTimer ??= setInterval(() => {
      void this.sweep();
      void this.refresh();
    }, 3000);
    void this.restart();
  }
  async dispose() {
    this.disposed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.stop();
  }

  /** Delivers finished Telegram jobs back to the chat that asked for them. */
  jobFinished(job: StudioJob) {
    if (!['completed', 'failed', 'cancelled'].includes(job.status)) return;
    const remote = this.remoteJobs()[job.id];
    if (!remote || remote.waitingFaces || remote.retry || this.delivering.has(job.id)) return;
    if (job.status === 'completed' && isImageJob(job) && job.draft.autoFace && !job.autoFaceFinished) {
      this.remember(job.id, { ...remote, waitingFaces: true });
      return;
    }
    void this.sendResult(job, remote);
  }
  /** Sends images whose face fixes have all settled, falling back to the original when none ran. */
  async sweep() {
    if (this.sweeping || !this.settings().enabled) return;
    this.sweeping = true;
    try {
      const jobs = this.ports.jobs();
      for (const [id, remote] of Object.entries(this.remoteJobs())) {
        if (this.delivering.has(id)) continue;
        if (remote.retry) {
          const job = jobs.find(item => item.id === id);
          if (!job) this.forget(id);
          else if (Date.now() >= remote.retry.at) await this.sendResult(job, remote);
          continue;
        }
        if (!remote.waitingFaces) continue;
        const job = jobs.find(item => item.id === id);
        if (!job || !isImageJob(job)) {
          this.forget(id);
          continue;
        }
        if (!job.autoFaceFinished) continue;
        const children = Object.values(job.autoFaceResults ?? {})
          .map(result => result.jobId && jobs.find(item => item.id === result.jobId))
          .filter((child): child is StudioJob => Boolean(child));
        if (children.some(child => ['queued', 'running'].includes(child.status))) continue;
        await this.sendResult(job, { ...remote, waitingFaces: false });
      }
    } finally {
      this.sweeping = false;
    }
  }

  private secureCrypto(): TelegramCredentialCrypto {
    const crypto = this.ports.crypto;
    if (!crypto?.isEncryptionAvailable() || crypto.getSelectedStorageBackend?.() === 'basic_text')
      throw new Error('Secure credential storage is unavailable on this PC, so the bot token was not saved.');
    return crypto;
  }
  private token(): string | undefined {
    const stored = this.ports.store.getState(TOKEN_STATE, null);
    if (stored === null) return undefined;
    const parsed = storedTokenSchema.safeParse(stored);
    if (!parsed.success) throw new Error('The saved bot token is invalid. Paste it again.');
    let value: string;
    try {
      value = this.secureCrypto().decryptString(Buffer.from(parsed.data.ciphertext, 'base64'));
    } catch {
      throw new Error('The saved bot token could not be unlocked. Paste it again.');
    }
    if (!tokenPattern.test(value)) throw new Error('The saved bot token is invalid. Paste it again.');
    return value;
  }
  private redact(text: string) {
    try {
      const token = this.token();
      return token ? text.split(token).join('<token>') : text;
    } catch {
      return text;
    }
  }
  private setState(state: TelegramStatus['state'], text: string) {
    this.state = state;
    this.statusMessage = text;
    this.ports.changed();
  }
  private async stop() {
    this.controller?.abort();
    await this.running?.catch(() => undefined);
    this.controller = undefined;
    this.running = undefined;
  }
  private async restart() {
    await this.stop();
    this.botUsername = undefined;
    if (this.disposed) return;
    const settings = this.settings();
    let token: string | undefined;
    try {
      token = this.token();
    } catch (error) {
      this.setState('error', message(error));
      return;
    }
    if (!settings.enabled) return this.setState('off', 'Telegram remote is off.');
    if (!token) return this.setState('error', 'Paste your bot token from BotFather to connect.');
    if (!settings.allowedUserIds.length)
      return this.setState('error', 'Add at least one Telegram user ID that may use the bot.');
    const controller = new AbortController();
    this.controller = controller;
    this.running = this.run(token, controller.signal);
  }
  private async call<T>(
    token: string,
    method: string,
    body: Record<string, unknown> | FormData,
    signal: AbortSignal,
    timeoutMs = 20_000,
  ): Promise<T> {
    const form = body instanceof FormData;
    const response = await this.ports.fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: form ? undefined : { 'Content-Type': 'application/json' },
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    let data: { ok?: boolean; result?: T; description?: string; error_code?: number; parameters?: any };
    try {
      data = await response.json();
    } catch {
      throw new TelegramApiError(response.status, `Telegram returned an unreadable response (${response.status}).`);
    }
    if (!data.ok)
      throw new TelegramApiError(
        data.error_code ?? response.status,
        data.description || `Telegram request failed (${response.status}).`,
        typeof data.parameters?.retry_after === 'number' ? data.parameters.retry_after : undefined,
      );
    return data.result as T;
  }
  private wait(ms: number, signal: AbortSignal) {
    if (this.ports.wait) return this.ports.wait(ms, signal);
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  private async run(token: string, signal: AbortSignal) {
    let failures = 0;
    this.setState('connecting', 'Connecting to Telegram…');
    while (!signal.aborted) {
      try {
        if (!this.botUsername) {
          const me = await this.call<{ username?: string }>(token, 'getMe', {}, signal);
          this.botUsername = me.username;
          // Long polling and a webhook cannot both be active for one bot.
          await this.call(token, 'deleteWebhook', {}, signal);
          // The short list Telegram shows on "/". Nice to have, so a failure is ignored.
          await this.call(token, 'setMyCommands', { commands: MENU_COMMANDS }, signal).catch(() => undefined);
          this.setState('online', `Listening as @${me.username ?? 'your bot'}.`);
        }
        const offset = this.ports.store.getState<number>(OFFSET_STATE, 0);
        const updates = await this.call<TelegramUpdate[]>(
          token,
          'getUpdates',
          { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
          signal,
          (POLL_SECONDS + 15) * 1000,
        );
        if (failures) this.setState('online', `Listening as @${this.botUsername ?? 'your bot'}.`);
        failures = 0;
        for (const update of updates) {
          if (signal.aborted) return;
          this.ports.store.setState(OFFSET_STATE, update.update_id + 1);
          // One message that can't be answered (a blocked chat, a reply Telegram refuses) is not a
          // lost connection. If Telegram really is unreachable, the next poll notices.
          try {
            if (update.message) await this.handle(token, update.message, signal);
            else if (update.callback_query) await this.handleButton(token, update.callback_query, signal);
          } catch (error) {
            if (signal.aborted) return;
            this.ports.log(`Telegram: could not answer a message: ${this.redact(message(error))}`);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof TelegramApiError ? error.code : 0;
        if (code === 401 || code === 404) {
          this.setState('error', 'Telegram rejected the bot token. Paste a fresh one from BotFather.');
          return;
        }
        failures++;
        const delay =
          error instanceof TelegramApiError && error.retryAfter
            ? error.retryAfter * 1000
            : Math.min(60_000, 2_000 * 2 ** Math.min(failures - 1, 5));
        this.setState(
          'error',
          code === 409
            ? 'Another program is using this bot token. Close it, and Latent will reconnect.'
            : `Cannot reach Telegram right now (${this.redact(message(error))}). Retrying…`,
        );
        await this.wait(delay, signal);
      }
    }
  }
  private async send(
    token: string,
    chatId: number,
    text: string,
    signal = new AbortController().signal,
    buttons?: Button[][],
    extra?: Record<string, unknown>,
  ): Promise<Sent | undefined> {
    return this.call<Sent>(
      token,
      'sendMessage',
      {
        chat_id: chatId,
        text: text.slice(0, 4000),
        ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
        ...extra,
      },
      signal,
    );
  }
  /** Changes a message the bot sent. False when Telegram won't (too old, or it's a picture). */
  private async editText(
    token: string,
    chatId: number,
    messageId: number,
    text: string,
    buttons: Button[][] | undefined,
    signal: AbortSignal,
  ) {
    try {
      await this.call(
        token,
        'editMessageText',
        {
          chat_id: chatId,
          message_id: messageId,
          text: text.slice(0, 4000),
          reply_markup: { inline_keyboard: buttons ?? [] },
        },
        signal,
      );
      return true;
    } catch (error) {
      if (!(error instanceof TelegramApiError)) throw error;
      // Tapping the button that's already picked changes nothing, and that's fine.
      if (/not modified/i.test(error.message)) return true;
      if (error.code === 400) return false;
      throw error;
    }
  }
  /** Shows a menu screen in the message that was tapped, or as a new message when there isn't one. */
  private async show(token: string, chatId: number, messageId: number | undefined, view: Screen, signal: AbortSignal) {
    if (messageId && (await this.editText(token, chatId, messageId, view.text, view.buttons, signal))) return;
    await this.send(token, chatId, view.text, signal, view.buttons);
  }
  private allowed(from: TelegramUser | undefined, chat: TelegramChat | undefined) {
    return Boolean(from && chat?.type === 'private' && this.settings().allowedUserIds.includes(String(from.id)));
  }
  private async handle(token: string, incoming: TelegramMessage, signal: AbortSignal) {
    const from = incoming.from?.id;
    const raw = incoming.text ?? incoming.caption ?? '';
    const picture = hasPicture(incoming)
      ? incoming
      : hasPicture(incoming.reply_to_message)
        ? incoming.reply_to_message!
        : undefined;
    if (!from || incoming.chat.type !== 'private' || typeof raw !== 'string' || (!raw.trim() && !picture)) return;
    const text = raw.trim();
    const first = text.split(/\s+/, 1)[0] ?? '';
    const command = first.startsWith('/') ? first.slice(1).split('@')[0].toLowerCase() : undefined;
    const args = command ? text.slice(first.length).trim() : text;
    const chatId = incoming.chat.id;
    if (!this.allowed(incoming.from, incoming.chat)) {
      // Strangers only learn their own ID, so the owner can add them if they mean to.
      if (command === 'start' || command === 'id')
        await this.send(
          token,
          chatId,
          `This bot is private. Your Telegram user ID is ${from}. The owner can add it in Latent under Settings > Remote.`,
          signal,
        );
      return;
    }
    const reply: Reply = (value, buttons) => this.send(token, chatId, value, signal, buttons);
    const menu = (name: ScreenName | 'prompts' | 'video' | 'queue') => {
      const [text, buttons] = this.renderArgs(chatId, name);
      return this.send(token, chatId, text, signal, buttons);
    };
    // An answer to "what should change?" or "what should happen?" under a picture.
    const ask = incoming.reply_to_message ? this.asked(chatId, incoming.reply_to_message.message_id) : undefined;
    if (ask && !picture && (command === undefined || command === 'video' || command === 'edit')) {
      if (!args) return reply(ask.kind === 'edit' ? 'Tell me what to change.' : 'Tell me what should happen.');
      const source = () => this.askSource(token, chatId, ask, signal);
      return ask.kind === 'video' || command === 'video'
        ? this.video(chatId, args, reply, source)
        : this.edit(chatId, args, source, reply);
    }
    const source = picture ? () => this.pictureSource(token, chatId, picture, signal) : undefined;
    if (command === 'video' || command === 'vid') {
      if (!args && !source) return menu('video');
      return this.video(chatId, args, reply, source);
    }
    if (command === 'videoreset') {
      const { video: _video, ...rest } = this.chat(chatId);
      this.saveChat(chatId, rest);
      return reply('Back to the Video page settings.');
    }
    if (source && (command === undefined || command === 'edit')) {
      if (!args) {
        // A photo with no caption: ask what to do with it.
        const file = picture === incoming ? this.bestFile(incoming) : undefined;
        const sent = await reply('Nice! What should I do with it?', [
          [
            { text: '✏️ Change something', callback_data: 'ask:edit' },
            { text: '🎬 Animate it', callback_data: 'ask:vid' },
          ],
        ]);
        if (file && sent?.message_id) this.rememberPhoto(chatId, sent.message_id, file);
        return;
      }
      return this.edit(chatId, args, source, reply);
    }
    if (command === 'edit')
      return reply('Reply to a picture with what to change, or send a photo with the change as its caption.');
    switch (command) {
      case 'start':
        await reply(HELP);
        return menu('home');
      case 'menu':
      case 'settings':
        return menu('home');
      case 'help':
        return reply(HELP);
      case 'commands':
        return reply(COMMANDS);
      case 'id':
        return reply(`Your Telegram user ID is ${from}.`);
      case 'status':
        return reply(this.engineText());
      case 'queue':
        return menu('queue');
      case 'cancel':
        return this.cancelLatest(chatId, reply);
      case 'reset':
        this.saveChat(chatId, { ...this.chat(chatId), overrides: {}, classic: undefined });
        return reply('Back to the PC’s Create settings.');
      case 'again': {
        const last = this.chat(chatId).lastPrompt;
        return last ? this.generate(chatId, last, reply) : reply('There’s no earlier prompt yet. Send one first.');
      }
      case 'gen':
      case undefined:
        return this.generate(chatId, args, reply);
      case 'loras':
      case 'models':
        return menu(command === 'loras' ? 'loras' : 'model');
      case 'last':
      case 'pc':
        return this.useLast(chatId, reply);
      case 'prompts':
      case 'prompt':
        return args ? this.savedPrompt(chatId, args, reply) : menu('prompts');
    }
    if (isSettingKey(command)) {
      if (!args) return menu(this.screenFor(command));
      return this.change(chatId, command, args).then(reply, error => reply(message(error)));
    }
    return reply(`I don’t know /${command}. Send /menu for buttons, or /commands for everything you can type.`);
  }
  /** Which menu a bare /<setting> opens. */
  private screenFor(key: SettingKey): ScreenName {
    if (key === 'model' || key === 'size' || key === 'sampler' || key === 'scheduler' || key === 'preset') return key;
    if (key === 'lora') return 'loras';
    return 'more';
  }
  private async handleButton(token: string, query: TelegramCallback, signal: AbortSignal) {
    const chat = query.message?.chat;
    if (!chat || !this.allowed(query.from, chat)) return;
    const chatId = chat.id;
    const messageId = query.message?.message_id;
    const data = query.data ?? '';
    let answered = false;
    const answer = async (text?: string) => {
      if (answered) return;
      answered = true;
      await this.call(
        token,
        'answerCallbackQuery',
        { callback_query_id: query.id, ...(text ? { text: text.slice(0, 190) } : {}) },
        signal,
      ).catch(() => undefined);
    };
    const post: Reply = (text, buttons) => this.send(token, chatId, text, signal, buttons);
    const open = (name: ScreenName | 'prompts' | 'video' | 'queue', page?: number) => {
      const [text, buttons] = this.renderArgs(chatId, name, page);
      return this.show(token, chatId, messageId, { text, buttons: buttons ?? [] }, signal);
    };
    try {
      if (data === 'noop') return await answer();
      const nav = /^m:([a-z]+)(?::(\d{1,3}))?$/.exec(data);
      if (nav && (isScreen(nav[1]) || ['prompts', 'video', 'queue'].includes(nav[1]))) {
        await answer();
        return await open(nav[1] as ScreenName, nav[2] ? Number(nav[2]) : undefined);
      }
      if (data === 'do:reset') {
        this.saveChat(chatId, { ...this.chat(chatId), overrides: {}, classic: undefined });
        await answer('Matching the PC again.');
        return await open('home');
      }
      const setting = /^set:([a-z]+):(.{1,40})$/.exec(data);
      if (setting && isSettingKey(setting[1])) {
        const key = setting[1];
        try {
          await answer(await this.change(chatId, key, setting[2]));
        } catch (error) {
          await answer(message(error));
        }
        return await open(screenAfter(key));
      }
      const lora = /^lora:(t|w):(\d{1,4})(?::(-?\d+(?:\.\d+)?))?$/.exec(data);
      if (lora) {
        const index = Number(lora[2]);
        const page = Math.floor((index - 1) / 8) + 1;
        try {
          if (lora[1] === 'w') await answer(await this.change(chatId, 'lora', `${index} ${lora[3] ?? 1}`));
          else {
            const ctx = this.context(chatId);
            const target = loraList(ctx.models)[index - 1];
            const active = effectiveDraft(ctx.studio, this.chat(chatId).overrides, '').loras.find(
              item => item.modelId === target?.id,
            );
            await answer(
              await this.change(
                chatId,
                'lora',
                active && !active.off ? `off ${index}` : active ? `on ${index}` : `${index}`,
              ),
            );
          }
        } catch (error) {
          await answer(message(error));
        }
        return await open('loras', page);
      }
      const video = /^vid:([a-z]+):(.{1,20})$/.exec(data);
      if (video && isVideoKey(video[1])) {
        let text: string;
        try {
          text = this.changeVideo(chatId, video[1], video[2]);
        } catch (error) {
          text = message(error);
        }
        await answer(text);
        return await open('video');
      }
      const cancel = /^cancel:([\w-]{1,60})$/.exec(data);
      if (cancel) {
        const job = this.mine(chatId).find(item => item.id === cancel[1]);
        if (!job) {
          await answer('That one’s already done.');
          return await open('queue');
        }
        await this.ports.cancel(job.id);
        await answer('Cancelling it.');
        // From the queue list, show the list again; a status message updates by itself.
        if (messageId && this.remoteJobs()[job.id]?.status !== messageId) return await open('queue');
        return;
      }
      if (data === 'last:prompt') {
        await answer();
        const prompt = this.lastPcImage()?.draft.prompt.trim();
        return await (prompt ? this.generate(chatId, prompt, post) : post('That picture has no prompt to reuse.'));
      }
      const saved = /^prompt:(\d{1,3})$/.exec(data);
      if (saved) {
        await answer();
        return await this.savedPrompt(chatId, saved[1], post);
      }
      const picked = /^(again|enh|info|use|file):([a-f0-9]{32})$/.exec(data);
      if (picked) {
        const [, action, recordId] = picked;
        if (action === 'file') {
          const record = this.ports.record?.(recordId);
          if (!record) return await answer('That picture isn’t on the PC anymore.');
          await answer('Sending the full file.');
          return await this.sendFile(token, chatId, record, messageId, signal);
        }
        if (action === 'enh') {
          await answer();
          return await this.enhance(chatId, recordId, post);
        }
        if (action === 'again') {
          await answer();
          return await this.again(chatId, recordId, post);
        }
        if (action === 'info') {
          await answer();
          const record = this.ports.record?.(recordId);
          if (!record) return await post('That picture isn’t on the PC anymore.');
          return await post(describeRecord(this.context(chatId), record), [
            [
              { text: 'Use these settings', callback_data: `use:${recordId}` },
              ...(isCreateImage(record) ? [{ text: '🔁 Again', callback_data: `again:${recordId}` }] : []),
            ],
          ]);
        }
        const record = this.ports.record?.(recordId);
        if (!record?.draft) return await answer('That picture isn’t on the PC anymore.');
        try {
          const result = settingsFromRecord(this.context(chatId), record, 'that picture');
          const next: ChatState = { ...this.chat(chatId), overrides: result.overrides };
          delete next.classic;
          this.saveChat(chatId, next);
          await answer('Using those settings now.');
        } catch (error) {
          return await answer(message(error));
        }
        return await open('home');
      }
      const ask = /^ask:(edit|vid)$/.exec(data);
      if (ask && messageId) {
        const recordId = this.sentRecord(chatId, messageId);
        const fileId = recordId ? undefined : this.photo(chatId, messageId);
        if (!recordId && !fileId) return await answer('I lost track of that picture. Reply to it instead.');
        await answer();
        const kind = ask[1] === 'edit' ? 'edit' : 'video';
        const sent = await this.send(
          token,
          chatId,
          kind === 'edit' ? 'What should change?' : 'What should happen in the clip?',
          signal,
          undefined,
          {
            reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
            reply_markup: {
              force_reply: true,
              input_field_placeholder: kind === 'edit' ? 'make it night time' : 'she turns and smiles',
            },
          },
        );
        if (sent?.message_id) this.rememberAsk(chatId, sent.message_id, { kind, recordId, fileId });
        return;
      }
      await answer('That button has expired.');
    } finally {
      await answer();
    }
  }
  /** The text and buttons of a menu screen, ready to send. */
  private renderArgs(
    chatId: number,
    name: ScreenName | 'prompts' | 'video' | 'queue',
    page?: number,
  ): [string, Button[][] | undefined] {
    const view =
      name === 'prompts'
        ? this.promptScreen(page)
        : name === 'video'
          ? this.videoScreen(chatId)
          : name === 'queue'
            ? this.queueScreen(chatId)
            : screen(name, { ctx: this.context(chatId), overrides: this.chat(chatId).overrides, page });
    return [view.text, view.buttons];
  }
  private context(chatId?: number): ControlContext {
    const ready = new Set(this.ports.imageModels?.() ?? []);
    return {
      studio: this.ports.draft(),
      models: this.ports.models(),
      // Sorted once here so list numbers, buttons and typed numbers all agree.
      presets: [...this.ports.presets()].sort((a, b) => a.name.localeCompare(b.name)),
      sizes: this.ports.sizes(),
      imageModels: IMAGE_MODEL_IDS.filter(id => ready.has(id)),
      classic: chatId === undefined ? undefined : this.chat(chatId).classic,
    };
  }
  private async change(chatId: number, key: SettingKey, args: string) {
    const chat = this.chat(chatId);
    const result = applySetting(this.context(chatId), chat.overrides, key, args);
    const next: ChatState = { ...chat, overrides: result.overrides };
    if (result.classic === null) delete next.classic;
    else if (result.classic) next.classic = result.classic;
    this.saveChat(chatId, next);
    return result.message;
  }
  private savedPrompts() {
    return (this.ports.savedPrompts?.() ?? []).filter(item => item.text.trim());
  }
  private promptScreen(page = 1): Screen {
    const prompts = this.savedPrompts();
    const back = [{ text: '‹ Back', callback_data: 'm:home' }];
    if (!prompts.length)
      return { text: 'No saved prompts yet. Save some beside the prompt box in Create.', buttons: [back] };
    const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
    const pages = Math.ceil(prompts.length / 8);
    const current = Math.min(Math.max(1, page), pages);
    const start = (current - 1) * 8;
    const shown = prompts.slice(start, start + 8);
    const nav: Button[] = [];
    if (pages > 1) {
      if (current > 1) nav.push({ text: '‹', callback_data: `m:prompts:${current - 1}` });
      nav.push({ text: `${current} / ${pages}`, callback_data: 'noop' });
      if (current < pages) nav.push({ text: '›', callback_data: `m:prompts:${current + 1}` });
    }
    return {
      text: `${shown.map((item, index) => `${start + index + 1}. ${short(item.text, 160)}`).join('\n')}\n\nTap one to make it.`,
      buttons: [
        ...shown.map((item, index) => [
          { text: `${start + index + 1}. ${short(item.text, 36)}`, callback_data: `prompt:${start + index + 1}` },
        ]),
        ...(nav.length ? [nav] : []),
        back,
      ],
    };
  }
  private savedPrompt(chatId: number, choice: string, reply: Reply) {
    const prompts = this.savedPrompts();
    const index = /^\d+$/.test(choice.trim()) ? Number(choice.trim()) - 1 : -1;
    const item = prompts[index];
    if (!item) return reply(prompts.length ? `Pick a number from 1 to ${prompts.length}.` : 'No saved prompts yet.');
    return this.generate(chatId, item.text, reply);
  }
  private videoScreen(chatId: number): Screen {
    const status = this.ports.videoStatus?.();
    const back = [{ text: '‹ Back', callback_data: 'm:home' }];
    if (!this.ports.queueVideo || !status)
      return { text: 'This version of Latent can’t make clips from Telegram.', buttons: [back] };
    const overrides = this.chat(chatId).video ?? {};
    const draft = videoDraftFor(this.ports.videoDraft?.(), overrides, '');
    const button = (label: string, key: string, value: string | number, on: boolean): Button => ({
      text: on ? `✓ ${label}` : label,
      callback_data: `vid:${key}:${value}`,
    });
    return {
      text: `${describeVideo(this.ports.videoDraft?.(), overrides, status.assets)}\n\nSend /video <what happens> to make a clip, or reply to a picture with it to animate that.`,
      buttons: [
        VIDEO_QUALITY.map(item => button(item.name, 'quality', item.profile, item.profile === draft.profile)),
        VIDEO_LENGTHS.map(seconds =>
          button(`${seconds}s`, 'length', seconds, seconds === draft.requestedDurationSeconds),
        ),
        [0, 3, 6].map(index => {
          const size = VIDEO_SIZES[index];
          return button(size.name, 'size', index + 1, size.width === draft.width && size.height === draft.height);
        }),
        back,
      ],
    };
  }
  private queueScreen(chatId: number): Screen {
    const remote = this.remoteJobs();
    const jobs = this.mine(chatId);
    const back = [{ text: '‹ Back', callback_data: 'm:home' }];
    const refresh = { text: '↻ Refresh', callback_data: 'm:queue' };
    const others = this.ports.jobs().filter(job => ['queued', 'running'].includes(job.status)).length - jobs.length;
    const more = others > 0 ? `\n\n${others} more from the PC in the queue too.` : '';
    if (!jobs.length)
      return { text: `Nothing of yours is waiting. Send a prompt to start one.${more}`, buttons: [[refresh, ...back]] };
    const short = (text: string) => (text.length > 30 ? `${text.slice(0, 29)}…` : text);
    return {
      text: `${jobs
        .map(job => {
          const progress =
            job.status === 'running' && job.progressMax
              ? ` ${Math.round((job.progress / job.progressMax) * 100)}%`
              : '';
          return `${job.status === 'running' ? `Making${progress}` : 'Waiting'}: ${remote[job.id].prompt.slice(0, 80)}`;
        })
        .join('\n')}${more}`,
      buttons: [
        ...jobs
          .slice(0, 10)
          .map(job => [{ text: `✖ ${short(remote[job.id].prompt)}`, callback_data: `cancel:${job.id}` }]),
        [refresh, ...back],
      ],
    };
  }
  private changeVideo(chatId: number, key: Parameters<typeof applyVideoSetting>[1], args: string) {
    const chat = this.chat(chatId);
    const result = applyVideoSetting(chat.video ?? {}, key, args);
    this.saveChat(chatId, { ...chat, video: result.overrides });
    return result.message;
  }
  private bestFile(picture: TelegramMessage) {
    const file = picture.photo?.length
      ? picture.photo.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b))
      : picture.document;
    return file?.file_id;
  }
  /** Gets the picture a message carries or replies to into the studio as a source image. */
  private async pictureSource(token: string, chatId: number, picture: TelegramMessage, signal: AbortSignal) {
    const recordId = this.sentRecord(chatId, picture.message_id);
    if (recordId && this.ports.useOutputAsSource && this.ports.record?.(recordId))
      return this.ports.useOutputAsSource(recordId);
    if (!this.ports.importImage) throw new Error('This version of Latent can’t take pictures from Telegram.');
    const file = picture.photo?.length
      ? picture.photo.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b))
      : picture.document;
    if (!file) throw new Error('That message doesn’t have a picture in it.');
    return this.download(token, file, signal);
  }
  private async download(token: string, file: { file_id: string; file_size?: number }, signal: AbortSignal) {
    if (!this.ports.importImage) throw new Error('This version of Latent can’t take pictures from Telegram.');
    if ((file.file_size ?? 0) > DOWNLOAD_LIMIT)
      throw new Error('That picture is over 20 MB, too big for a bot to fetch.');
    const info = await this.call<{ file_path?: string; file_size?: number }>(
      token,
      'getFile',
      { file_id: file.file_id },
      signal,
    );
    if (!info.file_path || (info.file_size ?? 0) > DOWNLOAD_LIMIT)
      throw new Error('Telegram wouldn’t hand over that picture.');
    const response = await this.ports.fetch(`${API}/file/bot${token}/${info.file_path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    if (!response.ok) throw new Error(`Telegram wouldn’t hand over that picture (${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > DOWNLOAD_LIMIT) throw new Error('That picture is over 20 MB.');
    return this.ports.importImage(bytes, 'Picture from Telegram');
  }
  /** The picture an answered question is about. */
  private async askSource(token: string, _chatId: number, ask: Ask, signal: AbortSignal) {
    if (ask.recordId) {
      if (!this.ports.useOutputAsSource || !this.ports.record?.(ask.recordId))
        throw new Error('That picture isn’t on the PC anymore.');
      return this.ports.useOutputAsSource(ask.recordId);
    }
    if (!ask.fileId) throw new Error('I lost track of that picture. Reply to it instead.');
    return this.download(token, { file_id: ask.fileId }, signal);
  }
  private async edit(chatId: number, instruction: string, source: () => Promise<SourceImageAsset>, reply: Reply) {
    if (instruction.length > 4000) return reply('Keep the change under 4000 characters.');
    const profile = this.ports.editProfile?.();
    if (!profile || !this.ports.queueEdit)
      return reply('Changing pictures needs the Qwen Edit files. Get them on the Edit page on the PC first.');
    const blocked = this.ports.blockedReason();
    if (blocked) return reply(`Latent can’t take new edits right now: ${blocked}`);
    let job: GenerationJob;
    try {
      const picture = await source();
      const { width, height } = picture.normalized;
      const parent = picture.originGenerationId ? this.ports.record?.(picture.originGenerationId) : undefined;
      job = await this.ports.queueEdit({
        mode: 'qwen-edit',
        sourceId: picture.id,
        sourceSha256: picture.normalized.sha256,
        operation: 'edit',
        instruction,
        negativePrompt: '',
        settings: { profile, ...qwenWorkingSize(width, height), seed: 'random', resize: 'stretch' },
        output: qwenSameSize(width, height),
        lineage: {
          // Editing an edit carries on its chain, like the Edit page.
          conversationId: parent?.qwenEdit?.lineage.conversationId ?? randomUUID(),
          branchId: parent?.qwenEdit?.lineage.branchId ?? randomUUID(),
          ...(picture.originGenerationId ? { parentRecordId: picture.originGenerationId } : {}),
        },
      });
    } catch (error) {
      return reply(`Couldn’t start that edit: ${message(error)}`);
    }
    return this.track(
      chatId,
      job,
      { prompt: `Edit: ${instruction.slice(0, 290)}`, kind: 'edit', summary: `“${instruction.slice(0, 80)}”` },
      reply,
    );
  }
  private async enhance(chatId: number, recordId: string, reply: Reply) {
    const record = this.ports.record?.(recordId);
    if (!record || !this.ports.useOutputAsSource) return reply('That picture isn’t on the PC anymore.');
    const current = effectiveDraft(this.ports.draft(), this.chat(chatId).overrides, '');
    if (!record.checkpoint && (current.imageModel || !current.checkpointId))
      return reply('Enhance runs on an SDXL model. Pick one in /menu first.');
    const blocked = this.ports.blockedReason();
    if (blocked) return reply(`Latent can’t take new pictures right now: ${blocked}`);
    const maxSide = this.ports.enhanceMaxSide?.() ?? ENHANCE_MAX_SIDE;
    let job: GenerationJob;
    try {
      const source = await this.ports.useOutputAsSource(record.id);
      job = await this.ports.queue(prepareOneClickEnhancement(record, source, current, 2, maxSide));
    } catch (error) {
      return reply(`Couldn’t enhance that one: ${message(error)}`);
    }
    const prompt = (record.resolvedPrompt ?? record.draft.prompt ?? '').slice(0, 280);
    const what = enhancementActionLabel(record, maxSide) === 'Refine image' ? 'Refining' : 'Upscaling and refining';
    return this.track(
      chatId,
      job,
      { prompt: `Enhanced: ${prompt}`, kind: 'enhance', summary: `${what} to ${job.draft.width}×${job.draft.height}` },
      reply,
    );
  }
  /** Makes a picture again with its own settings and a new seed. */
  private async again(chatId: number, recordId: string, reply: Reply) {
    const record = this.ports.record?.(recordId);
    if (!record?.draft || !isCreateImage(record)) return reply('That picture isn’t on the PC anymore.');
    const blocked = this.ports.blockedReason();
    if (blocked) return reply(`Latent can’t take new pictures right now: ${blocked}`);
    const prompt = record.draft.prompt.trim();
    if (!prompt) return reply('That picture has no prompt to reuse.');
    const draft = telegramDraft({ ...structuredClone(record.draft), seed: 'random' }, prompt);
    let job: GenerationJob;
    try {
      job = await this.ports.queue(draft);
    } catch (error) {
      return reply(`Couldn’t queue that: ${message(error)}`);
    }
    return this.track(
      chatId,
      job,
      { prompt: prompt.slice(0, 300), kind: 'image', summary: this.summary(draft) },
      reply,
    );
  }
  private async video(chatId: number, text: string, reply: Reply, source?: () => Promise<SourceImageAsset>) {
    const status = this.ports.videoStatus?.();
    if (!this.ports.queueVideo || !status) return reply('This version of Latent can’t make clips from Telegram.');
    const chat = this.chat(chatId);
    if (!text) {
      if (source) return reply('Tell me what should happen, like: /video she turns and smiles');
      const view = this.videoScreen(chatId);
      return reply(view.text, view.buttons);
    }
    if (text.length > 4000) return reply('That prompt is too long. Keep it under 4000 characters.');
    const { prompt, flags } = splitVideoFlags(text);
    if (!prompt) return reply('Put what happens before any --settings, like: /video waves rolling in --length 8');
    let overrides = chat.video ?? {};
    try {
      for (const flag of flags) overrides = applyVideoSetting(overrides, flag.key, flag.args).overrides;
    } catch (error) {
      return reply(message(error));
    }
    if (!status.canGenerate) return reply(`Can’t make clips right now: ${status.message}`);
    const blocked = this.ports.blockedReason();
    if (blocked) return reply(`Latent can’t take new clips right now: ${blocked}`);
    let job: VideoJob;
    try {
      const picture = source ? await source() : undefined;
      const draft = videoDraftFor(
        this.ports.videoDraft?.(),
        overrides,
        prompt,
        picture && {
          sourceId: picture.id,
          sha256: picture.normalized.sha256,
          width: picture.normalized.width,
          height: picture.normalized.height,
        },
      );
      const missing = qualityMissing(status.assets, draft.profile);
      if (missing) return reply(missing);
      job = await this.ports.queueVideo(draft);
    } catch (error) {
      return reply(`Couldn’t queue that clip: ${message(error)}`);
    }
    const draft = job.video;
    return this.track(
      chatId,
      job,
      {
        prompt: prompt.slice(0, 300),
        kind: 'video',
        summary: `${source ? 'Animating a picture · ' : ''}${qualityName(draft.profile)} · ${job.durationSeconds.toFixed(1)}s · ${draft.width}×${draft.height}. Clips take a few minutes.`,
      },
      reply,
    );
  }
  /** The newest plain Create image that wasn't asked for from Telegram. */
  private lastPcImage() {
    const remote = new Set(this.ports.store.getState<string[]>(REMOTE_IDS_STATE, []));
    return this.ports.records?.().find(record => !remote.has(record.jobId) && isCreateImage(record));
  }
  private async useLast(chatId: number, reply: Reply) {
    const record = this.lastPcImage();
    if (!record) return reply('I couldn’t find a picture made on the PC yet. Make one in Create first.');
    const chat = this.chat(chatId);
    let result;
    try {
      result = settingsFromRecord(this.context(chatId), record);
    } catch (error) {
      return reply(`Couldn’t copy the settings from your last PC picture. ${message(error)}`);
    }
    const next: ChatState = { ...chat, overrides: result.overrides };
    delete next.classic;
    this.saveChat(chatId, next);
    const prompt = record.draft.prompt.trim();
    return reply(
      prompt
        ? `${result.message}\n\nIts prompt: ${prompt.slice(0, 600)}${prompt.length > 600 ? '…' : ''}`
        : result.message,
      prompt ? [[{ text: '🔁 Make it again with that prompt', callback_data: 'last:prompt' }]] : undefined,
    );
  }
  private ahead(jobId: string) {
    const jobs = this.ports.jobs();
    const mine = jobs.find(item => item.id === jobId);
    const ahead = jobs.filter(
      item =>
        item.id !== jobId &&
        (item.status === 'running' || (item.status === 'queued' && (!mine || item.createdAt <= mine.createdAt))),
    ).length;
    return ahead ? `${ahead} ahead of it.` : 'It’s next up.';
  }
  private engineNote() {
    return this.ports.backend().state === 'ready' ? '' : ' The engine isn’t running yet, so it’ll wait for it.';
  }
  private summary(draft: GenerationDraft) {
    const [setup, size] = setupLines(this.context(), draft);
    return `${setup} · ${size}`;
  }
  /** Remembers a new job and posts the live status message that follows it. */
  private async track(chatId: number, job: StudioJob, remote: Omit<RemoteJob, 'chatId' | 'status'>, reply: Reply) {
    this.remember(job.id, { chatId, ...remote });
    const text = this.progressText(job.id);
    const sent = await reply(text, this.statusButtons(job.id));
    const known = this.remoteJobs()[job.id];
    if (!sent?.message_id) return;
    this.shown.set(job.id, { text, at: Date.now() });
    if (known) this.remember(job.id, { ...known, status: sent.message_id });
  }
  private statusButtons(jobId: string): Button[][] {
    return [[{ text: '✖ Cancel', callback_data: `cancel:${jobId}` }]];
  }
  /** "Making it… 45%" with a bar, for the live status message. */
  private progressText(jobId: string) {
    const remote = this.remoteJobs()[jobId];
    const job = this.ports.jobs().find(item => item.id === jobId);
    const verb =
      remote?.kind === 'video'
        ? 'Making the clip'
        : remote?.kind === 'edit'
          ? 'Changing it'
          : remote?.kind === 'enhance'
            ? 'Enhancing it'
            : 'Making it';
    let head: string;
    if (!job || job.status === 'queued') head = `Queued! ${this.ahead(jobId)}${this.engineNote()}`;
    else if (remote?.waitingFaces || job.status === 'completed') head = 'Fixing faces…';
    else if (job.progressMax > 0) {
      const fraction = job.progress / job.progressMax;
      head = `${verb}… ${Math.round(fraction * 100)}%\n${progressBar(fraction)}`;
    } else head = `${verb}…`;
    return remote?.summary ? `${head}\n${remote.summary}` : head;
  }
  /** Moves each live status message along. Runs on the sweep timer. */
  async refresh() {
    if (this.refreshing || !this.settings().enabled) return;
    let token: string | undefined;
    try {
      token = this.token();
    } catch {
      return;
    }
    if (!token) return;
    this.refreshing = true;
    const signal = this.controller?.signal ?? new AbortController().signal;
    try {
      const jobs = this.ports.jobs();
      for (const [id, remote] of Object.entries(this.remoteJobs())) {
        if (!remote.status || remote.retry || this.delivering.has(id)) continue;
        const job = jobs.find(item => item.id === id);
        if (!job || !(['queued', 'running'].includes(job.status) || remote.waitingFaces)) continue;
        const text = this.progressText(id);
        const last = this.shown.get(id);
        if (last && (last.text === text || Date.now() - last.at < STATUS_EVERY_MS)) continue;
        this.shown.set(id, { text, at: Date.now() });
        await this.editText(token, remote.chatId, remote.status, text, this.statusButtons(id), signal).catch(
          () => undefined,
        );
      }
    } finally {
      this.refreshing = false;
    }
  }
  /** Finishes a status message: gone when the result arrives, or the bad news in its place. */
  private async settleStatus(token: string, remote: RemoteJob, jobId: string, signal: AbortSignal, text?: string) {
    this.shown.delete(jobId);
    if (!remote.status) return text ? void (await this.send(token, remote.chatId, text, signal)) : undefined;
    if (text) {
      if (await this.editText(token, remote.chatId, remote.status, text, undefined, signal)) return;
      await this.send(token, remote.chatId, text, signal);
      return;
    }
    await this.call(token, 'deleteMessage', { chat_id: remote.chatId, message_id: remote.status }, signal).catch(
      () => undefined,
    );
  }
  private sentRecord(chatId: number, messageId: number): string | undefined {
    const sent = this.ports.store.getState<Record<string, string>>(SENT_STATE, {});
    const value = sent && typeof sent === 'object' ? sent[`${chatId}:${messageId}`] : undefined;
    return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
  }
  private rememberSent(chatId: number, messageId: number, recordId: string) {
    const sent = this.ports.store.getState<Record<string, string>>(SENT_STATE, {});
    const kept = Object.entries(sent && typeof sent === 'object' ? sent : {}).slice(-(SENT_KEPT - 1));
    this.ports.store.setState(SENT_STATE, Object.fromEntries([...kept, [`${chatId}:${messageId}`, recordId]]));
  }
  private photo(chatId: number, messageId: number): string | undefined {
    const saved = this.ports.store.getState<Record<string, string>>(PHOTOS_STATE, {});
    const value = saved && typeof saved === 'object' ? saved[`${chatId}:${messageId}`] : undefined;
    return typeof value === 'string' && value.length <= 256 ? value : undefined;
  }
  private rememberPhoto(chatId: number, messageId: number, fileId: string) {
    const saved = this.ports.store.getState<Record<string, string>>(PHOTOS_STATE, {});
    const kept = Object.entries(saved && typeof saved === 'object' ? saved : {}).slice(-(ASKS_KEPT - 1));
    this.ports.store.setState(PHOTOS_STATE, Object.fromEntries([...kept, [`${chatId}:${messageId}`, fileId]]));
  }
  private asked(chatId: number, messageId: number): Ask | undefined {
    const saved = this.ports.store.getState<Record<string, Ask>>(ASKS_STATE, {});
    const value = saved && typeof saved === 'object' ? saved[`${chatId}:${messageId}`] : undefined;
    if (!value || typeof value !== 'object' || (value.kind !== 'edit' && value.kind !== 'video')) return undefined;
    if (value.recordId !== undefined && !/^[a-f0-9]{32}$/.test(value.recordId)) return undefined;
    return value;
  }
  private rememberAsk(chatId: number, messageId: number, ask: Ask) {
    const saved = this.ports.store.getState<Record<string, Ask>>(ASKS_STATE, {});
    const kept = Object.entries(saved && typeof saved === 'object' ? saved : {}).slice(-(ASKS_KEPT - 1));
    const clean: Ask = {
      kind: ask.kind,
      ...(ask.recordId ? { recordId: ask.recordId } : {}),
      ...(ask.fileId ? { fileId: ask.fileId } : {}),
    };
    this.ports.store.setState(ASKS_STATE, Object.fromEntries([...kept, [`${chatId}:${messageId}`, clean]]));
  }
  private engineText() {
    const backend = this.ports.backend();
    const jobs = this.ports.jobs();
    const running = jobs.filter(job => job.status === 'running').length;
    const queued = jobs.filter(job => job.status === 'queued').length;
    const engine =
      backend.state === 'ready' ? 'The engine is running.' : `The engine: ${backend.message || backend.state}`;
    return `${engine}\n${running} running, ${queued} waiting in the queue.`;
  }
  private mine(chatId: number) {
    const remote = this.remoteJobs();
    return this.ports
      .jobs()
      .filter(job => remote[job.id]?.chatId === chatId && ['queued', 'running'].includes(job.status));
  }
  private async cancelLatest(chatId: number, reply: Reply) {
    const latest = this.mine(chatId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest) return reply('Nothing of yours to cancel.');
    try {
      await this.ports.cancel(latest.id);
      // The status message says "Cancelled." once the queue lets go of it.
      if (!this.remoteJobs()[latest.id]?.status) await reply('Cancelling your latest one.');
    } catch (error) {
      await reply(`Couldn’t cancel it: ${message(error)}`);
    }
  }
  private async generate(chatId: number, text: string, reply: Reply) {
    if (!text) return reply('Send a prompt after /gen, or just send the prompt by itself.');
    if (text.length > 4000) return reply('That prompt is too long. Keep it under 4000 characters.');
    const { prompt, flags } = splitPromptFlags(text);
    if (!prompt) return reply('Put the prompt before any --settings, like: a red fox --steps 30');
    const chat = this.chat(chatId);
    const ctx = this.context(chatId);
    let overrides = chat.overrides;
    try {
      for (const flag of flags) overrides = applySetting(ctx, overrides, flag.key, flag.args).overrides;
    } catch (error) {
      return reply(message(error));
    }
    this.saveChat(chatId, { ...chat, lastPrompt: text });
    const blocked = this.ports.blockedReason();
    if (blocked) return reply(`Latent can’t take new pictures right now: ${blocked}`);
    const draft = effectiveDraft(ctx.studio, overrides, prompt);
    let job: GenerationJob;
    try {
      job = await this.ports.queue(draft);
    } catch (error) {
      return reply(`Couldn’t queue that: ${message(error)}`);
    }
    return this.track(
      chatId,
      job,
      { prompt: prompt.slice(0, 300), kind: 'image', summary: this.summary(draft) },
      reply,
    );
  }
  /** The pictures a finished job leaves behind, without the in-between hires and face stages. */
  private finished(jobId: string) {
    const records = this.ports.store.recordsForJob(jobId);
    const done = records.filter(record => record.outputRole !== 'base' && record.outputRole !== 'face-pass');
    return done.length ? done : records;
  }
  /** Sends a finished job, and keeps it for another try when the connection drops part way. */
  private async sendResult(job: StudioJob, remote: RemoteJob) {
    this.delivering.add(job.id);
    let sent = remote.retry?.sent ?? 0;
    try {
      await this.deliver(job, remote, sent, () => sent++);
      this.forget(job.id);
    } catch (error) {
      const attempts = (remote.retry?.attempts ?? 0) + 1;
      const again = attempts < DELIVERY_ATTEMPTS && !this.disposed;
      this.ports.log(
        `Telegram delivery${again ? `, trying again in ${(RETRY_DELAY_MS * attempts) / 1000}s` : ', giving up'}: ${this.redact(message(error))}`,
      );
      if (again)
        this.remember(job.id, {
          ...remote,
          waitingFaces: false,
          retry: { attempts, at: Date.now() + RETRY_DELAY_MS * attempts, sent },
        });
      else this.forget(job.id);
    } finally {
      this.delivering.delete(job.id);
    }
  }
  private async deliver(job: StudioJob, remote: RemoteJob, skip = 0, onSent: () => void = () => undefined) {
    const token = this.token();
    if (!token || !this.settings().enabled) return;
    const signal = this.controller?.signal ?? new AbortController().signal;
    if (job.status === 'cancelled') return this.settleStatus(token, remote, job.id, signal, 'Cancelled.');
    if (job.status === 'failed')
      return this.settleStatus(
        token,
        remote,
        job.id,
        signal,
        `That one didn’t work: ${job.error || 'the queue on the PC has the details.'}`,
      );
    if (isVideoJob(job)) {
      await this.deliverVideo(token, job, remote, signal);
      return this.settleStatus(token, remote, job.id, signal);
    }
    if (!isImageJob(job)) return;
    const jobs = this.ports.jobs();
    // A face-fixed copy replaces its original; anything without one keeps the original.
    const pictures = this.finished(job.id)
      .flatMap(record => {
        const childId = job.autoFaceResults?.[record.id]?.jobId;
        const child = childId && jobs.find(item => item.id === childId);
        const fixed = child && child.status === 'completed' ? this.finished(child.id) : [];
        return fixed.length ? fixed : [record];
      })
      .slice(0, 10);
    if (!pictures.length)
      return this.settleStatus(token, remote, job.id, signal, 'Done, but I couldn’t find the saved picture.');
    await this.call(token, 'sendChatAction', { chat_id: remote.chatId, action: 'upload_photo' }, signal).catch(
      () => undefined,
    );
    for (const [index, record] of pictures.entries()) {
      if (index < skip) continue;
      const bytes = await this.ports.readOutput(record);
      const caption =
        index === 0
          ? `${remote.prompt.slice(0, 900)}\nSeed ${record.actualSeed} · ${record.width}×${record.height}`
          : '';
      const sent = await this.upload(
        token,
        remote.chatId,
        bytes,
        `latent-${record.id}.png`,
        caption,
        signal,
        this.pictureButtons(record),
      );
      if (sent?.message_id) this.rememberSent(remote.chatId, sent.message_id, record.id);
      onSent();
    }
    await this.settleStatus(token, remote, job.id, signal);
  }
  /** Sends the untouched PNG as a file, since Telegram squashes photos. */
  private async sendFile(
    token: string,
    chatId: number,
    record: GenerationRecord,
    replyTo: number | undefined,
    signal: AbortSignal,
  ) {
    let bytes: Buffer;
    try {
      bytes = await this.ports.readOutput(record);
    } catch {
      await this.send(token, chatId, 'I couldn’t find that picture’s file on the PC.', signal);
      return;
    }
    if (bytes.byteLength > UPLOAD_LIMIT) {
      await this.send(token, chatId, 'That file is over 50 MB, too big for Telegram.', signal);
      return;
    }
    await this.call(token, 'sendChatAction', { chat_id: chatId, action: 'upload_document' }, signal).catch(
      () => undefined,
    );
    const data = new FormData();
    data.set('chat_id', String(chatId));
    if (replyTo)
      data.set('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
    // Without this, Telegram may still turn a picture file into a photo.
    data.set('disable_content_type_detection', 'true');
    data.set('document', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), `latent-${record.id}.png`);
    await this.call(token, 'sendDocument', data, signal, 120_000);
  }
  /** The buttons under every picture the bot sends. */
  private pictureButtons(record: GenerationRecord): Button[][] {
    const fresh = this.ports.record?.(record.id) ?? record;
    const create = Boolean(fresh.draft) && isCreateImage(fresh);
    return [
      [
        ...(create ? [{ text: '🔁 Again', callback_data: `again:${record.id}` }] : []),
        { text: '✨ Enhance', callback_data: `enh:${record.id}` },
        { text: '📎 File', callback_data: `file:${record.id}` },
      ],
      [
        { text: '✏️ Change', callback_data: 'ask:edit' },
        ...(this.ports.queueVideo ? [{ text: '🎬 Animate', callback_data: 'ask:vid' }] : []),
        ...(fresh.draft ? [{ text: '⚙️ Settings', callback_data: `info:${record.id}` }] : []),
      ],
    ];
  }
  private async deliverVideo(token: string, job: VideoJob, remote: RemoteJob, signal: AbortSignal) {
    const recordId = job.outputIds[0];
    if (!recordId || !this.ports.readVideo)
      return this.send(token, remote.chatId, 'The clip is done, but I couldn’t find the saved file.', signal);
    const bytes = await this.ports.readVideo(recordId);
    if (bytes.byteLength > UPLOAD_LIMIT)
      return this.send(
        token,
        remote.chatId,
        `The clip is done, but at ${Math.round(bytes.byteLength / 1024 / 1024)} MB it's too big for Telegram. It's on the studio's Video page.`,
        signal,
      );
    const caption = `${remote.prompt.slice(0, 900)}\nSeed ${job.actualSeed} · ${job.durationSeconds.toFixed(1)}s`;
    const form = (field: string) => {
      const data = new FormData();
      data.set('chat_id', String(remote.chatId));
      data.set('caption', caption);
      if (field === 'video') data.set('supports_streaming', 'true');
      data.set(field, new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }), `latent-${recordId}.mp4`);
      return data;
    };
    try {
      await this.call(token, 'sendVideo', form('video'), signal, 300_000);
    } catch (error) {
      if (signal.aborted || !(error instanceof TelegramApiError)) throw error;
      await this.call(token, 'sendDocument', form('document'), signal, 300_000);
    }
  }
  private async upload(
    token: string,
    chatId: number,
    bytes: Buffer,
    filename: string,
    caption: string,
    signal: AbortSignal,
    buttons?: Button[][],
  ): Promise<{ message_id?: number } | undefined> {
    const form = (field: string) => {
      const data = new FormData();
      data.set('chat_id', String(chatId));
      if (caption) data.set('caption', caption);
      if (buttons) data.set('reply_markup', JSON.stringify({ inline_keyboard: buttons }));
      data.set(field, new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename);
      return data;
    };
    try {
      return await this.call(token, 'sendPhoto', form('photo'), signal, 120_000);
    } catch (error) {
      // Photos are capped at 10 MB and limited dimensions; a document keeps the full PNG instead.
      if (signal.aborted || !(error instanceof TelegramApiError)) throw error;
      return await this.call(token, 'sendDocument', form('document'), signal, 120_000);
    }
  }
  private chat(chatId: number): ChatState {
    const saved = this.ports.store.getState<Record<string, ChatState>>(CHATS_STATE, {})[String(chatId)];
    return saved && typeof saved === 'object' ? { ...saved, overrides: saved.overrides ?? {} } : { overrides: {} };
  }
  private saveChat(chatId: number, value: ChatState) {
    const chats = this.ports.store.getState<Record<string, ChatState>>(CHATS_STATE, {});
    this.ports.store.setState(CHATS_STATE, { ...chats, [String(chatId)]: value });
  }
  private remoteJobs(): Record<string, RemoteJob> {
    const saved = this.ports.store.getState<Record<string, RemoteJob>>(JOBS_STATE, {});
    return saved && typeof saved === 'object' ? saved : {};
  }
  private remember(id: string, remote: RemoteJob) {
    const ids = this.ports.store.getState<string[]>(REMOTE_IDS_STATE, []);
    const known = Array.isArray(ids) ? ids.filter(item => typeof item === 'string' && item !== id) : [];
    this.ports.store.setState(REMOTE_IDS_STATE, [...known.slice(-(REMOTE_IDS_KEPT - 1)), id]);
    const live = new Set(this.ports.jobs().map(job => job.id));
    const kept = Object.entries(this.remoteJobs()).filter(([jobId]) => jobId !== id && live.has(jobId));
    this.ports.store.setState(JOBS_STATE, Object.fromEntries([...kept.slice(-200), [id, remote]]));
  }
  private forget(id: string) {
    const remote = this.remoteJobs();
    delete remote[id];
    this.ports.store.setState(JOBS_STATE, remote);
  }
}
