import { afterEach, describe, expect, it, vi } from 'vitest';
import { later, pendingCount, pumpLater } from '../src/idle.ts';

describe('later (ADR-052)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs once by the timer', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    later(fn, 50);
    vi.advanceTimersByTime(60);
    pumpLater();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs once by the idle pump when the timer never fires', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fn = vi.fn();
    later(fn, 0);
    // The timer is never advanced: only InDesign's idle call comes.
    pumpLater();
    pumpLater();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('waits for its time before the pump runs it', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fn = vi.fn();
    later(fn, 1000);
    pumpLater();
    expect(fn).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 1500);
    pumpLater();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not run after cancel', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const job = later(fn, 10);
    job.cancel();
    vi.advanceTimersByTime(20);
    pumpLater();
    expect(fn).not.toHaveBeenCalled();
  });

  it('counts waiting jobs until they run or are cancelled (the rescue relies on it)', () => {
    vi.useFakeTimers();
    const before = pendingCount();
    const a = later(() => {}, 10);
    later(() => {}, 0);
    expect(pendingCount()).toBe(before + 2);
    pumpLater();
    expect(pendingCount()).toBe(before + 1);
    a.cancel();
    expect(pendingCount()).toBe(before);
  });
});
