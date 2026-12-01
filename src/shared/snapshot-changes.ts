import type { AppSnapshot, GenerationRecord, StudioJob } from './types';

/**
 * What the studio pushes to the window: the top-level fields that changed. Long lists come as
 * pieces: for jobs, the jobs that moved (a progress tick is one job, not the queue), and when
 * jobs or images arrive or leave, the new id order plus only the new and changed items.
 */
export type SnapshotChanges = Partial<AppSnapshot> & {
  jobUpdates?: StudioJob[];
  /** Every job id in order, when jobs arrived, left or moved. */
  jobOrder?: string[];
  historyUpdates?: GenerationRecord[];
  /** Every image id in order, sent with `historyUpdates` instead of the whole library. */
  historyOrder?: string[];
};

/** Puts the list back together from the order, the items the window has, and the updates. */
function rebuild<T extends { id: string }>(
  current: readonly T[],
  order: readonly string[],
  updates: readonly T[] = [],
) {
  const byId = new Map(current.map(item => [item.id, item]));
  for (const item of updates) byId.set(item.id, item);
  return order.flatMap(id => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
}

export function applySnapshotChanges(current: AppSnapshot, changes: SnapshotChanges): AppSnapshot {
  const { jobUpdates, jobOrder, historyUpdates, historyOrder, ...fields } = changes;
  const next = { ...current, ...fields };
  if (jobOrder) next.jobs = rebuild(next.jobs, jobOrder, jobUpdates);
  else if (jobUpdates?.length) {
    const updates = new Map(jobUpdates.map(job => [job.id, job]));
    next.jobs = next.jobs.map(job => updates.get(job.id) ?? job);
  }
  if (historyOrder) next.history = rebuild(next.history, historyOrder, historyUpdates);
  return next;
}
