/**
 * Work that runs only while InDesign has nothing else to do (ADR-048). An InDesign idle task calls its `onIdle`
 * listener when no clicks, keystrokes or redraws are waiting, at most every `sleep` milliseconds. The typing watcher
 * and the dev command channel used plain timers before, which called into InDesign whatever the designer was doing.
 *
 * The task is made once and never changed: one set to sleep 0 vanished at InDesign's next idle moment (a reference kept
 * to it then reached another task), and a task removed and made again for every watched story once stopped being
 * called although InDesign still listed it with its listener (2026-12-03, InDesign 2027). A watchdog timer, pure
 * JavaScript, makes the task again when it has not run for a while.
 *
 * Each task carries a name with its owner (the release or the dev build). A panel reloaded without an InDesign
 * restart leaves its old task behind, whose listener belongs to a script context that is gone: a new start removes
 * tasks of its own name, never a task Flatter did not make.
 */
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
declare const require: (m: string) => Any;

export interface IdleLoop {
  /** True when an InDesign idle task drives the loop (false: a plain timer, the fallback). */
  idle: boolean;
  /** How often the watchdog made the task again (dev). */
  restarts: () => number;
}

/**
 * No call for this long while the panel's own timers run: the task is made again. The wait doubles after each remake
 * up to a minute (a held key or a modal dialog also withholds idle calls) and starts over once the task runs.
 */
const STALE_MS = 4000;
const STALE_MAX_MS = 60000;

export function idleLoop(name: string, sleep: number, tick: () => void): IdleLoop {
  const { app } = require('indesign');
  let last = Date.now();
  let restarts = 0;
  let stale = STALE_MS;
  const run = () => {
    last = Date.now();
    heartbeat.idle = last;
    stale = STALE_MS;
    try {
      tick();
    } catch {
      /* a tick never stops the loop */
    }
  };
  const removeAll = () => {
    const raw = app.idleTasks.everyItem().getElements();
    for (const t of Array.isArray(raw) ? raw : [raw]) if (t?.isValid && String(t.name) === name) t.remove();
  };
  const make = () => {
    removeAll();
    app.idleTasks.add({ name, sleep }).addEventListener('onIdle', run);
    last = Date.now();
  };
  try {
    make();
  } catch {
    // No idle tasks (never seen in InDesign 2027): timers, as before.
    setInterval(run, sleep);
    return { idle: false, restarts: () => 0 };
  }
  // The watchdog runs while the panel's JavaScript runs; while InDesign itself is busy it waits like everything else.
  let checked = Date.now();
  setInterval(() => {
    const now = Date.now();
    heartbeat.timer = now;
    const blocked = now - checked > STALE_MS;
    checked = now;
    if (blocked || now - last < stale) return;
    try {
      restarts++;
      stale = Math.min(STALE_MAX_MS, stale * 2);
      make();
    } catch {
      /* InDesign is quitting */
    }
  }, 1000);
  return { idle: true, restarts: () => restarts };
}

/**
 * Run `fn` once after `ms`, by whichever comes first: the panel's own timer or InDesign's idle task (`pumpLater`, called
 * from the panel's idle loop). In InDesign 2027 a panel's timers stopped firing for good while clicks still arrived
 * (2026-12-04, ADR-052): the release panel stayed at "Checking Flatter…" and Preview at "Measuring…", both waiting for
 * a timer. Work the designer started must never hang on a timer alone.
 */
export interface Later {
  cancel(): void;
}
const pending: { at: number; run: () => void }[] = [];

export function later(fn: () => void, ms = 0): Later {
  let done = false;
  const job = { at: Date.now() + ms, run: () => {} };
  const timer = setTimeout(() => job.run(), ms);
  const drop = () => {
    done = true;
    clearTimeout(timer);
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
  };
  job.run = () => {
    if (done) return;
    drop();
    fn();
  };
  pending.push(job);
  return { cancel: drop };
}

/** Jobs waiting to run (the panel's busy mark is only real while one of them, or a whole-story job, is waiting). */
export function pendingCount(): number {
  return pending.length;
}

/** Run the jobs whose time has come (from InDesign's idle task). */
export function pumpLater(): void {
  const now = Date.now();
  for (const job of pending.slice()) if (job.at <= now) job.run();
}

/** When the panel's timers and InDesign's idle calls last ran (dev: tells which one stopped). */
export const heartbeat = { timer: 0, idle: 0 };

