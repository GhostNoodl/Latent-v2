import type { AppSnapshot, GenerationRecord, StudioJob } from '../shared/types';
import type { SnapshotChanges } from '../shared/snapshot-changes';

/** Everything except the three lists that can grow large; those have cheaper change tracking. */
export type LightSnapshot = Omit<AppSnapshot, 'history' | 'jobs' | 'presets'>;
export interface SnapshotSources {
  light(): LightSnapshot;
  history(): AppSnapshot['history'];
  /** Changes whenever `history()` would. */
  historyRevision(): string;
  presets(): AppSnapshot['presets'];
  presetsRevision(): number;
  jobs: {
    jobs(): StudioJob[];
    /** The same jobs without copying; only read and serialized here, never kept. */
    list?(): readonly StudioJob[];
    jobOrder(): string[];
    jobSnapshot(id: string): StudioJob | undefined;
    takeChangedJobIds(): Set<string>;
  };
}
/** Wildcard lists can be megabytes, saved sources hundreds of KB; both return one object per saved version. */
const STABLE_FIELDS = new Set(['wildcards', 'sourceImages', 'hiddenJobIds']);
/** Every few seconds all jobs are compared, in case one changed without saying so. */
const JOB_RECHECK_MS = 5000;

/**
 * Works out what to push to the window: only what changed since its last copy. Small fields are
 * compared directly, the image library and presets carry revision numbers, and jobs are tracked
 * one by one, so a progress tick sends one job instead of re-reading and re-sending the studio.
 */
export class SnapshotSender {
  private fields = new Map<string, string>();
  /** Fields that hand back the same object until they change: skip re-reading them when unchanged. */
  private stable = new Map<string, unknown>();
  private historyRevision = '';
  private presetsRevision = -1;
  private jobOrder = '';
  private jobs = new Map<string, string>();
  private jobsCheckedAt = 0;
  /** The image records the window holds, by id, as the very objects it was sent. */
  private historySent = new Map<string, GenerationRecord>();
  constructor(
    private readonly sources: SnapshotSources,
    private readonly now: () => number = Date.now,
  ) {}
  snapshot(): AppSnapshot {
    return {
      ...this.sources.light(),
      history: this.sources.history(),
      jobs: this.sources.jobs.jobs(),
      presets: this.sources.presets(),
    };
  }
  /** Records a full snapshot the window now holds as the new baseline. */
  remember(value: AppSnapshot): AppSnapshot {
    const { history, jobs, presets: _presets, ...light } = value;
    this.fields.clear();
    this.stable.clear();
    for (const [key, field] of Object.entries(light)) {
      this.fields.set(key, JSON.stringify(field));
      if (STABLE_FIELDS.has(key)) this.stable.set(key, field);
    }
    this.historyRevision = this.sources.historyRevision();
    this.rememberHistory(history);
    this.presetsRevision = this.sources.presetsRevision();
    this.rememberJobs(jobs);
    this.sources.jobs.takeChangedJobIds();
    return value;
  }
  patch(): SnapshotChanges | undefined {
    const { sources } = this;
    const patch: SnapshotChanges = {};
    let changed = false;
    for (const [key, field] of Object.entries(sources.light())) {
      if (STABLE_FIELDS.has(key)) {
        if (this.stable.get(key) === field) continue;
        this.stable.set(key, field);
      }
      const serialized = JSON.stringify(field);
      if (this.fields.get(key) === serialized) continue;
      this.fields.set(key, serialized);
      (patch as Record<string, unknown>)[key] = field;
      changed = true;
    }
    if (this.historyRevision !== sources.historyRevision()) {
      this.historyRevision = sources.historyRevision();
      const history = sources.history();
      // Records are shared objects that are replaced, never edited, so a different object is a
      // changed record. A new picture sends itself plus the id order, not the whole library.
      const updates = history.filter(record => this.historySent.get(record.id) !== record);
      if (!this.historySent.size || updates.length > history.length / 2) patch.history = history;
      else {
        patch.historyUpdates = updates;
        patch.historyOrder = history.map(record => record.id);
      }
      this.rememberHistory(history);
      changed = true;
    }
    if (this.presetsRevision !== sources.presetsRevision()) {
      this.presetsRevision = sources.presetsRevision();
      patch.presets = sources.presets();
      changed = true;
    }
    const dirty = sources.jobs.takeChangedJobIds();
    const order = sources.jobs.jobOrder();
    if (order.join(',') !== this.jobOrder) {
      // A job arrived, left or moved: send the new order plus new and changed jobs, not the whole list.
      const updates: StudioJob[] = [];
      for (const id of order) {
        if (this.jobs.has(id) && !dirty.has(id)) continue;
        const job = sources.jobs.jobSnapshot(id);
        if (!job) continue;
        const serialized = JSON.stringify(job);
        if (this.jobs.get(id) !== serialized) updates.push(job);
      }
      const known = new Set(order);
      if (!this.jobs.size || updates.length > order.length / 2) {
        patch.jobs = sources.jobs.jobs();
        this.rememberJobs(patch.jobs);
        return patch;
      }
      for (const id of [...this.jobs.keys()]) if (!known.has(id)) this.jobs.delete(id);
      for (const job of updates) this.jobs.set(job.id, JSON.stringify(job));
      this.jobOrder = order.join(',');
      patch.jobOrder = order;
      if (updates.length) patch.jobUpdates = updates;
      return patch;
    }
    const recheck = this.now() - this.jobsCheckedAt >= JOB_RECHECK_MS;
    if (recheck) this.jobsCheckedAt = this.now();
    const candidates = recheck
      ? (sources.jobs.list?.() ?? sources.jobs.jobs())
      : [...dirty].flatMap(id => {
          const job = sources.jobs.jobSnapshot(id);
          return job ? [job] : [];
        });
    const updates: StudioJob[] = [];
    for (const job of candidates) {
      const serialized = JSON.stringify(job);
      if (this.jobs.get(job.id) === serialized) continue;
      this.jobs.set(job.id, serialized);
      updates.push(recheck ? structuredClone(job) : job);
    }
    if (updates.length) {
      patch.jobUpdates = updates;
      changed = true;
    }
    return changed ? patch : undefined;
  }
  private rememberHistory(list: readonly GenerationRecord[]) {
    this.historySent = new Map(list.map(record => [record.id, record]));
  }
  private rememberJobs(list: StudioJob[]) {
    this.jobOrder = list.map(job => job.id).join(',');
    this.jobs = new Map(list.map(job => [job.id, JSON.stringify(job)]));
    this.jobsCheckedAt = this.now();
  }
}
