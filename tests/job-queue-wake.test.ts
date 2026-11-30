import { describe, expect, it, vi } from 'vitest';
import { JobService } from '../src/main/jobs';

function idleService() {
  const service = Object.create(JobService.prototype) as any;
  Object.assign(service, {
    items: [],
    polling: false,
    tickAgain: false,
    disposed: false,
    maintenance: false,
    drainWaiters: [],
    connect: vi.fn(),
    backend: { status: () => ({ state: 'stopped' }) },
  });
  return service;
}

describe('queue wake-ups', () => {
  it('re-runs a tick straight after the one in flight instead of waiting for the timer', async () => {
    const service = idleService();
    service.polling = true;
    service.kick();
    expect(service.tickAgain).toBe(true);
    service.polling = false;
    await service.tick();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    // The first tick, then exactly one immediate follow-up, then nothing more.
    expect(service.connect).toHaveBeenCalledTimes(2);
    expect(service.tickAgain).toBe(false);
  });

  it('ticks at once when nothing is in flight, and never after disposal', async () => {
    const service = idleService();
    service.kick();
    await new Promise(resolve => setImmediate(resolve));
    expect(service.connect).toHaveBeenCalledTimes(1);
    service.disposed = true;
    service.tickAgain = true;
    service.polling = false;
    await service.tick();
    await new Promise(resolve => setImmediate(resolve));
    expect(service.connect).toHaveBeenCalledTimes(1);
  });
});

describe('face fix queue order', () => {
  function queued(id: string, createdAt: string, draft: Record<string, unknown> = {}) {
    return { id, status: 'queued', createdAt, draft };
  }
  it('runs a face fix straight after its picture, ahead of pictures already waiting', () => {
    const service = Object.create(JobService.prototype) as any;
    Object.assign(service, {
      items: [queued('next-picture', '2026-11-30T10:00:00Z')],
      order: ['next-picture'],
      store: { acceptJob: vi.fn() },
      touch: vi.fn(),
    });
    service.accept(queued('later-picture', '2026-11-30T10:00:01Z'), {});
    service.accept(queued('face-fix', '2026-11-30T10:00:02Z', { autoFaceParentRecordId: 'parent' }), {});
    expect(service.jobOrder()).toEqual(['face-fix', 'next-picture', 'later-picture']);
    expect(service.store.acceptJob).toHaveBeenLastCalledWith(expect.anything(), {}, [
      'face-fix',
      'next-picture',
      'later-picture',
    ]);
  });
});
