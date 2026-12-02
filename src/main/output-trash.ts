import { randomUUID } from 'node:crypto';

/** Files moved to the Recycle Bin at once. */
const CONCURRENCY = 4;

interface Batch {
  ids: string[];
  files: string[];
  timer: ReturnType<typeof setTimeout>;
}

export interface OutputTrashOptions {
  /** How long Undo stays possible before the files go to the Recycle Bin. */
  delayMs: number;
  /** Hide these images now. */
  hold(ids: readonly string[]): void;
  /** Stop hiding these images (Undo, or their files are gone now). */
  release(ids: readonly string[]): void;
  /** The image files for these records. Throws when one can't be found. */
  files(ids: readonly string[]): Promise<string[]>;
  recycle(file: string): Promise<void>;
  /** Re-checks just these files once they've been moved. */
  checked(files: readonly string[]): Promise<unknown>;
  /** Some files couldn't be moved; they show up again. */
  failed(count: number, error: unknown): void;
}

/**
 * Deleting pictures feels instant: they vanish at once and only move to the Recycle Bin a few
 * seconds later, so Undo is a plain "show them again" with nothing on disk to put back.
 */
export class OutputTrash {
  private pending = new Map<string, Batch>();
  private running = new Set<Promise<void>>();
  constructor(private readonly options: OutputTrashOptions) {}

  /** Hides the images and schedules their files for the Recycle Bin. Returns an undo id. */
  async stage(ids: readonly string[]): Promise<string> {
    const unique = [...new Set(ids)].filter(id => !this.isPending(id));
    const files = await this.options.files(unique);
    const undoId = randomUUID();
    this.options.hold(unique);
    const timer = setTimeout(() => void this.commit(undoId), this.options.delayMs);
    timer.unref?.();
    this.pending.set(undoId, { ids: unique, files, timer });
    return undoId;
  }
  /** Brings staged images back. False when it's too late. */
  undo(undoId: string): boolean {
    const batch = this.pending.get(undoId);
    if (!batch) return false;
    clearTimeout(batch.timer);
    this.pending.delete(undoId);
    this.options.release(batch.ids);
    return true;
  }
  /** Moves everything still waiting right now (closing the app). */
  async flush(): Promise<void> {
    await Promise.all([...this.pending.keys()].map(undoId => this.commit(undoId)));
    await Promise.all([...this.running]);
  }
  private isPending(id: string) {
    for (const batch of this.pending.values()) if (batch.ids.includes(id)) return true;
    return false;
  }
  private commit(undoId: string): Promise<void> {
    const batch = this.pending.get(undoId);
    if (!batch) return Promise.resolve();
    clearTimeout(batch.timer);
    this.pending.delete(undoId);
    const task = this.move(batch).finally(() => this.running.delete(task));
    this.running.add(task);
    return task;
  }
  private async move(batch: Batch) {
    let failures = 0;
    let firstError: unknown;
    const queue = [...batch.files];
    const worker = async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        try {
          await this.options.recycle(file);
        } catch (error) {
          failures++;
          firstError ??= error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    try {
      // The check marks moved files as missing before the hold lifts, so nothing flickers back.
      await this.options.checked(batch.files);
    } finally {
      this.options.release(batch.ids);
    }
    if (failures) this.options.failed(failures, firstError);
  }
}
