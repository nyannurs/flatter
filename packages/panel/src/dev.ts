/**
 * Development channel (dev builds only). Lets a terminal script drive the
 * loaded panel without clicks: write a JSON command to the application label
 * "flatter-dev-command"; the panel answers in "flatter-dev-result".
 * Commands: { "cmd": "ping" }, { "cmd": "s4", "ticks": 20 } (spike S4: live latency), { "cmd": "selfcheck" },
 * { "cmd": "alarm-demo" } and { "cmd": "panel-state" } (the compatibility alarm), { "cmd": "recovery" } (automatic
 * re-measure when the lines no longer match the measurements), { "cmd": "bench", "kind": "micro" | "apply", "n": 200,
 * "mode": "inline" | "fn" | "string" | "file", "file": "/path/i41-speed.idjs" } (speed: the same work run in the panel, through
 * doScript with a function, or as a separate script), { "cmd": "ui", "glyph": 2, "save": "name", "load": "name",
 * "delete": true } (the panel's settings, labels and presets; optional actions on them), { "cmd": "preview", "ticks": 10 }
 * (Preview with fixed breaks and slider ticks), { "cmd": "typing", "whole": false } (live typing after Preview, or after
 * Apply to whole story).
 */
import { benchLog, DomPort, keptBenchState, liveUpdate, liveVerify, openSession, removeFlatter } from '@flatter/indesign-adapter';
import { runBench, type BenchConfig } from './bench.ts';
import { idleLoop } from './idle.ts';
import { soak } from './soak.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
declare const require: (m: string) => Any;

const POLL_MS = 300;
/** UXP's own fs, not bundled. */
const FS_MODULE = 'fs';

const TEXT = [
  'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt. Die Zeilen sollen sich in einem erkennbaren Rhythmus abwechseln, ohne dass Treppen, Löcher oder Bäuche entstehen, und die Trennungen müssen stimmen, sonst stolpert der Blick über jede Zeile.',
  'In der Wachstube des alten Rathauses lagen die Druckerzeugnisse der vergangenen Woche auf einem Stapel: Flugblätter, Programmhefte und ein dünnes Verzeichnis der Ausstellungen im Staubecken der ehemaligen Mühle. Niemand hatte sie gelesen. Der Pförtner trank seinen Kaffee mit viel Zucker und wartete auf den Feierabend, während draußen ein Esel geduldig vor der leeren Kiste stand.',
  'Die Rechtschreibreform von 2006 hat das Trennen in einigen Punkten vereinfacht. Das ck bleibt zusammen, das st darf getrennt werden, und bei Zusammensetzungen wie Schifffahrt bleiben alle drei Konsonanten erhalten. Einzelne Vokale am Wortanfang oder am Wortende werden dagegen nicht mehr abgetrennt, weshalb Wörter wie Abend, Ofen oder Biomüll am Zeilenende vollständig stehen bleiben sollten.',
];

const yieldToHost = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface DevHooks {
  runSelfCheck: (auto: boolean) => Promise<unknown>;
  showAlarm: (summary: string, lines: readonly string[], details: string) => void;
  alarmState: () => unknown;
  setTarget: (story: Any) => void;
  apply: () => void;
  verify: () => void;
  busy: () => boolean;
  result: () => unknown;
  /** The new controls (2026-12-02): settings as the panel reads them, labels, presets; optional preset actions. */
  ui: (cmd: Any) => unknown;
  /** Move the Rag zone slider as a drag does (value, then the input event). */
  slide: (zone: number) => void;
  /** The last slider tick's time and the report as drawn. */
  tickInfo: () => { lastTickMs?: number; report: string; status: string; meta: string };
  /** Live typing (ADR-044): where the cursor is after a simulated keystroke (a hidden document has no selection). */
  typed: (cursor: number | undefined) => void;
  watchInfo: () => { poll?: { n: number; total: number; max: number; last: number; mean: number; idle: boolean; restarts: number; gapMax: number; gapsOver300: number; gapMedian: number }; cursor?: number; watching: boolean; storyId?: string; log: { ms: number; paragraphs: string; loose: number; missed: number; timings?: Record<string, number> }[]; benchOpen?: boolean; status: string };
  applyWhole: () => void;
  /** New version line (ADR-050): show it for a given release tag (or the cached one). */
  update: (tag?: string) => unknown;
  /** Rescue test (ADR-055): mark the panel busy with no work waiting, or send a click to a control and report busy. */
  stick: () => unknown;
  click: (id: string) => unknown;
  /** The Copy diagnostics text (ADR-057). */
  diagnostics: () => string;
  /** Stress run (soak.ts): change a checkbox as a click does; whether Apply to whole story is running. */
  toggle: (id: string) => void;
  jobRunning: () => boolean;
}

export function startDevChannel(hooks?: DevHooks): void {
  const { app } = require('indesign');
  let busy = false;
  // Like the typing watcher, an idle task (ADR-048): a command never arrives in the middle of the designer's click.
  idleLoop('flatter-dev-channel', POLL_MS, async () => {
    if (busy) return;
    const raw = app.extractLabel('flatter-dev-command');
    if (!raw) return;
    app.insertLabel('flatter-dev-command', '');
    busy = true;
    let result: unknown;
    try {
      const cmd = JSON.parse(raw);
      if (cmd.cmd === 'ping') result = { ok: true, panel: 'Flatter', time: new Date().toISOString() };
      else if (cmd.cmd === 's4') result = await s4(Number(cmd.ticks ?? 20), !!cmd.visible, !!cmd.mergeFirst);
      else if (cmd.cmd === 'selfcheck' && hooks) result = { check: await hooks.runSelfCheck(false), panel: hooks.alarmState() };
      else if (cmd.cmd === 'alarm-demo' && hooks) {
        hooks.showAlarm('Demo: this is how the compatibility alarm looks.', ['Lines set where Flatter steers them: 3 of 40 lines as planned'], 'demo details');
        result = hooks.alarmState();
      } else if (cmd.cmd === 'panel-state' && hooks) result = hooks.alarmState();
      else if (cmd.cmd === 'update' && hooks) result = hooks.update(cmd.tag);
      else if (cmd.cmd === 'stick' && hooks) result = hooks.stick();
      else if (cmd.cmd === 'diagnostics' && hooks) result = { text: hooks.diagnostics() };
      else if (cmd.cmd === 'soak' && hooks) result = await soak(hooks, cmd);
      else if (cmd.cmd === 'click' && hooks) result = hooks.click(String(cmd.id));
      else if (cmd.cmd === 'forget') {
        // A first start again: no stored self-check, no update answer, no presets (the dev build's own storage).
        localStorage.clear();
        result = { cleared: true };
      }
      else if (cmd.cmd === 'watch' && hooks) result = { ...hooks.watchInfo(), log: undefined };
      else if (cmd.cmd === 'recovery' && hooks) result = await recovery(hooks);
      else if (cmd.cmd === 'bench') result = bench(cmd);
      else if (cmd.cmd === 'ui' && hooks) result = hooks.ui(cmd);
      else if (cmd.cmd === 'preview' && hooks) result = await previewTest(hooks, Number(cmd.ticks ?? 10));
      else if (cmd.cmd === 'typing' && hooks) result = await typingTest(hooks, !!cmd.whole, !!cmd.quiet);
      else result = { error: `unknown command ${cmd.cmd}` };
    } catch (e) {
      result = { error: String(e), stack: String((e as Error)?.stack ?? '') };
    } finally {
      busy = false;
    }
    app.insertLabel('flatter-dev-result', JSON.stringify(result, null, 1));
  });
}

/** Spike S4: slider tick → plan → teeth → recomposition, on a ~40-line frame. Throwaway document. */
async function s4(ticks: number, visible: boolean, mergeFirst = false): Promise<unknown> {
  const id = require('indesign');
  const { app } = id;
  const doc = app.documents.add(visible);
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 340] });
    frame.contents = [...TEXT, ...TEXT].join('\r');
    frame.parentStory.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    const story = frame.parentStory;
    const t0 = Date.now();
    const { live, report } = openSession(story, { zoneShare: 0.2, bandShare: 0.5 });
    const openMs = Date.now() - t0;
    // A person moves the slider some time after Apply; let InDesign finish composing and redrawing first.
    await yieldToHost();
    await new Promise<void>((r) => setTimeout(r, 500));
    story.recompose();
    const plan: number[] = [];
    const solveOnly: number[] = [];
    const perTick: string[] = [];
    const compose: number[] = [];
    const yielded: number[] = [];
    for (let k = 0; k < ticks; k++) {
      const share = 0.12 + (0.13 * (k % 10)) / 9;
      const p0 = Date.now();
      live.session.plan({ zoneShare: share, bandShare: 0.5 });
      solveOnly.push(Date.now() - p0);
      const st0 = { ...live.port.teethStats };
      const a = Date.now();
      liveUpdate(live, { zoneShare: share, bandShare: 0.5 }, k === 0 && !mergeFirst);
      const b = Date.now();
      story.recompose();
      void story.lines.length;
      const c = Date.now();
      await yieldToHost();
      const d = Date.now();
      plan.push(b - a);
      const st1 = live.port.teethStats;
      perTick.push(`${b - a}ms c${st1.created - st0.created} m${st1.moved - st0.moved} p${st1.parked - st0.parked} l${st1.relabelled - st0.relabelled}`);
      compose.push(c - a);
      yielded.push(d - a);
    }
    const v0 = Date.now();
    const verified = liveVerify(live);
    const verifyMs = Date.now() - v0;
    const stats = (xs: number[]) => ({ mean: Math.round(xs.reduce((s, x) => s + x, 0) / xs.length), max: Math.max(...xs), min: Math.min(...xs) });
    const lines = story.lines.length;
    const teeth = live.port.existingTeeth().length;
    removeFlatter(story);
    return {
      lines,
      visible,
      openMs,
      firstApply: `${report.linesAsPlanned}/${report.linesPlanned}`,
      solveOnlyMs: stats(solveOnly),
      tickPlanAndTeethMs: stats(plan),
      teeth,
      tickUntilRecomposedMs: stats(compose),
      tickUntilHostYieldMs: stats(yielded),
      verifyMs,
      afterVerify: `${verified.linesAsPlanned}/${verified.linesPlanned}`,
      ticksOver100: compose.filter((x) => x >= 100).length,
      allTicks: compose,
      perTick,
      pass: Math.max(...compose) < 100,
    };
  } finally {
    doc.close(id.SaveOptions.NO);
  }
}

/**
 * After Apply, a formatting change the live session does not notice (capitalization) leaves the measurements
 * stale; the next verify must measure again by itself and not raise the alarm. Hidden throwaway document.
 */
async function recovery(hooks: DevHooks): Promise<unknown> {
  const id = require('indesign');
  const doc = id.app.documents.add(false);
  const idle = async () => {
    for (let k = 0; k < 200 && hooks.busy(); k++) await new Promise<void>((r) => setTimeout(r, 50));
    await new Promise<void>((r) => setTimeout(r, 100));
  };
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 300] });
    // No ß: InDesign sets ß in Small Caps wider than it draws it, which no re-measure can cure.
    frame.contents = TEXT.join(' ').replace(/ß/g, 'ss');
    const story = frame.parentStory;
    story.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    hooks.setTarget(story);
    hooks.apply();
    await idle();
    const applied = hooks.result();
    story.texts.item(0).capitalization = id.Capitalization.SMALL_CAPS;
    hooks.verify();
    await idle();
    await idle();
    const after = hooks.result() as Any;
    const panel = hooks.alarmState() as Any;
    const [done, planned] = String(after?.asPlanned ?? '0/1').split('/').map(Number);
    removeFlatter(story);
    return { pass: !panel.visible && done === planned && /Measured again automatically/.test(after?.meta ?? ''), applied, after, alarm: panel.visible };
  } finally {
    hooks.setTarget(undefined);
    doc.close(id.SaveOptions.NO);
  }
}

/**
 * Preview with fixed line breaks in the panel (ADR-044): Preview on a hidden throwaway story, then Rag zone slider
 * moves, each a tick of the live loop. Reports the panel's own tick times, whether the document holds any object
 * (teeth, strips) and the line-end diagram. Hidden throwaway document.
 */
async function previewTest(hooks: DevHooks, ticks: number): Promise<unknown> {
  const id = require('indesign');
  const doc = id.app.documents.add(false);
  const idle = async () => {
    for (let k = 0; k < 400 && hooks.busy(); k++) await new Promise<void>((r) => setTimeout(r, 50));
    await new Promise<void>((r) => setTimeout(r, 120));
  };
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 300] });
    frame.contents = [...TEXT, ...TEXT].join('\r');
    const story = frame.parentStory;
    story.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    const original = String(story.contents);
    hooks.setTarget(story);
    const t0 = Date.now();
    hooks.apply();
    await idle();
    const previewMs = Date.now() - t0;
    const first = hooks.tickInfo();
    const tickMs: number[] = [];
    for (let k = 0; k < ticks; k++) {
      hooks.slide(14 + (k % 6));
      await idle();
      tickMs.push(hooks.tickInfo().lastTickMs ?? -1);
    }
    const last = hooks.tickInfo();
    const objects = Number(doc.pageItems.length) - 1;
    const breaks = Array.from(String(story.contents)).filter((c) => c === '\n').length;
    removeFlatter(story);
    const restored = String(story.contents) === original;
    return {
      pass: objects === 0 && breaks > 0 && restored && /Line ends:/.test(last.report),
      previewMs, tickMs, objects, breaks, restored,
      status: last.status, meta: last.meta,
      diagram: (/Line ends:[^<]*/.exec(last.report) ?? [''])[0],
      firstDiagram: (/Line ends:[^<]*/.exec(first.report) ?? [''])[0],
    };
  } finally {
    hooks.setTarget(undefined);
    doc.close(id.SaveOptions.NO);
  }
}

/**
 * The same benchmark run four ways (2026-11-18): inline in the panel; through app.doScript with a function (how Flatter
 * runs today); and as a separate script through app.doScript, either its file or its text, which Adobe staff say runs
 * to completion with priority instead of time-shared.
 */
function bench(cmd: { kind?: BenchConfig['kind']; n?: number; mode?: string; file?: string; visible?: boolean }): unknown {
  const id = require('indesign');
  const config: BenchConfig = { kind: cmd.kind ?? 'micro', n: Number(cmd.n ?? 200), visible: !!cmd.visible };
  const mode = cmd.mode ?? 'inline';
  const t0 = Date.now();
  let result: unknown;
  if (mode === 'inline') result = runBench(config);
  else if (mode === 'fn') {
    id.app.doScript(() => {
      result = runBench(config);
    }, id.ScriptLanguage.UXPSCRIPT, [], id.UndoModes.ENTIRE_SCRIPT, 'Flatter bench');
  } else if (mode === 'file' || mode === 'string') {
    if (!cmd.file) return { error: 'file: path of tools/indesign/spikes/dist/i41-speed.idjs' };
    id.app.insertLabel('flatter-result', '');
    const source = mode === 'file' ? cmd.file : String(require(FS_MODULE).readFileSync(`file:${cmd.file}`, { encoding: 'utf-8' }));
    const returned = id.app.doScript(source, id.ScriptLanguage.UXPSCRIPT, [config.kind, String(config.n), String(config.visible)], id.UndoModes.ENTIRE_SCRIPT, 'Flatter bench');
    const raw = String(id.app.extractLabel('flatter-result') || returned || '');
    try {
      result = JSON.parse(raw);
    } catch {
      result = { raw: raw.slice(0, 500) };
    }
  } else if (mode === 'overhead') {
    // What starting a separate script costs from the panel: a tiny one, and one padded to 100 KB and 1 MB.
    const tiny = "require('indesign').app.insertLabel('flatter-ping', String(Date.now()));";
    const pad = (kb: number) => `${tiny}\n/*${'x'.repeat(kb * 1024)}*/`;
    const time = (src: string, times: number) => {
      const out: number[] = [];
      for (let k = 0; k < times; k++) {
        const t = Date.now();
        id.app.doScript(src, id.ScriptLanguage.UXPSCRIPT, [], id.UndoModes.AUTO_UNDO, 'Flatter ping');
        out.push(Date.now() - t);
      }
      return out;
    };
    result = { tiny: time(tiny, 5), kb100: time(pad(100), 3), mb1: time(pad(1024), 2) };
  } else return { error: `unknown mode ${mode}` };
  return { mode, wallMs: Date.now() - t0, result };
}

/**
 * Live typing (ADR-044) in the loaded panel: Preview (or Apply to whole story), then keystrokes in a hidden document;
 * the panel's own watcher must re-set the edited paragraph after the pause. Measures the re-sets and what watching
 * costs while nothing is typed.
 */
/** Time spent per DomPort method while `on` (dev test profiles). */
function profilePort(): { on: boolean; times: Record<string, number> } {
  const prof = { on: false, times: {} as Record<string, number> };
  const proto = DomPort.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const orig = proto[name];
    if (name === 'constructor' || typeof orig !== 'function' || (orig as Any).__profiled) continue;
    const wrapped = function (this: unknown, ...a: unknown[]) {
      if (trace.on) console.log(`[flatter-trace] port.${name}`);
      if (!prof.on) return orig.apply(this, a);
      const t = Date.now();
      try {
        return orig.apply(this, a);
      } finally {
        prof.times[name] = (prof.times[name] ?? 0) + Date.now() - t;
      }
    };
    (wrapped as Any).__profiled = true;
    proto[name] = wrapped;
  }
  return prof;
}

/** Dev tests log their steps to the UXP log (it survives a crash of InDesign; 2026-12-03). */
const trace = { on: false };
const step = (s: string) => {
  if (trace.on) console.log(`[flatter-trace] ${s}`);
};

async function typingTest(hooks: DevHooks, whole: boolean, quiet = false): Promise<unknown> {
  // quiet: no log lines and no profile, as in the release (log lines reach the UXP Developer Tool and cost time).
  trace.on = !quiet;
  benchLog.to = quiet ? undefined : (line) => console.log(`[flatter-trace] ${line}`);
  step(`typing start whole=${whole}`);
  const prof = quiet ? { on: false, times: {} as Record<string, number> } : profilePort();
  const id = require('indesign');
  const doc = id.app.documents.add(false);
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const idle = async () => {
    for (let k = 0; k < 600 && hooks.busy(); k++) await wait(50);
    await wait(120);
  };
  // The watcher runs when InDesign is idle (ADR-048): a busy InDesign delays the re-set, so wait for it (up to 8 s).
  const resetAfter = async (count: number) => {
    for (let k = 0; k < 160 && hooks.watchInfo().log.length <= count; k++) await wait(50);
    await idle();
  };
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 300] });
    frame.contents = [...TEXT, ...TEXT].join('\r');
    const story = frame.parentStory;
    story.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    step('doc ready');
    hooks.setTarget(story);
    hooks.typed(undefined);
    step(whole ? 'applyWhole' : 'apply');
    if (whole) hooks.applyWhole();
    else hooks.apply();
    await idle();
    await wait(400);
    step('applied');
    const watching = hooks.watchInfo().watching;
    const benchAfterApply = keptBenchState();
    // Nothing typed for a second: no re-set may run.
    await wait(1000);
    const quiet = hooks.watchInfo().log.length;
    // A word typed key by key in paragraph 1 (the preview's first), 60 ms apart, then the pause.
    prof.on = true;
    const start = Number(story.paragraphs.item(1).index);
    let at = start + 90;
    for (const ch of Array.from('Satzspiegel ')) {
      story.insertionPoints.item(at).contents = ch;
      at++;
      hooks.typed(at);
      await wait(60);
    }
    await resetAfter(quiet);
    step('word typed, re-set done');
    const afterWord = hooks.watchInfo().log.slice(quiet);
    // A Return where the re-set put the cursor back, then the pause.
    at = hooks.watchInfo().cursor ?? at;
    const beforeReturn = String(story.characters.itemByRange(Math.max(0, at - 24), at - 1).contents).replace(/[\n-]/g, '');
    step('Return');
    story.insertionPoints.item(at).contents = '\r';
    hooks.typed(at + 1);
    await resetAfter(quiet + afterWord.length);
    const afterReturn = hooks.watchInfo().log.slice(quiet + afterWord.length);
    // Cmd+Z: takes back the Return and its re-set together, and no new re-set follows.
    step('undo');
    const undoName = String(doc.undoName);
    doc.undo();
    await wait(1500);
    await idle();
    const afterUndo = hooks.watchInfo().log.slice(quiet + afterWord.length + afterReturn.length);
    // Lines of the typed-in paragraph InDesign broke on its own (the others outside the preview are InDesign's).
    const loose = Array.from(story.paragraphs.item(1).lines.everyItem().contents as Any[]).map(String).filter((c) => !/[\r\n]$/.test(c)).length;
    prof.on = false;
    const info = hooks.watchInfo();
    step('remove');
    removeFlatter(story);
    step('done');
    return {
      pass: watching && quiet === 0 && afterWord.length === 1 && afterReturn.length === 1 && afterUndo.length === 0 && afterWord[0]!.missed === 0 && afterReturn[0]!.missed === 0 && loose === 0 && beforeReturn.endsWith('Satzspiegel '),
      watching, quiet, afterWord, beforeReturn, afterReturn, undoName, afterUndo, loose, status: info.status, profile: prof.times, benchAfterApply,
    };
  } finally {
    hooks.typed(undefined);
    hooks.setTarget(undefined);
    step('close test doc');
    doc.close(id.SaveOptions.NO);
    step('closed');
    trace.on = false;
  }
}
