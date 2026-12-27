import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_DRAFT, DEFAULT_SETTINGS } from '../shared/defaults';
import { draftSchema, parseSettingsPatch, settingsSchema } from '../shared/validation';
import type {
  AppSettings,
  GenerationDraft,
  StudioJob,
  GenerationRecord,
  Preset,
  StoredGenerationRecord,
} from '../shared/types';
import { redactDynamicPromptDraft } from '../shared/dynamic-prompt-recipe';
import { restoreTriggerResolution } from '../shared/trigger-resolution';
import { previewSelectionIdSchema } from '../shared/history-selection';

const validJobId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
function jobIdentity(job: StudioJob): void {
  if (
    !job ||
    !validJobId(job.id) ||
    !Number.isFinite(Date.parse(job.createdAt)) ||
    (job.kind !== undefined && job.kind !== 'image' && job.kind !== 'video')
  )
    throw new Error('Invalid job identity.');
}
function encodeReceipt(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('A serializable job execution receipt is required.');
  return encoded;
}
/** The engine graphs inside a saved record. They stay in the database and are read only when a record is saved again. */
const WITHOUT_GRAPHS =
  "json_remove(value,'$.workflow','$.advancedImage.workflow','$.controlNet.plan.workflow','$.qwenEdit.plan.workflow')";
/** Tests freeze cached rows so any caller that edits a shared record fails loudly instead of corrupting the cache. */
const freezeCached = Boolean(process.env.VITEST);
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
export class StudioStore {
  private db: DatabaseSync;
  /** Parsed once and kept in step with every write, so reads never re-parse the whole library. */
  private recordCache?: {
    list: GenerationRecord[];
    byId: Map<string, GenerationRecord>;
    rowTime: Map<string, string>;
    byJob?: Map<string, GenerationRecord[]>;
  };
  /** Engine fingerprints by hash. Thousands of images share a handful, so each is stored and parsed once. */
  private identityData = new Map<string, unknown>();
  /** Checkpoints, LoRAs and other parts that thousands of pictures repeat word for word, held once each. */
  private repeated = new Map<string, unknown>();
  private settingsCache?: AppSettings;
  private presetCache?: Preset[];
  /** Bumps whenever the image library changes, so callers can skip work when it has not. */
  recordsRevision = 0;
  presetsRevision = 0;
  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS video_records (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS presets (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_metadata (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_identities (sha256 TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    // The Darkroom look is dark with an amber accent. Move existing studios over once; Settings can switch back.
    if (!this.getState('darkroomLook', false)) {
      const stored = this.getState<Record<string, unknown> | null>('settings', null);
      if (stored) this.setState('settings', { ...stored, theme: 'dark', accent: 'amber' });
      this.setState('darkroomLook', true);
    }
  }
  getState<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM state WHERE key=?').get(key);
    return row ? (JSON.parse(String(row.value)) as T) : structuredClone(fallback);
  }
  /** The stored text for `key`, unparsed, so callers can tell cheaply whether it changed. */
  stateText(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM state WHERE key=?').get(key);
    return row ? String(row.value) : undefined;
  }
  takeState(key: string): unknown {
    const row = this.db.prepare('DELETE FROM state WHERE key=? RETURNING value').get(key);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  setState(key: string, value: unknown) {
    if (key === 'settings') this.settingsCache = undefined;
    this.db
      .prepare('INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
  }
  settings(): AppSettings {
    if (!this.settingsCache) {
      const stored = this.getState<Partial<AppSettings>>('settings', {});
      // Settings written by a newer version may name options this one doesn't know; skip them instead of failing to open.
      const saved = Object.fromEntries(
        Object.entries(stored).filter(([key]) => key in settingsSchema.shape),
      ) as Partial<AppSettings>;
      // People who used Latent before Simple mode existed keep the full Create panel they know.
      const legacy = Object.keys(saved).length && !saved.createMode ? { createMode: 'advanced' as const } : {};
      const parsed = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...saved, ...legacy });
      this.settingsCache = parsed.success ? parsed.data : settingsSchema.parse(DEFAULT_SETTINGS);
    }
    return structuredClone(this.settingsCache);
  }
  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const settings = settingsSchema.parse({ ...this.settings(), ...parseSettingsPatch(patch) });
    this.setState('settings', settings);
    this.saveDraft(this.draft());
    return settings;
  }
  draft(): GenerationDraft {
    const saved = this.getState<Partial<GenerationDraft> | null>('draft', null);
    if (saved === null) return draftSchema.parse(DEFAULT_DRAFT);
    return draftSchema.parse(
      restoreTriggerResolution({
        ...DEFAULT_DRAFT,
        ...saved,
        triggerResolutionVersion: saved.triggerResolutionVersion,
      }),
    );
  }
  saveDraft(draft: GenerationDraft) {
    const validated = draftSchema.parse(draft);
    const settings = this.settings();
    const remembered = redactDynamicPromptDraft(
      validated,
      settings.rememberPositivePrompt,
      settings.rememberNegativePrompt,
    );
    if (!settings.rememberPositivePrompt) remembered.promptTriggerSpans = undefined;
    if (remembered.regionalPrompts && (!settings.rememberPositivePrompt || !settings.rememberNegativePrompt)) {
      remembered.regionalPrompts = {
        settings: {
          ...remembered.regionalPrompts.settings,
          regions: remembered.regionalPrompts.settings.regions.map(region => ({
            ...region,
            positivePrompt: settings.rememberPositivePrompt ? region.positivePrompt : '',
            negativePrompt: settings.rememberNegativePrompt ? region.negativePrompt : '',
          })),
        },
      };
    }
    this.setState('draft', remembered);
  }
  jobs(): StudioJob[] {
    return this.db
      .prepare('SELECT value FROM jobs ORDER BY created_at ASC')
      .all()
      .map(row => JSON.parse(String(row.value)) as StudioJob);
  }
  saveJob(job: StudioJob) {
    this.db
      .prepare('INSERT INTO jobs(id,created_at,value) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(job.id, job.createdAt, JSON.stringify(job));
  }
  /** New acceptance only: a repeated identity must never rewind a later queue or execution receipt. */
  acceptJob(job: StudioJob, context: unknown, order: string[]): void {
    jobIdentity(job);
    if (
      !Array.isArray(order) ||
      order.some(id => !validJobId(id)) ||
      new Set(order).size !== order.length ||
      !order.includes(job.id)
    )
      throw new Error('Invalid job queue order.');
    const encodedJob = encodeReceipt(job),
      encodedContext = encodeReceipt(context),
      encodedOrder = JSON.stringify(order);
    this.jobTransaction(() => {
      if (
        this.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(job.id) ||
        this.db.prepare('SELECT 1 FROM state WHERE key=?').get(`execution:${job.id}`)
      )
        throw new Error('This job identity already has a saved job or execution receipt. The original was preserved.');
      if (order.some(id => id !== job.id && !this.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(id)))
        throw new Error('The queue contains an unknown job.');
      this.db.prepare('INSERT INTO jobs(id,created_at,value) VALUES(?,?,?)').run(job.id, job.createdAt, encodedJob);
      this.db.prepare('INSERT INTO state(key,value) VALUES(?,?)').run(`execution:${job.id}`, encodedContext);
      this.db
        .prepare('INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('queue-order', encodedOrder);
    });
  }
  /** Submission and finalization transitions update an accepted job and its opaque, versioned receipt together. */
  saveJobContext(job: StudioJob, context: unknown): void {
    jobIdentity(job);
    const encodedJob = encodeReceipt(job),
      encodedContext = encodeReceipt(context);
    this.jobTransaction(() => {
      const row = this.db.prepare('SELECT created_at,value FROM jobs WHERE id=?').get(job.id);
      if (!row) throw new Error('Accept the job before saving its execution receipt.');
      const previous = JSON.parse(String(row.value)) as StudioJob;
      if (
        !previous ||
        previous.id !== job.id ||
        row.created_at !== job.createdAt ||
        previous.createdAt !== job.createdAt ||
        (previous.kind ?? 'image') !== (job.kind ?? 'image')
      )
        throw new Error('The saved job identity differs. The original was preserved.');
      this.db.prepare('UPDATE jobs SET value=? WHERE id=?').run(encodedJob, job.id);
      this.db
        .prepare('INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(`execution:${job.id}`, encodedContext);
    });
  }
  private jobTransaction(action: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      action();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Every image, newest first. The array and its records are shared: copy before changing anything. */
  records(): readonly GenerationRecord[] {
    return this.loadRecords().list;
  }
  record(id: string): GenerationRecord | undefined {
    return this.loadRecords().byId.get(id);
  }
  /** A job's images, newest first. */
  recordsForJob(jobId: string): GenerationRecord[] {
    const cache = this.loadRecords();
    if (!cache.byJob) {
      cache.byJob = new Map();
      for (const record of cache.list) {
        const list = cache.byJob.get(record.jobId);
        if (list) list.push(record);
        else cache.byJob.set(record.jobId, [record]);
      }
    }
    return [...(cache.byJob.get(jobId) ?? [])];
  }
  /** One whole saved record with its engine graphs, straight from the database. The caller owns the copy. */
  storedRecord(id: string): StoredGenerationRecord | undefined {
    const row = this.db.prepare('SELECT value FROM records WHERE id=?').get(id);
    return row ? (this.decodeRecord(String(row.value)) as StoredGenerationRecord) : undefined;
  }
  private loadRecords() {
    if (!this.recordCache) {
      this.shareRecordIdentities();
      const rows = this.db
        .prepare(`SELECT id,created_at,${WITHOUT_GRAPHS} AS value FROM records ORDER BY created_at DESC, id DESC`)
        .all();
      const list = rows.map(row => this.shareRepeats(this.decodeRecord(String(row.value))));
      this.useSharedIdentityObjects(list);
      if (freezeCached) for (const record of list) deepFreeze(record);
      this.recordCache = {
        list,
        byId: new Map(list.map(record => [record.id, record])),
        rowTime: new Map(list.map((record, i) => [record.id, String(rows[i].created_at)])),
      };
    }
    return this.recordCache;
  }
  /** Swaps a listed record's repeated parts for one shared copy. Sending the list to the window keeps the sharing. */
  private shareRepeats(record: GenerationRecord): GenerationRecord {
    const share = <T>(value: T): T => {
      if (!value || typeof value !== 'object') return value;
      const text = JSON.stringify(value);
      if (!this.repeated.has(text)) this.repeated.set(text, value);
      return this.repeated.get(text) as T;
    };
    record.checkpoint = share(record.checkpoint);
    if (Array.isArray(record.loras)) record.loras = record.loras.map(share);
    const { draft, dynamicPromptRecipe: recipe } = record;
    if (!draft) return record;
    draft.regionalPrompts = share(draft.regionalPrompts);
    draft.triggerWords = share(draft.triggerWords);
    draft.assetHashes = share(draft.assetHashes);
    // The same wildcard choices are saved on the draft and on the picture.
    const frozen = draft.dynamicPrompts?.frozen;
    if (frozen && recipe && JSON.stringify(frozen) === JSON.stringify(recipe)) draft.dynamicPrompts!.frozen = recipe;
    return record;
  }
  previewSelectionId(): string | null {
    const parsed = previewSelectionIdSchema.safeParse(this.getState('preview.selectedRecordId', null));
    return parsed.success ? parsed.data : null;
  }
  savePreviewSelection(recordId: string | null): void {
    const id = previewSelectionIdSchema.parse(recordId);
    if (id !== null && !this.db.prepare('SELECT 1 FROM records WHERE id=?').get(id))
      throw new Error('This image is no longer in your history. Select another image to remember its preview.');
    this.setState('preview.selectedRecordId', id);
  }
  /**
   * Each image used to carry its own 5–6 KB copy of the engine fingerprint, about a third of the
   * library. The fingerprint now lives once in runtime_identities and records point at it by hash.
   */
  private encodeRecord(record: StoredGenerationRecord): string {
    const identity = record.runtimeIdentity;
    if (!identity?.data || typeof identity.sha256 !== 'string') return JSON.stringify(record);
    const data = JSON.stringify(identity.data);
    const stored = this.db.prepare('SELECT value FROM runtime_identities WHERE sha256=?').get(identity.sha256);
    if (!stored) this.db.prepare('INSERT INTO runtime_identities(sha256,value) VALUES(?,?)').run(identity.sha256, data);
    else if (String(stored.value) !== data) return JSON.stringify(record); // Same hash, other bytes: keep it inline.
    const { data: _data, ...pointer } = identity;
    return JSON.stringify({ ...record, runtimeIdentity: pointer });
  }
  private decodeRecord(text: string): GenerationRecord {
    const record = JSON.parse(text) as GenerationRecord;
    const identity = record.runtimeIdentity as Partial<NonNullable<GenerationRecord['runtimeIdentity']>> | undefined;
    if (identity && identity.data === undefined) {
      const data = identity.sha256 ? this.sharedIdentity(identity.sha256) : undefined;
      if (data === undefined) delete record.runtimeIdentity;
      else record.runtimeIdentity = { ...identity, data } as GenerationRecord['runtimeIdentity'];
    }
    return record;
  }
  private sharedIdentity(sha256: string): unknown {
    if (!this.identityData.has(sha256)) {
      const row = this.db.prepare('SELECT value FROM runtime_identities WHERE sha256=?').get(sha256);
      if (!row) return undefined;
      this.identityData.set(sha256, JSON.parse(String(row.value)));
    }
    return this.identityData.get(sha256);
  }
  /** One-time move of older records' inline fingerprints into the shared table. */
  private shareRecordIdentities() {
    if (this.getState('records.sharedIdentities', false)) return;
    const rows = this.db.prepare('SELECT id,value FROM records ORDER BY created_at DESC, id DESC').all();
    const list = rows.map(row => this.decodeRecord(String(row.value)) as StoredGenerationRecord);
    this.jobTransaction(() => {
      // Where one hash was saved with differing bytes, the most common version becomes the shared one.
      const counts = new Map<string, Map<string, number>>();
      for (const record of list) {
        const identity = record.runtimeIdentity;
        if (!identity?.data) continue;
        const versions = counts.get(identity.sha256) ?? new Map<string, number>();
        const data = JSON.stringify(identity.data);
        versions.set(data, (versions.get(data) ?? 0) + 1);
        counts.set(identity.sha256, versions);
      }
      const insert = this.db.prepare('INSERT OR IGNORE INTO runtime_identities(sha256,value) VALUES(?,?)');
      for (const [sha256, versions] of counts) insert.run(sha256, [...versions].sort((a, b) => b[1] - a[1])[0][0]);
      rows.forEach((row, i) => {
        const record = list[i];
        if (!record.runtimeIdentity?.data || !String(row.value).includes('"data"')) return;
        const encoded = this.encodeRecord(record);
        if (encoded.length < String(row.value).length)
          this.db.prepare('UPDATE records SET value=? WHERE id=?').run(encoded, String(row.id));
      });
      this.setState('records.sharedIdentities', true);
    });
  }
  /** Records with the same fingerprint share one object, which also keeps window updates small. */
  private useSharedIdentityObjects(list: GenerationRecord[]) {
    for (const record of list) {
      const identity = record.runtimeIdentity;
      if (!identity?.data) continue;
      const shared = this.sharedIdentity(identity.sha256);
      if (shared === identity.data) continue;
      if (shared !== undefined && JSON.stringify(shared) === JSON.stringify(identity.data))
        record.runtimeIdentity = { ...identity, data: shared as typeof identity.data };
    }
  }
  saveRecord(record: StoredGenerationRecord) {
    const encoded = this.encodeRecord(record);
    this.db
      .prepare(
        'INSERT INTO records(id,job_id,created_at,value) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(record.id, record.jobId, record.createdAt, encoded);
    this.recordsRevision++;
    const cache = this.recordCache;
    if (!cache) return;
    // A private copy, so later edits to the caller's object cannot leak into the cache.
    const saved = this.db.prepare(`SELECT ${WITHOUT_GRAPHS} AS value FROM records WHERE id=?`).get(record.id)!;
    const cached = this.shareRepeats(this.decodeRecord(String(saved.value)));
    cache.byJob = undefined;
    if (freezeCached) deepFreeze(cached);
    const existing = cache.byId.get(record.id);
    cache.byId.set(record.id, cached);
    // Each change makes a new list, so callers that cache by array identity see the change.
    if (existing) {
      // An update keeps the row's original created_at, so the record keeps its place.
      cache.list = cache.list.map(item => (item === existing ? cached : item));
      return;
    }
    cache.rowTime.set(record.id, record.createdAt);
    const newer = (id: string) => {
      const time = cache.rowTime.get(id)!;
      return time > record.createdAt || (time === record.createdAt && id > record.id);
    };
    let at = 0;
    while (at < cache.list.length && newer(cache.list[at].id)) at++;
    cache.list = [...cache.list.slice(0, at), cached, ...cache.list.slice(at)];
  }
  videoRecords(): unknown[] {
    return this.db
      .prepare('SELECT id,value FROM video_records ORDER BY created_at DESC,id DESC')
      .all()
      .map(row => {
        try {
          const value = JSON.parse(String(row.value));
          return value?.id === String(row.id) ? value : { id: String(row.id), invalidRecordId: true };
        } catch {
          return { id: String(row.id), invalidJson: true };
        }
      });
  }
  videoRecord(id: string): unknown | null {
    const row = this.db.prepare('SELECT value FROM video_records WHERE id=?').get(id);
    if (!row) return null;
    try {
      const value = JSON.parse(String(row.value));
      return value?.id === id ? value : { id, invalidRecordId: true };
    } catch {
      return { id, invalidJson: true };
    }
  }
  saveVideoRecord(id: string, jobId: string, createdAt: string, value: unknown): void {
    if (!/^[a-f0-9]{32}$/.test(id) || !jobId || !Number.isFinite(Date.parse(createdAt)))
      throw new Error('Invalid saved video identity.');
    const encoded = JSON.stringify(value);
    if (!encoded) throw new Error('A video record is required.');
    this.db
      .prepare('INSERT INTO video_records(id,job_id,created_at,value) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(id, jobId, createdAt, encoded);
    const row = this.db.prepare('SELECT job_id,created_at,value FROM video_records WHERE id=?').get(id)!;
    if (
      row.job_id !== jobId ||
      row.created_at !== createdAt ||
      !isDeepStrictEqual(JSON.parse(String(row.value)), JSON.parse(encoded))
    )
      throw new Error('This video identity already has a different saved record. The original was preserved.');
  }
  presets(): Preset[] {
    this.presetCache ??= this.db
      .prepare('SELECT value FROM presets ORDER BY id')
      .all()
      .map(row => JSON.parse(String(row.value)) as Preset);
    return structuredClone(this.presetCache);
  }
  savePreset(preset: Preset) {
    if (!preset.id || !preset.name.trim() || preset.name.length > 80)
      throw new Error('Give the preset a name up to 80 characters.');
    const validated = { ...preset, draft: draftSchema.parse(preset.draft) };
    this.db
      .prepare('INSERT INTO presets(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(preset.id, JSON.stringify(validated));
    this.presetCache = undefined;
    this.presetsRevision++;
  }
  deletePreset(id: string) {
    this.db.prepare('DELETE FROM presets WHERE id=?').run(id);
    this.presetCache = undefined;
    this.presetsRevision++;
  }
  modelMetadata<T extends object>(id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM model_metadata WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }
  saveModelMetadata(id: string, value: object) {
    this.db
      .prepare('INSERT INTO model_metadata(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(id, JSON.stringify(value));
  }
  close() {
    this.db.close();
  }
}
