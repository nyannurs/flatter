/**
 * Development channel (dev builds only). Lets a terminal script drive the
 * loaded panel without clicks: write a JSON command to the application label
 * "flatter-dev-command"; the panel answers in "flatter-dev-result".
 * Commands (the switch in startDevChannel):
 *   { "cmd": "ping" }                                  the panel is alive (name, time)
 *   { "cmd": "selfcheck" }                             run the self-check now; the result and the alarm state
 *   { "cmd": "alarm-demo" }                            show the compatibility alarm with demo text
 *   { "cmd": "panel-state" }                           alarm visible?, its text, the status line, the version
 *   { "cmd": "update", "tag": "v9.9.9" }               show "New version available" for a tag (or the cached one)
 *   { "cmd": "stick" }                                 mark the panel busy with no work waiting (rescue test, ADR-055)
 *   { "cmd": "click", "id": "preview" }                send a click to a control; busy before and after, the status
 *   { "cmd": "diagnostics" }                           the Copy diagnostics text (ADR-057)
 *   { "cmd": "report" }                                the report as drawn (problems, notes), HTML
 *   { "cmd": "events", "since": 0 }                    pointer, focus, watcher and tick events after `since` (ms)
 *   { "cmd": "soak", ... }                             the industrial stress run (soak.ts, ADR-058)
 *   { "cmd": "forget" }                                clear the dev build's storage (self-check, update, styles)
 *   { "cmd": "watch" }                                 what the typing watcher costs and whether it runs
 *   { "cmd": "recovery" }                              automatic re-measure when lines no longer match the measurements
 *   { "cmd": "ui", "glyph": 2, "edges": 100, "tracking": false, "dash": false, "save": "name", "load": "name", "delete": true }
 *                                                      "override": true (Advanced settings: values past the sliders' ends),
 *                                                      "type": { "zone": "2.35" } (text typed into a slider's number field),
 *                                                      "advDialog": true, "peek": true (measure the Advanced dialog, close it)
 *       (tracking false = every limit at zero, breaks only; true = the default limits; ADR-073)
 *                                                      the panel's settings, labels and Flatter styles; optional actions
 *   { "cmd": "preview", "ticks": 10 }                  Preview with fixed breaks, then slider ticks
 *   { "cmd": "typing", "whole": false, "quiet": false } live typing after Preview (whole: after Apply to whole story)
 *   { "cmd": "dialog" }                                a change in the modal hyphenation dialog is set when it closes, not
 *                                                      while it is open (2026-12-17: "modal dialog or alert is active")
 *   { "cmd": "audit" }                                 the audit fixes of 2026-12-09: Cmd+Z mid-typing, Details after
 *                                                      Apply, the edges slider after a breaks-only style, auto depth
 */
import { benchLog, DomPort, keptBenchState, removeFlatter } from '@flatter/indesign-adapter';
import { idleLoop } from './idle.ts';
import { soak } from './soak.ts';

type Any = any;
declare const require: (m: string) => Any;

const POLL_MS = 300;

const TEXT = [
  'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt. Die Zeilen sollen sich in einem erkennbaren Rhythmus abwechseln, ohne dass Treppen, Löcher oder Bäuche entstehen, und die Trennungen müssen stimmen, sonst stolpert der Blick über jede Zeile.',
  'In der Wachstube des alten Rathauses lagen die Druckerzeugnisse der vergangenen Woche auf einem Stapel: Flugblätter, Programmhefte und ein dünnes Verzeichnis der Ausstellungen im Staubecken der ehemaligen Mühle. Niemand hatte sie gelesen. Der Pförtner trank seinen Kaffee mit viel Zucker und wartete auf den Feierabend, während draußen ein Esel geduldig vor der leeren Kiste stand.',
  'Die Rechtschreibreform von 2006 hat das Trennen in einigen Punkten vereinfacht. Das ck bleibt zusammen, das st darf getrennt werden, und bei Zusammensetzungen wie Schifffahrt bleiben alle drei Konsonanten erhalten. Einzelne Vokale am Wortanfang oder am Wortende werden dagegen nicht mehr abgetrennt, weshalb Wörter wie Abend, Ofen oder Biomüll am Zeilenende vollständig stehen bleiben sollten.',
];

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
  /** Move the Rag depth slider (em) as a drag does (value, then the input event). */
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
  /** Pointer, click and focus events the panel received after `since` (ms), for the click test (2026-12-05). */
  events: (since?: number) => unknown[];
  /** The report as drawn (problems, notes). */
  report: () => string;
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
      else if (cmd.cmd === 'selfcheck' && hooks) result = { check: await hooks.runSelfCheck(false), panel: hooks.alarmState() };
      else if (cmd.cmd === 'alarm-demo' && hooks) {
        hooks.showAlarm('Demo: this is how the compatibility alarm looks.', ['Lines set as planned (Preview): 3 of 40 lines as planned'], 'demo details');
        result = hooks.alarmState();
      } else if (cmd.cmd === 'panel-state' && hooks) result = hooks.alarmState();
      else if (cmd.cmd === 'update' && hooks) result = hooks.update(cmd.tag);
      else if (cmd.cmd === 'stick' && hooks) result = hooks.stick();
      else if (cmd.cmd === 'diagnostics' && hooks) result = { text: hooks.diagnostics() };
      else if (cmd.cmd === 'report' && hooks) result = { html: hooks.report() };
      else if (cmd.cmd === 'events' && hooks) result = { now: Date.now(), events: hooks.events(Number(cmd.since ?? 0)) };
      else if (cmd.cmd === 'soak' && hooks) result = await soak(hooks, cmd);
      else if (cmd.cmd === 'click' && hooks) result = hooks.click(String(cmd.id));
      else if (cmd.cmd === 'forget') {
        // A first start again: no stored self-check, no update answer, no presets (the dev build's own storage).
        localStorage.clear();
        result = { cleared: true };
      }
      else if (cmd.cmd === 'watch' && hooks) result = { ...hooks.watchInfo(), log: undefined };
      else if (cmd.cmd === 'recovery' && hooks) result = await recovery(hooks);
      else if (cmd.cmd === 'ui' && hooks) result = hooks.ui(cmd);
      else if (cmd.cmd === 'preview' && hooks) result = await previewTest(hooks, Number(cmd.ticks ?? 10));
      else if (cmd.cmd === 'typing' && hooks) result = await typingTest(hooks, !!cmd.whole, !!cmd.quiet);
      else if (cmd.cmd === 'audit' && hooks) result = await auditTest(hooks);
      else if (cmd.cmd === 'dialog' && hooks) result = await dialogTest(hooks);
      else result = { error: `unknown command ${cmd.cmd}` };
    } catch (e) {
      result = { error: String(e), stack: String((e as Error)?.stack ?? '') };
    } finally {
      busy = false;
    }
    app.insertLabel('flatter-dev-result', JSON.stringify(result, null, 1));
  });
}

/**
 * A change made in the modal hyphenation settings dialog (2026-12-17): the 1.0.5 panel set the story while the dialog
 * was still open, and InDesign refused every DOM write ("Cannot handle the request because a modal dialog or alert is
 * active": the compatibility alarm on the designer's huge story). Preview on a hidden throwaway story, open the
 * dialog, change "No dash at line start" inside it, wait past the debounce with the dialog open (nothing may be set,
 * no alarm), close it with Done: the change is set then. Hidden throwaway document.
 */
async function dialogTest(hooks: DevHooks): Promise<unknown> {
  const id = require('indesign');
  const doc = id.app.documents.add(false);
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const idle = async () => {
    for (let k = 0; k < 200 && hooks.busy(); k++) await wait(50);
    await wait(150);
  };
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 300] });
    frame.contents = TEXT.join('\r');
    const story = frame.parentStory;
    story.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    hooks.setTarget(story);
    hooks.apply();
    await idle();
    const applied = hooks.result() as Any;
    const alarmBefore = (hooks.alarmState() as Any).visible;
    hooks.ui({ hyphDialog: true });
    await wait(300);
    const openBefore = dialogIsOpen();
    // A change inside the dialog, as a click on the checkbox makes it: the tick's timer fires under the dialog.
    hooks.toggle('ruleDash');
    await wait(600);
    const whileOpen = { action: (hooks.result() as Any)?.action, alarm: (hooks.alarmState() as Any).visible, status: hooks.tickInfo().status, open: dialogIsOpen() };
    hooks.click('hyphClose');
    await wait(200);
    await idle();
    const after = { action: (hooks.result() as Any)?.action, alarm: (hooks.alarmState() as Any).visible, status: hooks.tickInfo().status, open: dialogIsOpen(), asPlanned: (hooks.result() as Any)?.asPlanned };
    const [done, planned] = String(after.asPlanned ?? '0/1').split('/').map(Number);
    // The checkbox back as it was, with the dialog closed; then the story clean.
    hooks.toggle('ruleDash');
    await idle();
    removeFlatter(story);
    const pass = openBefore && !whileOpen.alarm && whileOpen.action === applied?.action && whileOpen.open && !after.open && !after.alarm && after.action === 'slider' && done === planned;
    return { pass, applied: applied?.action, openBefore, whileOpen, after, alarmBefore };
  } finally {
    hooks.setTarget(undefined);
    doc.close(id.SaveOptions.NO);
  }
}

function dialogIsOpen(): boolean {
  return !!(document.getElementById('hyphDialog') as unknown as { open?: boolean })?.open;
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
      hooks.slide(4 + (k % 6) * 0.5);
      await idle();
      tickMs.push(hooks.tickInfo().lastTickMs ?? -1);
    }
    // The line-ends summary shows inside "Details and notes" (2026-12-06): open it for the reading, then put it back.
    let last = hooks.tickInfo();
    let opened = false;
    if (!/Line ends:/.test(last.report)) {
      hooks.click('notesToggle');
      opened = true;
      last = hooks.tickInfo();
    }
    if (opened) hooks.click('notesToggle');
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

/** The story index just after `word`, counting Flatter's fixed breaks and hyphens out of the text. */
function afterTyped(story: Any, word: string): number {
  const text = Array.from(String(story.contents));
  let clean = '';
  const at: number[] = [];
  text.forEach((c, k) => {
    if (c === '\n' || (c === '-' && text[k + 1] === '\n')) return;
    clean += c;
    at.push(k);
  });
  const i = clean.indexOf(word);
  return i < 0 ? text.length : at[i + word.length - 1]! + 1;
}

/**
 * Live typing (ADR-044) in the loaded panel: Preview (or Apply to whole story), then keystrokes in a hidden document;
 * the panel's own watcher must re-set the edited paragraph once the cursor leaves the story. Measures the re-sets and
 * what watching costs while nothing is typed.
 */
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
      // Where the cursor is now: when typing begins Flatter takes the paragraph's breaks out and moves the cursor with
      // its text (stripEdited, 2026-12-06), as InDesign's own cursor moves.
      at = hooks.watchInfo().cursor ?? at;
      story.insertionPoints.item(at).contents = ch;
      at++;
      hooks.typed(at);
      await wait(60);
    }
    // A pause with the cursor still in the story sets nothing (2026-12-06): only leaving the story does.
    await wait(1500);
    const duringPause = hooks.watchInfo().log.length - quiet;
    hooks.typed(undefined);
    await resetAfter(quiet);
    step('word typed, left the story, re-set done');
    const afterWord = hooks.watchInfo().log.slice(quiet);
    // Back into the story after the typed word (Flatter's breaks and hyphens counted out), a Return, then leave again.
    at = afterTyped(story, 'Satzspiegel ');
    const beforeReturn = String(story.characters.itemByRange(Math.max(0, at - 24), at - 1).contents).replace(/[\n-]/g, '');
    step('Return');
    story.insertionPoints.item(at).contents = '\r';
    hooks.typed(at + 1);
    await wait(600);
    hooks.typed(undefined);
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
      pass: watching && quiet === 0 && duringPause === 0 && afterWord.length === 1 && afterReturn.length === 1 && afterUndo.length === 0 && afterWord[0]!.missed === 0 && afterReturn[0]!.missed === 0 && loose === 0 && beforeReturn.endsWith('Satzspiegel '),
      watching, quiet, duringPause, afterWord, beforeReturn, afterReturn, undoName, afterUndo, loose, status: info.status, profile: prof.times, benchAfterApply,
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

/**
 * The panel fixes of the audit of 2026-12-09, in the loaded panel (hidden throwaway document):
 *  undo     typing in ¶1, then ¶3, Cmd+Z takes back part of ¶3: leaving the story still re-sets both (it re-set nothing).
 *  details  Preview, Apply to whole story, then Details: the status stays, no old report appears.
 *  edges    a Flatter style saved with every limit at zero no longer moves Calm ↔ Exact to Exact.
 *  depth    Rag depth from column width: on, the slider shows a sixth of the measure in em.
 *  letters  the letters on each side of a hyphen (ADR-080): moving them measures again; every hyphen keeps them.
 */
async function auditTest(hooks: DevHooks): Promise<unknown> {
  const id = require('indesign');
  const doc = id.app.documents.add(false);
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const idle = async () => {
    for (let k = 0; k < 600 && (hooks.busy() || hooks.jobRunning()); k++) await wait(50);
    await wait(150);
  };
  const resetAfter = async (count: number) => {
    for (let k = 0; k < 160 && hooks.watchInfo().log.length <= count; k++) await wait(50);
    await idle();
  };
  // Lines InDesign broke on its own (not at one of Flatter's fixed breaks): a paragraph left without its breaks has them.
  const loose = (story: Any, p: number) => Array.from(story.paragraphs.item(p).lines.everyItem().contents as Any[]).map(String).filter((c) => !/[\r\n]$/.test(c)).length;
  const typeAt = async (story: Any, at: number, word: string) => {
    // A click at the new place first: the cursor moves there.
    hooks.typed(at);
    await wait(60);
    for (const ch of Array.from(word)) {
      at = hooks.watchInfo().cursor ?? at;
      story.insertionPoints.item(at).contents = ch;
      at++;
      hooks.typed(at);
      await wait(60);
    }
  };
  try {
    doc.viewPreferences.properties = { horizontalMeasurementUnits: id.MeasurementUnits.POINTS, verticalMeasurementUnits: id.MeasurementUnits.POINTS };
    const frame = doc.pages.item(0).textFrames.add({ geometricBounds: [40, 40, 760, 300] });
    frame.contents = [...TEXT, ...TEXT].join('\r');
    const story = frame.parentStory;
    story.texts.item(0).properties = { appliedFont: 'Minion Pro\tRegular', pointSize: 10, leading: 13, appliedLanguage: 'German: 2006 Reform' };
    hooks.setTarget(story);
    hooks.typed(undefined);

    // depth: the checkbox's slider value for this frame (260 pt measure at 10 pt: 4.3 em).
    const auto = hooks.ui({ zoneAuto: true }) as Any;
    const depth = { zoneAuto: auto.settings.zoneAuto === true, zoneEm: auto.settings.zoneEm, measure: auto.em?.measure, size: auto.em?.size };
    const depthOk = depth.zoneAuto && depth.measure > 0 && Math.abs(depth.zoneEm - Math.round((depth.measure / 6 / depth.size) * 10) / 10) < 0.051;

    // undo
    hooks.apply();
    await idle();
    // As the typing test: the watcher takes the story up after Preview before the first key.
    await wait(1400);
    const base = hooks.watchInfo().log.length;
    // Pauses as a person makes them: the watcher looks about every second or two (ADR-056).
    await typeAt(story, Number(story.paragraphs.item(1).index) + 90, 'Satz ');
    await wait(2500);
    await typeAt(story, Number(story.paragraphs.item(3).index) + 60, 'Wort ');
    await wait(2500);
    const undoName = String(doc.undoName);
    doc.undo();
    await wait(1500);
    const whileInStory = hooks.watchInfo().log.length - base;
    hooks.typed(undefined);
    await resetAfter(base);
    const resets = hooks.watchInfo().log.slice(base);
    const clean = (p: number) => String(story.paragraphs.item(p).contents).replace(/[\n-]/g, '');
    const undo = { undoName, whileInStory, resets: resets.map((r) => r.paragraphs), loose1: loose(story, 1), loose3: loose(story, 3), typed1: clean(1).includes('Satz '), typed3: clean(3).includes('Wort') };
    const undoOk = whileInStory === 0 && resets.length === 1 && undo.loose1 === 0 && undo.loose3 === 0 && undo.typed1 && undo.typed3;

    // details
    hooks.apply();
    await idle();
    hooks.applyWhole();
    await wait(300);
    await idle();
    const before = hooks.tickInfo();
    hooks.click('detailsToggle');
    await wait(200);
    const after = hooks.tickInfo();
    hooks.click('detailsToggle');
    const details = { before: before.status, after: after.status, report: after.report.length };
    const detailsOk = /frozen/.test(before.status) && after.status === before.status && after.report === '';

    // edges
    hooks.ui({ tracking: false, save: 'audit-breaks-only' });
    hooks.ui({ tracking: true, edges: 0 });
    hooks.ui({ load: 'audit-breaks-only' });
    await idle();
    const back = hooks.ui({ tracking: true }) as Any;
    hooks.ui({ load: 'audit-breaks-only', delete: true });
    await idle();
    const edges = { exactEdges: back.settings.exactEdges };
    const edgesOk = edges.exactEdges === 0;

    removeFlatter(story);

    // letters: after a Preview, the letter sliders move: Flatter measures again and every hyphen keeps the letters.
    hooks.ui({ minBefore: 3, minAfter: 4, emergency: true });
    hooks.apply();
    await idle();
    hooks.ui({ minBefore: 5, minAfter: 5, emergency: false });
    hooks.slide(2);
    await idle();
    const action = (hooks.result() as Any)?.action;
    const sides: [number, number][] = [];
    const count = (t: string) => t.replace(/[^\p{L}]/gu, '').length;
    for (let k = 0; k < Number(story.paragraphs.length); k++) {
      const lines = (story.paragraphs.item(k).lines.everyItem().contents as Any[]).map(String);
      lines.forEach((line, i) => {
        if (!/\p{L}-\n$/u.test(line) || i + 1 >= lines.length) return;
        sides.push([count(line.replace(/-\n$/, '').split(/\s/).pop()!.split('-').pop()!), count(lines[i + 1]!.split(/[\s-]/)[0]!)]);
      });
    }
    const letters = { action, hyphens: sides.length, minBefore: Math.min(99, ...sides.map((x) => x[0])), minAfter: Math.min(99, ...sides.map((x) => x[1])) };
    const lettersOk = /hyphenation setting changed/.test(String(action)) && letters.minBefore >= 5 && letters.minAfter >= 5;
    hooks.ui({ minBefore: 3, minAfter: 4, emergency: true, zoneAuto: true });
    removeFlatter(story);
    return { pass: depthOk && undoOk && detailsOk && edgesOk && lettersOk, depthOk, depth, undoOk, undo, detailsOk, details, edgesOk, edges, lettersOk, letters };
  } finally {
    hooks.typed(undefined);
    hooks.setTarget(undefined);
    doc.close(id.SaveOptions.NO);
  }
}
