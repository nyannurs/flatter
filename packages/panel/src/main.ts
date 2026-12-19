/**
 * Flatter panel (plan §6.3, §6.4). Live loop: slider input → debounce → plan on cached measurements → write the
 * previewed paragraphs' line breaks into the text (ADR-044; one undo step per drag).
 */
import { senseMultiplier, type Violation } from '@flatter/core';
import {
  clearMeasureCache,
  openPreview,
  previewUpdate,
  removeFlatter,
  storedSettings,
  storyLanguage,
  knownHyphenLanguage,
  startWholeStory,
  unfreezeFlatter,
  previewIsStale,
  isFrozen,
  hasFixedBreaks,
  resetEdited,
  stripEdited,
  keepBench,
  closeKeptBench,
  closeStrayBenches,
  setBenchOwner,
  setHiddenDocumentFolder,
  selfCheck,
  compatibilityAlarms,
  steeringFailed,
  isUserError,
  paragraphAt,
  changedParagraphs,
  autoZone,
  inPoints,
  asArray,
  type SelfCheckResult,
  type ApplyResult,
  type ApplySettings,
  type PreviewSession,
  type PreviewLine,
  type WholeStoryJob,
} from '@flatter/indesign-adapter';
import { heartbeat, idleLoop, later, pendingCount, pumpLater, type IdleLoop, type Later } from './idle.ts';
import { DiagnosticLog, formatDiagnostics } from './diagnostics.ts';

/** What the panel did lately, for Copy diagnostics (ADR-057). */
const diag = new DiagnosticLog();
import { checkDue, isNewer, LATEST_RELEASE_API, RELEASES_PAGE, tagFrom, type UpdateCache } from './update.ts';
import { startDevChannel } from './dev.ts';

type Any = any;
declare const require: (m: string) => Any;
/**
 * Set by build.mjs (`define`): true in "Flatter (dev)", false in the release. Used as it is, never through an alias
 * constant: esbuild folds the defined name while parsing and drops the dev-only branches (`if (FLATTER_DEV)`) and the
 * dev channel from the release bundle; an alias (`const DEV = FLATTER_DEV`) is only folded in the linker, too late for
 * that, and the release carried the dev code as dead functions (+28 KB, 2026-12-06).
 */
declare const FLATTER_DEV: boolean;
declare const FLATTER_VERSION: string;

const indesign = require('indesign');
const app = indesign.app;

const DEBOUNCE_MS = 30;
/** A slider that rests this long ends the drag: the next move opens a new undo step. */
const DRAG_ENDS_AFTER_MS = 250;
/** Live typing (ADR-044): how often the watched story's length is checked, and how long the measuring bench stays open
 * without typing. Typing ends when the cursor leaves the story's text (designer, 2026-12-06), not after a pause. */
const WATCH_MS = 100;
const BENCH_IDLE_MS = 30000;
/** Paragraphs after an edited one that are checked for lines InDesign broke on its own. */
const LOOSE_AHEAD = 40;

const $ = (id: string): Any => document.getElementById(id);
/** A slider's value: what was typed into its field when the slider cannot show it, else the slider's own. */
const num = (id: string) => typed.get(id)?.value ?? Number($(id).value);
const checked = (id: string) => !!$(id).checked;
const picked = (id: string, fallback: string) => String($(id).value || fallback);

interface PanelState {
  /** The preset last chosen or saved (Delete removes it). */
  preset?: string;
  /** The target story's measure and type size, for the rag depth in ems. */
  em?: { measure: number; size: number };
  emStory?: string;
  live?: PreviewSession;
  /** The previewed lines as set, for the line-end diagram. */
  lines?: PreviewLine[];
  /** Apply runs (synchronously, can take seconds on long stories); ticks wait for it. */
  busy: boolean;
  /** Input arrived while busy: run one more tick afterwards. */
  pending: boolean;
  /** A control in a modal dialog changed: the tick runs when the dialog closes (2026-12-17). */
  dialogTick?: boolean;
  /** Apply failed for this story: do not retry on every slider tick. */
  failed?: { storyId: string };
  storyId?: string;
  dragging: boolean;
  tickTimer?: Later;
  verifyTimer?: Later;
  lastTickMs?: number;
  lastResult?: ApplyResult;
  /** Breaks and levers of the last result, to tell the designer when a slider move changed no line (2026-12-07). */
  lastLines?: string;
  /** The notes section of the report is open. */
  showNotes?: boolean;
  /** The problems section of the report is open (closed by default, designer's wish 2026-12-06). */
  showProblems?: boolean;
  /** The result's details (edges, strict paragraphs, tracked lines, timings) are open. */
  showDetails?: boolean;
  /** Aesthetic (strict long/short) or functional rag (ADR-021). */
  style: 'aesthetic' | 'functional';
  /** The settings the last Preview or slider tick wrote (a released slider repeats its last value). */
  written?: string;
  /** What produced the latest result (for the alarm details). */
  lastAction: string;
  /** Steering failed and the story was measured again automatically; the first failure, for the alarm. */
  recovery?: { storyId: string; first: string };
  /** The paragraphs the live session works on: "" for the whole story, "3-7" for a preview on a selection. */
  scope?: string;
  /** The previewed paragraphs, kept when the text is deselected (Escape, a click elsewhere) until other text is selected. */
  preview?: { storyId: string; from: number; to: number };
  /** Apply to whole story is running (step by step, so the progress bar can redraw). */
  job?: WholeStoryJob;
  /** Cancel was pressed: the job stops and takes back what it wrote at the next step. */
  cancelWhole?: boolean;
  /** Time of the last result, for redrawing the report. */
  lastMs?: number;
  /** The story whose text carries Flatter's line breaks, watched for typing (ADR-044). */
  watch?: Watch;
}

interface Watch {
  story: Any;
  storyId: string;
  /** Story length and paragraph count after Flatter last wrote it (or after an undo). */
  length: number;
  paragraphs: number;
  /** Lowest and highest cursor positions seen while typing since the last re-set. */
  min?: number;
  max?: number;
  /** Last change seen; undefined when there is nothing to re-set. */
  changedAt?: number;
  /** The cursor's paragraph (start and text) at the last poll: a letter typed over a selected one keeps the length. */
  sample?: { start: number; text: string };
  /** The cheap signals at the last check (cursor paragraph, undo step) and when the story length was last read (ADR-056). */
  cheap?: string;
  lengthAt?: number;
  lastActivity: number;
  benchOpen: boolean;
  /** The last re-sets, for the dev test. */
  log: { ms: number; paragraphs: string; loose: number; missed: number; timings?: Record<string, number> }[];
  /** Paragraphs whose fixed breaks were taken out when typing began, since the last re-set (stripEdited, 2026-12-06). */
  stripped?: Set<number>;
  /** Where the cursor was last seen in the story's text: an edit noticed only after the cursor left still has a place. */
  lastSeen?: number;
  /** Paragraph starts and story length as Flatter left the story: the last resort for locating an edit (changedParagraphs). */
  baseStarts?: number[];
  baseLength?: number;
}
const state: PanelState = { dragging: false, busy: false, pending: false, style: 'aesthetic', lastAction: '' };

/** Stop the live loop: a slider move waiting, a verify waiting, a drag in progress (2026-11-26, audit). */
function stopLive(): void {
  state.tickTimer?.cancel();
  state.verifyTimer?.cancel();
  state.tickTimer = undefined;
  state.verifyTimer = undefined;
  state.pending = false;
  state.dialogTick = false;
  state.dragging = false;
}

/** Forget the live session: after Apply to whole story, Remove, Cancel or a failure, it no longer matches the document. */
function forgetSession(): void {
  state.live = undefined;
  state.preview = undefined;
  state.scope = undefined;
  state.failed = undefined;
  state.recovery = undefined;
  // The Preview's result goes with it: Details clicked after Apply to whole story showed its old numbers (audit 2026-12-09).
  state.lastResult = undefined;
  state.lastLines = undefined;
  state.lines = undefined;
  $('report').innerHTML = '';
}

/** The panel is free again: catch up with selection changes made meanwhile, then run a slider move that waited. */
function idle(): void {
  state.busy = false;
  const pending = state.pending;
  state.pending = false;
  onSelectionChanged();
  if (pending) onInput();
}

/** Laufweite is on unless every limit is at zero (ADR-073): then Flatter changes nothing but the breaks. */
function trackingOn(): boolean {
  return num('trackMax') > 0 || num('wordMin') < 100 || num('wordMax') > 100 || num('glyphMax') > 0;
}

function settingsFromUI(): ApplySettings {
  const tracking = trackingOn();
  return {
    // Rag depth and line-end range in ems of each paragraph's type size (2026-12-06, ADR-066).
    zoneEm: num('zone'),
    ...(checked('zoneAuto') ? { zoneAuto: true } : {}),
    bandEm: num('band'),
    phase: picked('phase', 'auto') as ApplySettings['phase'],
    mode: picked('mode', 'strict') as ApplySettings['mode'],
    hyphenation: picked('hyphenation', 'safe') as ApplySettings['hyphenation'],
    maxConsecutiveHyphens: num('maxHyph'),
    minBefore: num('minBefore'),
    minAfter: num('minAfter'),
    emergencyHyphens: checked('emergencyHyph'),
    sense: checked('sense'),
    senseBalance: num('senseBal') / 100,
    continuous: checked('continuous'),
    style: state.style,
    // Laufweite in precise mode (ADR-013): every line end is pulled onto its edge, within ±max.
    ...(tracking
      ? {
          tracking: { enabled: true, mode: 'precise' as const, max: num('trackMax'), glyphScaleMax: num('glyphMax') },
          wordSpaceShare: (num('wordMax') - 100) / 100,
          wordSpaceMinShare: (100 - num('wordMin')) / 100,
          // Calm spacing ↔ Exact edges (ADR-072): 100 = every line onto its edge, as before the slider existed.
          exactEdges: num('edges') / 100,
        }
      : {}),
    lineRules: { repeatedStarts: checked('ruleRepeat'), dashStarts: checked('ruleDash') },
  };
}

/**
 * Choose a picker's item. A UXP sp-picker's `value` has only a getter (setting it threw, which stopped the panel from
 * showing a story's stored settings, 2026-11-26): select the menu item with that value instead.
 */
function pick(id: string, value: string): void {
  const items = Array.from($(id).querySelectorAll('sp-menu-item') as ArrayLike<Any>);
  const index = items.findIndex((item) => String(item.getAttribute('value') ?? item.value) === value);
  if (index < 0) return;
  items.forEach((item, k) => (item.selected = k === index));
  try {
    $(id).selectedIndex = index;
  } catch {
    /* the selected item is enough */
  }
}

/** The slider's steps: 0.1 em. */
const toEm = (v: number) => Math.round(v * 10) / 10;
/** A measure assumed when none is known (shares of the measure saved before 2026-12-06 are converted with it). */
const DEFAULT_MEASURE_EM = 28;

function settingsToUI(s: ApplySettings): void {
  // Story records written before 2026-12-06 hold shares of the measure: converted with the story's measure and type
  // size (a 28 em measure when none is known), to the slider's 0.1 em steps. Flatter styles are converted once at start.
  const measureEm = state.em ? state.em.measure / state.em.size : DEFAULT_MEASURE_EM;
  const zoneEm = s.zoneEm ?? (s.zoneShare !== undefined ? toEm(s.zoneShare * measureEm) : undefined);
  if (zoneEm !== undefined) setSlider('zone', zoneEm);
  // Records and styles saved before 2026-12-09 have a depth in em and keep it (ADR-078).
  $('zoneAuto').checked = s.zoneAuto === true;
  const bandEm = s.bandEm ?? (s.bandShare !== undefined && zoneEm !== undefined ? toEm(s.bandShare * zoneEm) : undefined);
  if (bandEm !== undefined) setSlider('band', bandEm);
  if (s.phase) pick('phase', s.phase);
  if (s.mode) pick('mode', s.mode);
  if (s.hyphenation) pick('hyphenation', s.hyphenation);
  if (s.maxConsecutiveHyphens) setSlider('maxHyph', s.maxConsecutiveHyphens);
  // Records and styles saved before 2026-12-09 were set with 2 and 3 letters and no emergency rule (ADR-080).
  setSlider('minBefore', s.minBefore ?? 2);
  setSlider('minAfter', s.minAfter ?? 3);
  $('emergencyHyph').checked = s.emergencyHyphens === true;
  if (s.sense !== undefined) $('sense').checked = s.sense;
  setSlider('senseBal', (s.senseBalance ?? 0.5) * 100);
  if (s.continuous !== undefined) $('continuous').checked = s.continuous;
  state.style = s.style ?? 'aesthetic';
  if (!s.tracking?.enabled) {
    // Set without Laufweite (ADR-073): every limit at zero.
    breaksOnly();
  }
  // Older records and styles may carry limits beyond today's slider ranges (ADR-072): the slider shows its nearest value,
  // unless Advanced settings allows values past the limits (setSlider).
  if (s.tracking?.enabled && s.tracking.max !== undefined) setSlider('trackMax', s.tracking.max);
  // As in InDesign's Justification settings: minimum and maximum word spacing in percent (2026-12-03). Presets saved
  // before have one share for both directions.
  if (s.tracking?.enabled && s.wordSpaceShare !== undefined) setSlider('wordMax', Math.round(100 + s.wordSpaceShare * 100));
  if (s.tracking?.enabled && (s.wordSpaceShare !== undefined || s.wordSpaceMinShare !== undefined)) setSlider('wordMin', Math.round(100 - (s.wordSpaceMinShare ?? s.wordSpaceShare ?? 0.1) * 100));
  if (s.tracking?.enabled) setSlider('glyphMax', s.tracking.glyphScaleMax ?? 0);
  // A record with Laufweite but without the setting was set before the slider existed, with every line on its edge. A
  // record set with every limit at zero stores none: the slider keeps its place (audit 2026-12-09: it jumped to Exact).
  if (s.tracking?.enabled) setSlider('edges', Math.round((s.exactEdges ?? 1) * 100));
  $('ruleRepeat').checked = s.lineRules?.repeatedStarts ?? true;
  $('ruleDash').checked = s.lineRules?.dashStarts ?? true;
  syncLabels();
}

/** Dev channel only: the hyphenation dialog's layout, measured by the `ui` command's `peek` (2026-12-09). */
let devDialogLayout: unknown;
/** A control's box in the panel, rounded (dev measurements). */
function box(id: string): { top: number; bottom: number; left: number; right: number } | undefined {
  const r = $(id).getBoundingClientRect?.();
  return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) } : undefined;
}

/** Dev channel only: a story to work on instead of the selection (in a hidden throwaway document). */
let devStory: Any | undefined;

/** The story of the current selection: a text frame, or text / insertion point inside one. */
function targetStory(): Any | undefined {
  if (devStory?.isValid) return devStory;
  try {
    if (!app.documents.length) return undefined;
    const sel = app.selection;
    const first = Array.isArray(sel) ? sel[0] : sel?.[0];
    return first?.parentStory || undefined;
  } catch {
    /* no usable selection */
  }
  return undefined;
}

/**
 * The paragraphs of the selected text in this story, for a preview on a few paragraphs (2026-11-19); undefined for a
 * text frame, a cursor or text of another story (then Flatter works on the whole story).
 */
function selectedParagraphs(story: Any): { from: number; to: number } | undefined {
  try {
    const sel = app.selection;
    const first = Array.isArray(sel) ? sel[0] : sel?.[0];
    if (!first || first.constructorName === 'InsertionPoint' || first.constructorName === 'TextFrame') return undefined;
    if (!first.parentStory || storyKey(first.parentStory) !== storyKey(story)) return undefined;
    const n = Number(first.characters?.length ?? 0);
    if (!n) return undefined;
    const a = Number(first.characters.item(0).index);
    const b = Number(first.characters.item(n - 1).index);
    const raw = story.paragraphs.everyItem().index;
    const starts = (Array.isArray(raw) ? raw : [raw]).map(Number);
    return { from: paragraphAt(starts, a), to: paragraphAt(starts, b) };
  } catch {
    return undefined;
  }
}

const scopeKey = (scope: { from: number; to: number } | undefined) => (scope ? `${scope.from}-${scope.to}` : '');

/** Paragraphs Preview takes when no text is selected (ADR-036). */
const PREVIEW_PARAGRAPHS = 5;

/**
 * The paragraphs Preview works on for the current selection: the selected text's paragraphs; else up to five from the
 * paragraph the cursor is in, or from the first paragraph of the selected frame; else the story's first five.
 */
function selectionScope(story: Any): { from: number; to: number } {
  const selected = selectedParagraphs(story);
  if (selected) return selected;
  let at = 0;
  try {
    const sel = app.selection;
    const first = Array.isArray(sel) ? sel[0] : sel?.[0];
    if (first?.parentStory && storyKey(first.parentStory) === storyKey(story)) {
      if (first.constructorName === 'InsertionPoint') at = Number(first.index);
      else if (first.constructorName === 'TextFrame' && Number(first.characters.length)) at = Number(first.characters.item(0).index);
    }
  } catch {
    /* no usable selection: start at the top */
  }
  let starts: number[] = [0];
  try {
    const raw = story.paragraphs.everyItem().index;
    starts = (Array.isArray(raw) ? raw : [raw]).map(Number);
  } catch {
    /* empty story */
  }
  const from = paragraphAt(starts, at);
  return { from, to: Math.min(starts.length - 1, from + PREVIEW_PARAGRAPHS - 1) };
}

/**
 * The paragraphs Preview and the sliders work on: the selected text's, or else the preview shown last in this story,
 * or else what Preview would take. Never the whole story of its own accord: a long story set live is slow (ADR-036).
 * Deselecting the text to see the rag (Escape) keeps the preview (2026-11-19).
 */
function workingScope(story: Any): { from: number; to: number } {
  const selected = selectedParagraphs(story);
  if (selected) return selected;
  const p = state.preview;
  return p && p.storyId === storyKey(story) ? { from: p.from, to: p.to } : selectionScope(story);
}

/** The story to work on: the selection's, or the live session's when nothing is selected. */
function workingStory(): Any | undefined {
  const story = targetStory();
  if (story) return story;
  // Only in the document in front: sliders must not write into one the designer cannot see (audit 2026-12-03).
  const live = state.live?.story;
  if (!live?.isValid) return undefined;
  try {
    return Number(live.parent.id) === Number(app.activeDocument?.id) ? live : undefined;
  } catch {
    return undefined;
  }
}
const scopeText = (scope: { from: number; to: number }) => (scope.from === scope.to ? `¶ ${scope.from + 1}` : `¶ ${scope.from + 1}–${scope.to + 1}`);

const FROZEN_HINT = 'This story is frozen.';

/** Unfreeze shows only for a frozen story (Apply to whole story freezes; ADR-036). */
function updateUnfreezeButton(story: Any | undefined): void {
  $('unfreeze').style.display = story && isFrozen(story) ? '' : 'none';
}

/**
 * Unfreeze takes the fixed line breaks out again (the characters with the condition "Flatter frozen") and puts the
 * tracking back. The rag is not set live again: Preview, then Apply to whole story (ADR-036).
 */
function unfreeze(): void {
  // Like Remove: the story worked on, also with nothing selected (Escape after a Preview).
  const story = workingStory();
  if (!story) {
    setStatus('Select a text frame first.', 'bad');
    return;
  }
  if (refuseWhileBusy() || !isFrozen(story)) return;
  // Like Remove: a slider tick still waiting would set the rag again right after (audit 2026-12-04).
  stopLive();
  state.busy = true;
  setStatus('Unfreezing…', '', 'Long stories take a few seconds.');
  later(() => {
    try {
      stopWatching();
      const n = unfreezeFlatter(story);
      updateUnfreezeButton(story);
      state.live = undefined;
      state.failed = undefined;
      $('report').innerHTML = '';
      setStatus(`Unfrozen: ${n} line breaks and hyphens taken out.`, 'ok', 'Press Preview to adjust the rag, then Apply to whole story.');
    } catch (e) {
      fail(e);
    } finally {
      idle();
    }
  });
}

/**
 * A note when the story's language is one Flatter's own rules do not cover (anything but German and English): there
 * it uses only InDesign's hyphenation points, which Safe mode leaves out. The dictionary language itself is the
 * typographer's to assign in InDesign (the German / English buttons were removed, 2026-11-26).
 */
/** The story (and paragraph count) whose language the note shows: reading it costs a call per paragraph. */
let languageShown: { key: string; name: string } | undefined;

function showLanguage(story: Any | undefined): void {
  let name = '';
  if (story) {
    // Every cursor move lands here: the language is read again only for another story or a new paragraph (audit 2026-12-04).
    const key = `${storyKey(story)}:${Number(story.paragraphs.length)}`;
    if (languageShown?.key !== key) languageShown = { key, name: storyLanguage(story) };
    name = languageShown.name;
  }
  $('langNow').textContent = name && name !== 'mixed' && !knownHyphenLanguage(name) ? `${name}: InDesign's hyphenation only` : '';
}

function syncLabels(): void {
  // Aesthetic: strict long/short bands. Functional: one zone, a fluttering edge, Laufweite as a rescue.
  const functional = state.style === 'functional';
  $('styleAesthetic').selected = !functional;
  $('styleFunctional').selected = functional;
  // Phase and the rhythm across paragraphs mean nothing without long and short lines.
  $('phase').disabled = functional;
  $('continuous').disabled = functional;
  // No hints on the labels (designer, 2026-12-07): the slider's value says where it stands.
  $('edges').disabled = functional || !trackingOn();
  $('senseBal').disabled = !checked('sense');
  // The emergency rule takes a letter off the minimum before the hyphen: nothing to take at 2.
  $('emergencyHyph').disabled = num('minBefore') <= 2;
  // Aesthetic: how deep the short lines go in; Functional: the zone every line ends in. In ems of the type size (ADR-066).
  $('zoneLabel').textContent = functional ? 'Rag zone em' : 'Rag depth em';
  $('zoneAuto').textContent = functional ? 'Rag zone from column width' : 'Rag depth from column width';
  // From the column width (ADR-078): the slider shows the depth of the selected story's first paragraph, greyed out.
  const auto = checked('zoneAuto');
  $('zone').disabled = auto;
  if (auto && state.em && state.em.size > 0) {
    const measureEm = state.em.measure / state.em.size;
    // About two characters per em of measure, for the narrow-column rule (the adapter counts the real text).
    setSlider('zone', Math.max(1, Math.min(12, toEm(autoZone(state.em.measure, measureEm * 2) / state.em.size))));
  }
  showFields();
}

/** The target story's measure and type size, for the rag depth in ems (a few reads when the story changes). */
function readEm(story: Any | undefined): { measure: number; size: number } | undefined {
  if (!story) return undefined;
  try {
    return inPoints(() => {
      const frame = asArray(story.textContainers)[0];
      const para = story.paragraphs.item(0);
      if (!frame?.isValid || !para?.isValid) return undefined;
      const prefs = frame.textFramePreferences;
      const [, x1, , x2] = asArray(frame.geometricBounds).map(Number);
      const inset = asArray(prefs.insetSpacing).map(Number);
      const cols = Math.max(1, Number(prefs.textColumnCount) || 1);
      const gutter = Number(prefs.textColumnGutter) || 0;
      const inner = x2! - x1! - (inset[1] ?? 0) - (inset[3] ?? 0);
      const measure = (inner - gutter * (cols - 1)) / cols - Number(para.leftIndent) - Number(para.rightIndent);
      const size = Number(para.pointSize);
      return measure > 0 && size > 0 ? { measure, size } : undefined;
    });
  } catch {
    return undefined;
  }
}

// --- Flatter styles (presets until 2026-12-06): named settings kept on this computer (localStorage). -------------

// The storage key keeps its old name: Flatter styles saved as presets stay where they are.
const PRESETS_KEY = 'flatter-presets';

/** A JSON value from the panel's storage; `fallback` when there is none, or when it cannot be read or parsed. */
function readStorage<T>(key: string, fallback: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return v === null || v === undefined ? fallback : (v as T);
  } catch {
    return fallback;
  }
}

function loadPresets(): Record<string, ApplySettings> {
  const v = readStorage<unknown>(PRESETS_KEY, {});
  return v && typeof v === 'object' ? (v as Record<string, ApplySettings>) : {};
}

/**
 * Flatter styles saved before 2026-12-06 hold shares of the measure (zoneShare, bandShare); the sliders are in ems since
 * (ADR-066). Until now they were converted on every load with whichever story was selected, so one style meant
 * different values on different stories. Converted once at start with a 28 em measure and stored back (audit 2026-12-06).
 */
function migratePresets(): void {
  const presets = loadPresets();
  let changed = false;
  for (const s of Object.values(presets)) {
    if (s.zoneShare === undefined && s.bandShare === undefined) continue;
    const zoneEm = s.zoneEm ?? (s.zoneShare !== undefined ? toEm(s.zoneShare * DEFAULT_MEASURE_EM) : undefined);
    const bandEm = s.bandEm ?? (s.bandShare !== undefined && zoneEm !== undefined ? toEm(s.bandShare * zoneEm) : undefined);
    if (zoneEm !== undefined) s.zoneEm = zoneEm;
    if (bandEm !== undefined) s.bandEm = bandEm;
    delete s.zoneShare;
    delete s.bandShare;
    changed = true;
  }
  if (changed) storePresets(presets);
}

function storePresets(p: Record<string, ApplySettings>): boolean {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(p));
    return true;
  } catch {
    setStatus('Flatter styles could not be saved on this computer.', 'bad');
    return false;
  }
}

function showPresets(selected?: string): void {
  const menu = $('presetMenu');
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const names = Object.keys(loadPresets()).sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const item = document.createElement('sp-menu-item') as Any;
    item.setAttribute('value', name);
    item.textContent = name;
    if (name === selected) item.selected = true;
    menu.appendChild(item);
  }
  $('presetDelete').disabled = !selected;
}

function savePreset(): void {
  const name = String($('presetName').value ?? '').trim();
  if (!name) {
    setStatus('Type a name for the Flatter style first.', 'bad');
    return;
  }
  const presets = loadPresets();
  const replaced = name in presets;
  presets[name] = settingsFromUI();
  if (!storePresets(presets)) return;
  showPresets(name);
  state.preset = name;
  $('presetName').value = '';
  setStatus(`Flatter style "${name}" ${replaced ? 'replaced' : 'saved'}`, 'ok');
}

/**
 * Choosing a Flatter style sets the previewed paragraphs with it (ADR-036: a story selected without a Preview yet gets
 * one): the status says where, so the change in the text is no surprise (audit 2026-12-06).
 */
function loadPreset(): void {
  const name = picked('presetPick', '');
  const preset = name ? loadPresets()[name] : undefined;
  if (!preset) return;
  state.preset = name;
  $('presetDelete').disabled = false;
  settingsToUI(preset);
  const story = workingStory();
  setStatus(`Flatter style "${name}"${story ? ` · Preview on ${scopeText(workingScope(story))}` : ''}`, 'ok');
  scheduleTick();
}

/** The picker names a style only while the controls hold its values; any change takes the name off (audit 2026-12-06). */
function forgetPreset(): void {
  if (!state.preset) return;
  state.preset = undefined;
  showPresets();
  try {
    $('presetPick').selectedIndex = -1;
  } catch {
    /* no selected item is enough */
  }
}

/** Delete asks first: a second click within this time deletes (audit 2026-12-06). */
const DELETE_CONFIRM_MS = 5000;
let deletePending: { name: string; timer: Later } | undefined;

function deletePreset(confirmed = false): void {
  const name = state.preset;
  if (!name) return;
  if (!confirmed && deletePending?.name !== name) {
    deletePending?.timer.cancel();
    const question = `Delete "${name}"? Click Delete again.`;
    deletePending = {
      name,
      timer: later(() => {
        deletePending = undefined;
        if ($('status').textContent === question) setStatus('', '');
      }, DELETE_CONFIRM_MS),
    };
    setStatus(question, '');
    return;
  }
  deletePending?.timer.cancel();
  deletePending = undefined;
  const presets = loadPresets();
  delete presets[name];
  if (!storePresets(presets)) return;
  state.preset = undefined;
  showPresets();
  setStatus(`Flatter style "${name}" deleted`, 'ok');
}

/** A stored value inside a slider's range (sp-slider keeps a value outside it, and reads it back). */
function clampSlider(id: string, value: number): number {
  const el = $(id);
  const min = Number(el.min);
  const max = Number(el.max);
  return Math.min(Number.isFinite(max) ? max : value, Math.max(Number.isFinite(min) ? min : value, value));
}

// --- Number fields beside the sliders (designer, 2026-12-19) ----------------------------------------------------------
// Every slider with a value has a field: a typed value inside the slider's range is taken as it is (also between the
// slider's steps); outside it, the nearest end. Advanced settings (flyout menu) can allow values past the slider's ends.

/** The sliders with a number field (Shape ↔ Sense shows no number, designer 2026-12-07). */
const FIELD_SLIDERS = ['trackMax', 'wordMin', 'wordMax', 'glyphMax', 'edges', 'zone', 'band', 'maxHyph', 'minBefore', 'minAfter'];
/** Limits past which a value means nothing, kept with the override too: word spaces narrow up to 100 % and widen from it,
 * the slider mixes run 0–100, counts are whole numbers, depths and ranges are more than nothing. The hyphenation floors
 * (2 letters before, 3 after) are the adapter's (hyphenLimits). */
const FIELD_LIMITS: Record<string, { min?: number; max?: number; whole?: boolean }> = {
  trackMax: { min: 0 },
  wordMin: { min: 0, max: 100 },
  wordMax: { min: 100 },
  glyphMax: { min: 0 },
  edges: { min: 0, max: 100 },
  senseBal: { min: 0, max: 100 },
  zone: { min: 0.1 },
  band: { min: 0.1 },
  maxHyph: { min: 1, whole: true },
  minBefore: { min: 2, whole: true },
  minAfter: { min: 3, whole: true },
};
/** A value the slider cannot show (between its steps, or past its ends), with where the slider was put for it: moving the
 * slider away from there drops it. */
const typed = new Map<string, { value: number; shown: number }>();
/** Fields being typed into: not overwritten until the value is taken (Return or leaving the field). */
const editing = new Set<string>();
const ADVANCED_KEY = 'flatter-advanced';

/** Advanced settings: values past the sliders' ends allowed (kept on this computer). */
function overrideClamps(): boolean {
  try {
    return JSON.parse(localStorage.getItem(ADVANCED_KEY) ?? 'null')?.overrideClamps === true;
  } catch {
    return false;
  }
}

/** A value as the slider takes it: inside its range (unless the override allows more), inside its meaningful limits. */
function sliderValue(id: string, value: number): number {
  const lim = FIELD_LIMITS[id] ?? {};
  let v = lim.whole ? Math.round(value) : value;
  if (!overrideClamps()) v = clampSlider(id, v);
  if (lim.min !== undefined) v = Math.max(lim.min, v);
  if (lim.max !== undefined) v = Math.min(lim.max, v);
  return v;
}

/** Put a slider at a value; one it cannot show is kept beside it (num reads it). */
function setSlider(id: string, value: number): void {
  if (!Number.isFinite(value)) return;
  const v = sliderValue(id, value);
  const el = $(id);
  el.value = clampSlider(id, v);
  const shown = Number(el.value);
  if (shown === v) typed.delete(id);
  else typed.set(id, { value: v, shown });
}

/** Laufweite off (ADR-073): every limit at zero. */
function breaksOnly(): void {
  setSlider('trackMax', 0);
  setSlider('wordMin', 100);
  setSlider('wordMax', 100);
  setSlider('glyphMax', 0);
}

/** The fields show their sliders' values, and are greyed out with them. */
function showFields(): void {
  for (const id of FIELD_SLIDERS) {
    const field = $(`${id}Field`);
    if (!field) continue;
    field.disabled = !!$(id).disabled;
    if (editing.has(id)) continue;
    const text = String(Math.round(num(id) * 100) / 100);
    if (String(field.value ?? '') !== text) field.value = text;
  }
}

/** Take what was typed into a slider's field (Return or leaving it). Commas count as decimal points; nonsense is ignored. */
function commitField(id: string): void {
  editing.delete(id);
  const raw = String($(`${id}Field`).value ?? '')
    .replace(/[%±\s]/g, '')
    .replace(',', '.');
  const value = Number(raw);
  const before = num(id);
  if (raw !== '' && Number.isFinite(value)) setSlider(id, value);
  syncLabels();
  if (num(id) === before) return;
  diag.add('action', `typed ${id} = ${num(id)}`);
  if (['trackMax', 'wordMin', 'wordMax', 'glyphMax'].includes(id)) showEstimate(workingStory());
  onInput();
}

/** The Advanced settings checkbox: switched off, every value past a slider's end goes back to that end. */
function setOverrideClamps(on: boolean): void {
  try {
    localStorage.setItem(ADVANCED_KEY, JSON.stringify({ overrideClamps: on }));
  } catch {
    /* kept for this session by the checkbox only */
  }
  diag.add('note', `values beyond the slider limits ${on ? 'allowed' : 'not allowed'}`);
  if (on) return;
  let changed = false;
  for (const id of [...typed.keys()]) {
    const before = num(id);
    setSlider(id, before);
    if (num(id) !== before) changed = true;
  }
  syncLabels();
  if (changed) onInput();
}

function setStatus(text: string, kind: 'ok' | 'bad' | 'err' | '' = '', meta = '', details = ''): void {
  if (text) diag.add(kind === 'err' ? 'error' : 'status', meta ? `${text} · ${meta}` : text);
  const el = $('status');
  el.textContent = text;
  el.className = kind;
  $('meta').textContent = meta;
  // Details (the numbers behind a result) stay folded unless opened.
  $('details').textContent = details;
  $('detailsToggle').textContent = state.showDetails ? '▾ Details' : '▸ Details';
  $('detailsToggle').style.display = details ? '' : 'none';
  $('details').style.display = details && state.showDetails ? '' : 'none';
}

function renderResult(r: ApplyResult, ms?: number, act = true): void {
  state.lastResult = r;
  // The same lines as the tick before: the settings moved, but no line did. Said in the status, so a slider that changes
  // nothing (a limit no line needs at Calm spacing, for example) is not mistaken for a panel that stopped working.
  const lines = r.paragraphs.map((p) => p.plan.lines.map((l) => `${l.text.length}:${l.tracking}:${l.wordSpace}:${l.glyphScale}`).join(',')).join(';');
  const unchanged = act && state.lastLines !== undefined && state.lastLines === lines;
  if (act) state.lastLines = lines;
  let band = 0;
  let inRhythm = 0;
  let strict = 0;
  let worstMiss = 0;
  let hidden = 0;
  const problems: string[] = [];
  const notes: string[] = [];
  let mismatched = false;
  for (const p of r.paragraphs) {
    const visible = (line: number) => line < p.visibleLines;
    const broken = new Set(p.plan.violations.filter((v) => v.kind === 'band' || v.kind === 'contrast').map((v) => v.line));
    // Only the lines you can see count: overset lines are not set.
    const bandLines = p.plan.lines.filter((l) => l.kind === 'band' && visible(l.index));
    band += bandLines.length;
    inRhythm += bandLines.filter((l) => !broken.has(l.index)).length;
    if (p.plan.feasible) strict++;
    worstMiss = Math.max(worstMiss, p.plan.stats.edgeMiss);
    // One entry per line: its problems merged, worst severity first; hints go to the notes.
    const byLine = new Map<number, Violation[]>();
    for (const v of p.plan.violations) {
      if (v.line >= 0 && !visible(v.line)) {
        if (v.severity !== 'info') hidden++;
        continue;
      }
      const list = byLine.get(v.line) ?? [];
      list.push(v);
      byLine.set(v.line, list);
    }
    for (const [line, vs] of [...byLine.entries()].sort((x, y) => x[0] - y[0])) {
      const serious = vs.filter((v) => v.severity !== 'info');
      const hints = vs.filter((v) => v.severity === 'info');
      if (serious.length) {
        const cls = serious.some((v) => v.severity === 'error') ? 'err' : 'bad';
        problems.push(reportItem(p.index, line, cls, mergeMessages(serious)));
      }
      for (const h of hints) notes.push(reportItem(p.index, line, '', h.message));
    }
    if (!p.steered && p.mismatch) {
      const m = p.mismatch;
      const said = m.got
        ? `InDesign ended this line at “…${m.got.text.trim()}” instead of the planned “…${m.planned.text.trim()}”.`
        : 'InDesign did not set this line (overset or hidden).';
      problems.unshift(reportItem(p.index, m.line, 'err', said));
      mismatched = true;
    }
    if (p.unsupported.length) mismatched = true;
    for (const u of p.unsupported) problems.push(`<sp-body size="XS" class="bad">¶${p.index + 1}: contains a ${escapeHtml(u)}; Flatter cannot plan around it yet.</sp-body>`);
  }
  const allGood = inRhythm === band && r.linesAsPlanned === r.linesPlanned;
  const functional = state.style === 'functional';
  // The bare numbers (designer, 2026-12-07: nothing explained in the panel). The tick time stays in the dev channel.
  void ms;
  const edges = functional
    ? worstMiss > 0.05
      ? `Worst line ${worstMiss.toFixed(1)} pt outside the zone.`
      : 'Every line inside the zone.'
    : `Worst line ${worstMiss.toFixed(1)} pt off its edge.`;
  setStatus(
    `${allGood ? '✓' : '⚠'} ${inRhythm}/${band} lines ${functional ? 'inside the zone' : 'in rhythm'}`,
    allGood ? 'ok' : 'bad',
    `${r.linesAsPlanned}/${r.linesPlanned} set as planned` +
      (r.oversetLines ? ` · ${r.oversetLines} overset` : '') +
      (unchanged ? ' · unchanged' : '') +
      (problems.length ? ` · ${problems.length} ${problems.length === 1 ? 'problem' : 'problems'}` : ''),
  );
  const details = `${edges} ${r.trackedLines} lines tracked, ${r.spacedLines} with adjusted word spaces${r.scaledLines ? `, ${r.scaledLines} with scaled glyphs` : ''}.`;
  const parts: string[] = [];
  if (problems.length) {
    parts.push(`<sp-body size="XS" class="toggle" id="problemsToggle">${state.showProblems ? '▾' : '▸'} Problems (${problems.length})</sp-body>`);
    if (state.showProblems) {
      parts.push(...problems);
      // One sentence, once (designer, 2026-12-07): a soft rule gave way because every alternative broke a harder one.
      if (!mismatched) parts.push('<sp-body size="XS" class="dim">Within the current settings no arrangement avoids these.</sp-body>');
    }
  }
  if (hidden) parts.push(`<sp-body size="XS" class="dim">${hidden} more in overset lines.</sp-body>`);
  // Details and notes in one section, closed by default (designer, 2026-12-06): the numbers behind the result, the
  // line-ends summary, then the notes.
  parts.push(`<sp-body size="XS" class="toggle" id="notesToggle">${state.showNotes ? '▾' : '▸'} ${notes.length ? `Details and notes (${notes.length})` : 'Details'}</sp-body>`);
  if (state.showNotes) {
    parts.push(`<sp-body size="XS" class="dim">${escapeHtml(details)}</sp-body>`);
    if (state.lines?.length) parts.push(lineSummary(state.lines));
    parts.push(...notes);
  }
  $('report').innerHTML = parts.join('');
  // Redrawn for the Notes toggle: only the report, no re-measure and no alarm again.
  if (!act) return;
  const storyId = state.live ? storyKey(state.live.story) : undefined;
  if (steeringFailed(r) && storyId !== undefined && state.recovery?.storyId !== storyId) {
    // Lines that do not match their measurements look exactly like this, and Recompute cured every case so far
    // (2026-10-27): measure again once, automatically, before raising the alarm.
    state.recovery = { storyId, first: diagnosis(r) };
    setStatus('Lines did not match the plan. Measuring again…', '', '');
    later(() => recompute('automatic re-measure'));
    return;
  }
  if (state.recovery?.storyId === storyId && !steeringFailed(r)) {
    state.recovery = undefined;
    $('meta').textContent += ' · Measured again automatically.';
  }
  const alarms = compatibilityAlarms(r);
  if (alarms.length) {
    const before = state.recovery?.storyId === storyId ? `\n\nBefore measuring again:\n${state.recovery!.first}` : '';
    showAlarm(
      'InDesign behaved in a way Flatter does not expect. If this keeps happening, an InDesign update may have changed how it sets text.',
      alarms,
      `${alarms.join('\n')}\n\nlines as planned ${r.linesAsPlanned}/${r.linesPlanned}, probe check ${r.probeCheck.empty}/${r.probeCheck.checked} empty, paragraphs ${r.paragraphs.length}\n${diagnosis(r)}${before}`,
    );
  }
}

/**
 * The previewed lines' ends against their edges (ADR-044), as one line of text: how many land and the worst miss,
 * measured from InDesign's own positions. (A bar per line was dropped on 2026-12-03: the designer found it superfluous.)
 */
function lineSummary(lines: readonly PreviewLine[]): string {
  const rag = lines.filter((l) => l.kind === 'band');
  if (!rag.length) return '';
  const precise = rag.some((l) => l.precise);
  // Precise: the distance from the target. Otherwise: the distance outside the band (0 inside).
  const miss = (l: PreviewLine) => {
    if (l.actual === undefined) return Infinity;
    if (precise) return Math.abs(l.actual - l.target);
    return l.actual < l.band[0] ? l.band[0] - l.actual : l.actual > l.band[1] ? l.actual - l.band[1] : 0;
  };
  const landed = rag.filter((l) => miss(l) <= 0.1).length;
  const worst = Math.max(...rag.map(miss));
  const fin = Number.isFinite(worst);
  const text = precise
    ? `Line ends: ${landed} of ${rag.length} within 0.1 pt of their edge · ${fin ? `worst ${worst < 0.01 ? '0.00' : worst.toFixed(2)} pt` : 'some lines overset'}`
    : `Line ends: ${landed} of ${rag.length} inside their line-end range${fin && worst > 0.1 ? ` · worst ${worst.toFixed(1)} pt outside` : ''}`;
  return `<sp-body size="XS" class="dim">${text}</sp-body>`;
}

/** What happened, for the alarm details: the action, the story, the first line that differs, the settings. */
function diagnosis(r: ApplyResult): string {
  const p = r.paragraphs.find((x) => x.mismatch);
  const m = p?.mismatch;
  const end = (t: string) => JSON.stringify(t.trim().slice(-30));
  let units = '';
  try {
    units = String(state.live?.story.parent.viewPreferences.horizontalMeasurementUnits);
  } catch {
    /* not available */
  }
  return [
    `after ${state.lastAction || 'unknown'}, story ${state.live?.story.id ?? '?'}, units ${units}, tracked ${r.trackedLines}, word spaces ${r.spacedLines}, overset ${r.oversetLines}`,
    p && m
      ? `first difference ¶${p.index + 1} line ${m.line + 1}: planned ${end(m.planned.text)} (planned ${m.planned.width.toFixed(2)} pt), got ${m.got ? `${end(m.got.text)} (${m.got.width.toFixed(2)} pt)` : 'nothing'}`
      : 'no difference recorded',
    `settings ${JSON.stringify(settingsFromUI())}`,
  ].join('\n');
}

/** One sentence for all of a line's problems: a band miss and the hole it makes are one problem. */
function mergeMessages(vs: readonly Violation[]): string {
  const kinds = new Set(vs.map((v) => v.kind));
  return vs
    .filter((v) => !(v.kind === 'hole' && kinds.has('band')))
    .map((v) => (v.kind === 'band' && kinds.has('hole') ? `${v.message.replace(/\.$/, '')}: a hole in the rag.` : v.message))
    .join(' ');
}

/** One report entry. Entries about a line can be clicked to select that line in the document. */
function reportItem(paragraph: number, line: number, cls: string, message: string): string {
  const where = line >= 0 ? `¶${paragraph + 1}, line ${line + 1}` : `¶${paragraph + 1}`;
  const data = line >= 0 ? ` data-p="${paragraph}" data-l="${line}"` : '';
  return `<sp-body size="XS" class="${cls}${line >= 0 ? ' jump' : ''}"${data}>${where}: ${escapeHtml(message)}</sp-body>`;
}

/** Select line l of paragraph p in the document and scroll to it. */
function jumpTo(p: number, l: number): void {
  const story = state.live?.story ?? targetStory();
  if (!story) return;
  try {
    const line = story.paragraphs.item(p).lines.item(l);
    if (!line.isValid) {
      $('meta').textContent = `¶${p + 1}, line ${l + 1} is overset: it is not visible in any frame.`;
      return;
    }
    line.insertionPoints.item(0).select();
    line.showText();
  } catch {
    // The text changed since the report; nothing to show.
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fail(e: unknown): void {
  const message = String((e as Error)?.message ?? e);
  diag.add('error', `${message} @ ${String((e as Error)?.stack ?? '').split('\n').slice(1, 3).map((l) => l.trim()).join(' ← ')}`);
  if (isUserError(e)) {
    setStatus('Flatter could not finish', 'err', message);
    return;
  }
  setStatus('Flatter could not finish', 'err', 'Unexpected error: see the pink box at the top.');
  showAlarm('Something unexpected went wrong. This can mean an InDesign update changed something Flatter relies on.', [message], String((e as Error)?.stack ?? message));
}

// --- Compatibility alarm -------------------------------------------------------------------------

const CHECK_KEY = 'flatter-selfcheck';

function environment(): string {
  let platform = '';
  try {
    platform = String(require('os').platform());
  } catch {
    /* unknown */
  }
  return `Flatter ${FLATTER_VERSION} · InDesign ${String(app.version)}${platform ? ` · ${platform}` : ''}`;
}

/**
 * The pink box at the top of the panel: only for things that should never happen, so an InDesign
 * update that changes something Flatter relies on is noticed at once.
 */
function showAlarm(summary: string, lines: readonly string[], details: string): void {
  $('alarmTitle').textContent = 'COMPATIBILITY ALARM';
  $('alarmText').innerHTML = `<div class="alarm-lead">${escapeHtml(summary)}</div>` + lines.map((l) => `<div class="alarm-line">• ${escapeHtml(l)}</div>`).join('');
  $('alarmDetails').value = `${environment()}\n${new Date().toISOString()}\n\n${details}`;
  $('alarm').style.display = 'block';
  $('scroll').scrollTop = 0;
}

/**
 * The same box as a plain text box: when the clipboard refuses (Copy diagnostics), the text is shown selected, to copy
 * by hand. Both the synchronous failure and the rejected promise land here (audit 2026-12-06: one path showed nothing).
 */
function showTextToCopy(text: string): void {
  $('alarmTitle').textContent = 'Copy by hand';
  $('alarmText').innerHTML = '<div class="alarm-lead">The clipboard could not be used. Select the text below and press Cmd+C (Ctrl+C on Windows).</div>';
  $('alarmDetails').value = text;
  $('alarm').style.display = 'block';
  $('scroll').scrollTop = 0;
  $('alarmDetails').focus();
  $('alarmDetails').select?.();
}

function hideAlarm(): void {
  $('alarm').style.display = 'none';
}

function alarmState(): { visible: boolean; text: string; status: string; version: string } {
  return { visible: $('alarm').style.display !== 'none', text: String($('alarmText').textContent ?? ''), status: String($('status').textContent ?? ''), version: FLATTER_VERSION };
}

function loadCheck(): { indesign: string; plugin: string; ok: boolean; at?: string; ms?: number; checks?: string[] } | undefined {
  return readStorage(CHECK_KEY, undefined);
}

function storeCheck(r: SelfCheckResult): void {
  try {
    const checks = r.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : `: ${c.detail}`}`);
    localStorage.setItem(CHECK_KEY, JSON.stringify({ indesign: r.indesign, plugin: FLATTER_VERSION, ok: r.ok, at: new Date().toISOString(), ms: r.ms, checks }));
  } catch {
    /* no storage: the check runs again next time */
  }
}

/** Run the self-check (a hidden test document, a few seconds). Resolves when done. */
function runSelfCheck(auto: boolean): Promise<SelfCheckResult | undefined> {
  return new Promise((resolve) => {
    if (state.busy) {
      if (!auto) setStatus('Flatter is busy. Try the self-check again in a moment.', 'bad');
      resolve(undefined);
      return;
    }
    state.busy = true;
    setStatus(`Checking Flatter with InDesign ${String(app.version)}…`, '', auto ? 'Once after each update; a few seconds.' : 'A few seconds.');
    later(() => {
      let result: SelfCheckResult | undefined;
      try {
        result = selfCheck();
        storeCheck(result);
        if (result.ok) {
          hideAlarm();
          setStatus(`✓ Self-check passed on InDesign ${result.indesign}`, 'ok', `${result.checks.length} checks in ${result.ms} ms.`);
        } else {
          const failed = result.checks.filter((c) => !c.ok);
          showAlarm(
            `Flatter's self-check failed on InDesign ${result.indesign}. Something InDesign does has changed, so results may be wrong until Flatter is updated.`,
            failed.map((c) => `${c.name}: ${c.detail}`),
            result.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`).join('\n'),
          );
          setStatus('Self-check failed', 'err', 'See the pink box at the top.');
        }
      } catch (e) {
        showAlarm('The self-check could not run.', [String((e as Error)?.message ?? e)], String((e as Error)?.stack ?? e));
        setStatus('Self-check failed', 'err', 'See the pink box at the top.');
      } finally {
        idle();
      }
      resolve(result);
    }, 50);
  });
}

/** After an InDesign or Flatter update (or a failed check), check again once. */
function selfCheckIfNeeded(): void {
  // Busy with a Preview the user started first: try again shortly instead of skipping until the next start.
  if (state.busy) {
    later(selfCheckIfNeeded, 3000);
    return;
  }
  const last = loadCheck();
  if (!last || last.indesign !== String(app.version) || last.plugin !== FLATTER_VERSION || !last.ok) void runSelfCheck(true);
}

function copyAlarmDetails(): void {
  const text = String($('alarmDetails').value ?? '');
  try {
    const clip = (navigator as Any).clipboard;
    const done = clip?.setContent ? clip.setContent({ 'text/plain': text }) : clip?.writeText ? clip.writeText(text) : Promise.reject(new Error('no clipboard'));
    Promise.resolve(done).then(
      () => setStatus('Details copied', 'ok', 'Paste them into a message to the developer.'),
      () => selectAlarmDetails(),
    );
  } catch {
    selectAlarmDetails();
  }
}

function selectAlarmDetails(): void {
  $('alarmDetails').focus();
  $('alarmDetails').select?.();
  setStatus('Press Cmd+C to copy the selected details.', '', '');
}

/** Measure afresh (for example after formatting changed inside a paragraph), then preview. */
function recompute(action: string): void {
  clearMeasureCache();
  state.live = undefined;
  state.failed = undefined;
  apply(action);
}

/**
 * The panel does one thing at a time: Preview, Apply to whole story, Remove rag and Unfreeze say so when pressed
 * meanwhile instead of doing nothing (audit 2026-12-06). A busy mark with no work waiting was already cleared by rescue().
 */
function refuseWhileBusy(): boolean {
  if (!state.busy) return false;
  setStatus('Flatter is busy; try again in a moment.', 'bad');
  return true;
}

/**
 * Preview: measure, probe, plan and write the paragraphs of workingScope live (sliders move them in real time).
 * `fresh` takes the paragraphs from the current selection, as the Preview button does.
 */
function apply(action = 'Preview', fresh = false): void {
  const story = workingStory();
  if (!story) {
    setStatus('Select a text frame first.', 'bad');
    return;
  }
  if (refuseWhileBusy()) return;
  flushTyping();
  // A drag of the previous session must not run on the new one.
  stopLive();
  state.busy = true;
  state.failed = undefined;
  setStatus('Measuring…', '', 'Text and hyphenation.');
  $('report').innerHTML = '';
  // Let the panel paint the status before the long synchronous work starts.
  const scope = fresh ? selectionScope(story) : workingScope(story);
  later(() => {
    try {
      // Live typing follows (ADR-044): its first re-set reuses this measuring bench instead of building one.
      keepBench(story.parent);
      const { live, report } = openPreview(story, settingsFromUI(), scope);
      state.lastAction = action;
      state.live = live;
      state.lines = report.lines;
      state.storyId = storyKey(story);
      state.scope = scopeKey(scope);
      state.preview = { storyId: storyKey(story), ...scope };
      state.written = JSON.stringify(settingsFromUI());
      state.lastMs = report.ms;
      renderResult(report.result, report.ms);
      updateUnfreezeButton(story);
      showTarget(story);
      watchStory(story);
    } catch (e) {
      state.live = undefined;
      state.failed = { storyId: storyKey(story) };
      // The bench stays for the story still watched, in its own document (keepBench closes another document's).
      keepBench(state.watch ? state.watch.story.parent : undefined);
      fail(e);
    } finally {
      idle();
    }
  }, 30);
}

// --- Apply to whole story -----------------------------------------------------------------------

const RATE_KEY = 'flatter-rate-paragraphs';

/**
 * Milliseconds per paragraph of Apply to whole story on this computer, learned from the runs so far (with and without
 * Laufweite). No default (designer, 2026-12-07: an estimate is shown only when it can be accurate): the first run shows
 * no time until its own speed is known, and measuring from a panel is many times slower than the figure a script gives.
 */
function loadRate(tracking: boolean): number | undefined {
  const r = readStorage<Record<string, unknown> | undefined>(RATE_KEY, undefined);
  const v = Number(r?.[tracking ? 'tracking' : 'plain']);
  return v > 0 ? v : undefined;
}

function storeRate(tracking: boolean, msPerParagraph: number): void {
  if (!(msPerParagraph > 0)) return;
  try {
    const r = JSON.parse(localStorage.getItem(RATE_KEY) ?? 'null') ?? {};
    const old = Number(r[tracking ? 'tracking' : 'plain']);
    r[tracking ? 'tracking' : 'plain'] = old > 0 ? (old + msPerParagraph) / 2 : msPerParagraph;
    localStorage.setItem(RATE_KEY, JSON.stringify(r));
  } catch {
    /* no storage: no estimate until a run on this computer */
  }
}

const seconds = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
};

/** Paragraph and character count of a story (cheap: two reads). */
function storySize(story: Any): { paragraphs: number; chars: number } {
  try {
    return { paragraphs: Number(story.paragraphs.length), chars: Number(story.characters.length) };
  } catch {
    return { paragraphs: 0, chars: 0 };
  }
}

/** The line under the buttons: how much Apply to whole story will set, and about how long it takes. */
function showEstimate(story: Any | undefined): void {
  if (!story) {
    $('estimate').textContent = '';
    return;
  }
  const { paragraphs } = storySize(story);
  const rate = loadRate(trackingOn());
  $('estimate').textContent = paragraphs ? `${paragraphs} ¶${rate ? ` · about ${seconds(paragraphs * rate)}` : ''}` : '';
}

function showProgress(label: string, fraction: number, done: string, left: string): void {
  $('progress').style.display = '';
  $('progressLabel').textContent = label;
  $('progressBar').style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
  $('progressDone').textContent = done;
  $('progressLeft').textContent = left;
}

/** While the whole story is set, no setting can change: what is written is what the panel shows afterwards. */
function lockPanel(locked: boolean): void {
  $('settings').className = locked ? 'locked' : '';
  for (const el of Array.from(document.querySelectorAll('#settings sp-slider, #settings .num, #settings sp-picker, #settings sp-checkbox, #settings sp-action-button') as ArrayLike<Any>)) el.disabled = locked;
  $('preview').disabled = locked;
  $('applyWhole').disabled = locked;
  $('remove').disabled = locked;
  $('unfreeze').disabled = locked;
  if (!locked) {
    $('progress').style.display = 'none';
    $('presetDelete').disabled = !state.preset;
    // Controls that depend on others (Phase with the functional style, Shape ↔ Sense) get their state back.
    syncLabels();
  }
}

/**
 * Apply to whole story (ADR-036): every paragraph with the panel's settings, written as fixed line breaks (frozen),
 * step by step so the progress bar redraws and Cancel works. InDesign stays usable between steps.
 */
function applyWhole(): void {
  const story = workingStory();
  if (!story) {
    setStatus('Select a text frame first.', 'bad');
    return;
  }
  if (refuseWhileBusy()) return;
  flushTyping();
  stopLive();
  state.busy = true;
  state.cancelWhole = false;
  const settings = settingsFromUI();
  const tracking = !!settings.tracking?.enabled;
  const { paragraphs } = storySize(story);
  const rate = loadRate(tracking);
  const t0 = Date.now();
  lockPanel(true);
  setStatus('', '');
  $('report').innerHTML = '';
  showProgress('Measuring the text…', 0, '', rate ? `about ${seconds(paragraphs * rate)}` : '');
  const finish = () => {
    state.job = undefined;
    lockPanel(false);
    try {
      updateUnfreezeButton(story);
      showTarget(story);
      watchStory(story);
    } catch {
      /* the story is gone (document closed, frames deleted) */
    }
    idle();
  };
  const step = () => {
    const job = state.job;
    if (!job) return;
    try {
      if (state.cancelWhole) {
        const back = job.cancel();
        forgetSession();
        finish();
        setStatus('Cancelled', '', back ? 'The story is as it was before.' : 'The line breaks were taken out again; press Remove rag to restore the original paragraph settings.');
        return;
      }
      const done = job.step();
      const p = job.progress();
      if (done) {
        const r = job.result!;
        storeRate(tracking, (Date.now() - t0) / Math.max(1, paragraphs));
        forgetSession();
        state.storyId = storyKey(story);
        finish();
        const missed = r.missed ? ` ${r.missed} ${r.missed === 1 ? 'line' : 'lines'} did not fit and broke early.` : '';
        setStatus(`Whole story set and frozen in ${seconds(Date.now() - t0)}`, r.missed ? 'bad' : 'ok', `${r.paragraphs} paragraphs, ${r.lines} lines.${missed}`, `${r.breaks} fixed line breaks, ${r.hyphens} with a hyphen.`);
        return;
      }
      // The bar follows the whole job (ADR-059): measuring (about two thirds of the time on long stories), planning,
      // writing the breaks, checking. The time left follows from the speed so far.
      const part = p.total ? p.done / p.total : 1;
      const overall = p.phase === 'measuring' ? 0.65 * part : p.phase === 'planning' ? 0.66 : p.phase === 'writing' ? 0.66 + 0.32 * part : 0.98;
      const elapsed = Date.now() - t0;
      // The time left follows from the speed so far; before 3 % is done it is a guess from earlier runs, or nothing.
      const left = overall > 0.03 ? (elapsed * (1 - overall)) / overall : rate ? Math.max(0, paragraphs * rate - elapsed) : undefined;
      const label = p.phase === 'measuring' ? 'Measuring the text…' : p.phase === 'planning' ? 'Planning the line breaks…' : p.phase === 'checking' ? 'Checking the lines…' : 'Writing the line breaks…';
      const doneText = p.phase === 'measuring' ? `${p.done} of ${p.total} paragraphs` : `${Math.round(overall * 100)} %`;
      showProgress(label, overall, doneText, left === undefined ? '' : `about ${seconds(left)} left`);
    } catch (e) {
      forgetSession();
      finish();
      fail(e);
      return;
    }
    later(step);
  };
  // Let the panel paint the bar before the first (longest) step starts.
  later(() => {
    try {
      keepBench(story.parent);
      state.job = startWholeStory(story, settings);
    } catch (e) {
      forgetSession();
      finish();
      fail(e);
      return;
    }
    step();
  }, 30);
}

function remove(): void {
  const story = workingStory();
  if (!story) {
    setStatus('Select a text frame first.', 'bad');
    return;
  }
  if (refuseWhileBusy()) return;
  // A slider tick or verify still waiting would set the rag again right after it was removed.
  stopLive();
  // The status first, the work a moment later: on a long story Remove takes seconds (ADR-061), which looked like a hang.
  state.busy = true;
  setStatus('Removing the rag…', '', 'Long stories take a few seconds.');
  later(() => {
    try {
      stopWatching();
      const r = removeFlatter(story);
      forgetSession();
      updateUnfreezeButton(story);
      const lost = r.paragraphsNotFound ? ` ${r.paragraphsNotFound} could not be matched (paragraph deleted or its start rewritten) and stay as they are.` : '';
      setStatus('Rag removed', r.paragraphsNotFound ? 'bad' : '', `${r.settingsRestored} settings restored.${lost}`);
      $('report').innerHTML = '';
      showTarget(story);
    } catch (e) {
      fail(e);
    } finally {
      idle();
    }
  });
}

/** Slider or option changed. Debounced; the first tick of a drag opens the undo step. */
function onInput(): void {
  // The controls no longer hold a saved style's values: the picker stops naming one.
  forgetPreset();
  scheduleTick();
}

/** Set the previewed paragraphs with the controls as they are now, after the debounce. */
function scheduleTick(): void {
  syncLabels();
  state.tickTimer?.cancel();
  state.tickTimer = later(tick, DEBOUNCE_MS);
}

/** Where each slider tick's time went, for the dev channel (2026-12-05: ticks of 0.3–2.2 s in a 184-page document). */
const tickTrace: { at: number; total: number; parts: Record<string, number> }[] = [];

function tick(): void {
  const tStart = Date.now();
  const parts: Record<string, number> = {};
  let tLap = tStart;
  const lap = (name: string) => {
    parts[name] = Date.now() - tLap;
    tLap = Date.now();
  };
  const story = workingStory();
  lap('story');
  if (!story) return;
  // InDesign refuses every DOM write while one of the panel's dialogs is open ("Cannot handle the request because a
  // modal dialog or alert is active", 1.0.5 on a huge story, 2026-12-17): a change made in the hyphenation settings
  // dialog is set once the designer closes it.
  if (dialogOpen()) {
    state.dialogTick = true;
    return;
  }
  if (state.busy) {
    state.pending = true;
    return;
  }
  flushTyping();
  lap('flushTyping');
  // After a failed Preview, sliders do not retry (each retry would freeze InDesign again).
  if (state.failed && state.failed.storyId === storyKey(story)) return;
  try {
    if (!state.live || state.storyId !== storyKey(story) || !state.live.story.isValid || state.scope !== scopeKey(workingScope(story))) {
      apply(state.live && state.storyId === storyKey(story) ? 'slider on another selection' : 'slider on a new story');
      return;
    }
    lap('scope');
    const stale = previewIsStale(state.live);
    lap('staleCheck');
    if (stale) {
      // The text or its formatting changed since Flatter wrote it: measure again first.
      state.live = undefined;
      apply('re-measure after an edit (slider)');
      return;
    }
    const settings = settingsFromUI();
    const key = JSON.stringify(settings);
    // Letting go of a slider sends its last value again: no second "Flatter: Adjust" step (audit 2026-12-04).
    if (key === state.written) return;
    // Keep phrases together is part of what Preview measures (the phrase costs): measure again (audit 2026-12-04). So
    // are the letters on each side of a hyphen and the emergency rule (the hyphenation points, ADR-080).
    const was = state.written ? (JSON.parse(state.written) as ApplySettings) : undefined;
    if (was && (was.sense !== settings.sense || was.minBefore !== settings.minBefore || was.minAfter !== settings.minAfter || was.emergencyHyphens !== settings.emergencyHyphens)) {
      state.live = undefined;
      apply('phrases or hyphenation setting changed');
      return;
    }
    const t0 = Date.now();
    const report = previewUpdate(state.live, settings, !state.dragging);
    lap('previewUpdate');
    for (const [k, v] of Object.entries(report.timings ?? {})) parts[`  ${k}`] = v;
    state.written = key;
    // Flatter's own writes are not typing.
    if (state.watch) resetBaseline(state.watch);
    state.dragging = true;
    state.lastTickMs = Date.now() - t0;
    state.lastAction = 'slider';
    state.lines = report.lines;
    state.lastMs = state.lastTickMs;
    renderResult(report.result, state.lastTickMs);
    lap('render');
    tickTrace.push({ at: tStart, total: Date.now() - tStart, parts });
    if (tickTrace.length > 50) tickTrace.shift();
    state.verifyTimer?.cancel();
    state.verifyTimer = later(() => {
      state.dragging = false;
    }, DRAG_ENDS_AFTER_MS);
  } catch (e) {
    // For example after Cmd+Z took back the preview: the session no longer matches the document.
    sessionFailed(story, e);
  }
}

/** A slider move failed: forget the session and stop retrying on this story until Preview is pressed. */
function sessionFailed(story: Any, e: unknown): void {
  stopLive();
  state.live = undefined;
  state.failed = { storyId: story ? storyKey(story) : '' };
  fail(e);
}

/** The first few words of a story (reads only its start: the whole text of a long story on every selection is slow). */
function storyStart(story: Any): string {
  let text = '';
  try {
    const n = Number(story.characters.length);
    const c = n ? story.insertionPoints.itemByRange(0, Math.min(n, 120)).texts.item(0).contents : '';
    text = Array.isArray(c) ? c.join('') : String(c);
  } catch {
    /* empty story */
  }
  return text.replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
}

/** The story line: its first words and the paragraphs Preview works on; the estimate under the buttons. */
function showTarget(story: Any): void {
  if (state.emStory !== storyKey(story)) {
    state.emStory = storyKey(story);
    state.em = readEm(story);
    syncLabels();
  }
  const words = storyStart(story);
  const preview = state.preview?.storyId === storyKey(story) ? state.preview : undefined;
  const selected = selectedParagraphs(story);
  const scope = selected ? `Selected ${scopeText(selected)}` : preview ? `Preview on ${scopeText(preview)}` : `Preview takes ${scopeText(selectionScope(story))}`;
  $('target').textContent = `${words}… · ${scope}`;
  showEstimate(story);
}

/**
 * A story's key: story ids are unique only within one document (a Save As copy or two documents from one template
 * share them; audit 2026-12-03: a slider moved in document B rewrote document A).
 */
function storyKey(story: Any): string {
  return `${Number(story?.parent?.id)}:${Number(story?.id)}`;
}

// --- Live typing (ADR-044) ---------------------------------------------------------------------

/** Dev channel only: a cursor position for a hidden document (it has no selection). */
let devCursor: number | undefined;

/** The cursor's story index when it is in this story. */
function cursorIn(story: Any): number | undefined {
  if (devStory?.isValid) return devCursor;
  try {
    const sel = app.selection;
    const first = Array.isArray(sel) ? sel[0] : sel?.[0];
    if (!first || !first.parentStory || storyKey(first.parentStory) !== storyKey(story)) return undefined;
    // Text only: a selected frame (Escape after typing) has a page-item index, not a story position (audit 2026-12-03).
    if (first.constructorName === 'TextFrame') return undefined;
    const index = Number(first.index);
    return Number.isFinite(index) ? index : undefined;
  } catch {
    return undefined;
  }
}

/** Watch a story whose text carries Flatter's line breaks; anything else stops watching. */
function watchStory(story: Any | undefined): void {
  if (story && state.watch?.storyId === storyKey(story)) {
    resetBaseline(state.watch);
    return;
  }
  // Typing still waiting for its pause is re-set before the watch moves on (audit 2026-12-03: a click into another
  // frame within the pause left the edited paragraph with its old breaks).
  flushTyping();
  // The bench stays for a story of the same document (keepBench closes it for another document).
  stopWatching(true);
  try {
    if (!story?.isValid || !hasFixedBreaks(story)) {
      // Nothing to watch: a bench kept for it (Preview failed, Apply to whole story cancelled) closes.
      keepBench(undefined);
      return;
    }
    keepBench(story.parent);
    state.watch = { story, storyId: storyKey(story), length: 0, paragraphs: 0, lastActivity: Date.now(), benchOpen: true, log: [] };
    resetBaseline(state.watch);
    watcher();
  } catch {
    stopWatching();
    keepBench(undefined);
  }
}

function stopWatching(keepTheBench = false): void {
  if (!state.watch) return;
  state.watch = undefined;
  if (!keepTheBench) keepBench(undefined);
}

/** The story as Flatter left it: nothing to re-set. */
function resetBaseline(w: Watch): void {
  w.length = Number(w.story.length);
  w.paragraphs = Number(w.story.paragraphs.length);
  w.baseLength = w.length;
  try {
    w.baseStarts = asArray(w.story.paragraphs.everyItem().index).map(Number);
  } catch {
    w.baseStarts = undefined;
  }
  w.min = w.max = w.changedAt = undefined;
  w.stripped = undefined;
  w.sample = cursorParagraph(w.story);
  // The next check compares the cheap signals afresh and reads the length once.
  w.cheap = undefined;
  w.lengthAt = undefined;
  // Flatter just wrote with a bench that it kept open: the idle close counts from now (audit 2026-12-03).
  w.benchOpen = true;
  w.lastActivity = Date.now();
}

/** The paragraph the cursor is in, when it is a plain cursor in this story. */
function cursorParagraph(story: Any): { start: number; text: string } | undefined {
  if (devStory?.isValid) return undefined;
  try {
    const sel = app.selection;
    const first = Array.isArray(sel) ? sel[0] : sel?.[0];
    if (!first || first.constructorName !== 'InsertionPoint' || storyKey(first.parentStory) !== storyKey(story)) return undefined;
    const para = first.paragraphs.item(0);
    return { start: Number(para.index), text: String(para.contents) };
  } catch {
    return undefined;
  }
}

/** Typing still waiting for its pause is re-set now, before anything forgets it. */
function flushTyping(): void {
  const w = state.watch;
  if (!w || w.changedAt === undefined || state.busy || state.job) return;
  resetTyped(w, false);
}

/** What the watcher's checks cost (dev: `watch` command). */
const pollStats = { n: 0, total: 0, max: 0, last: 0, at: 0, gaps: [] as number[] };

/**
 * The watcher runs as an InDesign idle task (ADR-048): InDesign calls it only when no click, keystroke or redraw is
 * waiting, so a check never delays the designer's input, in the document or in the panel.
 */
let watchLoop: IdleLoop | undefined;

function watcher(): IdleLoop {
  return (watchLoop ??= idleLoop(FLATTER_DEV ? 'flatter-dev-watch' : 'flatter-watch', WATCH_MS, pollTyping));
}

/**
 * Dev: the last time the panel's timers and InDesign's idle calls ran, each written by itself into an app label every
 * two seconds (`flatter-dev-hb-timer`, `flatter-dev-hb-idle`), so a stuck panel shows which of the two stopped.
 */
let hbIdle = 0;
function devHeartbeat(): void {
  setInterval(() => {
    try {
      app.insertLabel('flatter-dev-hb-timer', String(Date.now()));
    } catch {
      /* quitting */
    }
  }, 2000);
}

function pollTyping(): void {
  if (FLATTER_DEV && Date.now() - hbIdle > 2000) {
    hbIdle = Date.now();
    try {
      app.insertLabel('flatter-dev-hb-idle', String(hbIdle));
    } catch {
      /* quitting */
    }
  }
  // Waiting work first: a Preview or a self-check never hangs on a timer that stopped (ADR-052).
  pumpLater();
  const w = state.watch;
  if (!w) return;
  // How regularly InDesign calls the watcher (dev `watch`): the last 200 gaps between calls.
  const at = Date.now();
  if (pollStats.at) pollStats.gaps.push(at - pollStats.at);
  if (pollStats.gaps.length > 200) pollStats.gaps.shift();
  pollStats.at = at;
  if (state.busy || state.job) return;
  // Another Flatter build (a dev build beside the release) was used last: it handles the typing.
  if (!isActiveBuild()) return;
  const t0 = Date.now();
  try {
    pollOnce(w);
  } finally {
    const ms = Date.now() - t0;
    pollStats.n++;
    pollStats.total += ms;
    pollStats.max = Math.max(pollStats.max, ms);
    pollStats.last = ms;
  }
}

/** How often the story length is read without a cheap signal changing (an edit made some other way: a script, Find/Change). */
const LENGTH_EVERY_MS = 2000;

/** Dev: the watcher's recent decisions (2026-12-06, typing that is noticed late). */
const watchTrace: { at: number; type: string; [k: string]: unknown }[] = [];
const noteWatch = (type: string, data: Record<string, unknown>) => {
  if (!FLATTER_DEV) return;
  watchTrace.push({ at: Date.now(), type, ...data });
  if (watchTrace.length > 300) watchTrace.shift();
};

function pollOnce(w: Watch): void {
  const now = Date.now();
  try {
    if (!w.story.isValid) return stopWatching();
    // Cheap signals first (ADR-056): the length of a long story costs about 5 ms to read from a script and several
    // times that from the panel, ten times a second; in the designer's 185,000-character story clicks in the panel got
    // lost meanwhile. Typing changes the cursor's paragraph; the length is read when a signal changed, or now and then.
    const sample = cursorParagraph(w.story);
    if (sample) w.lastSeen = sample.start;
    else if (devStory?.isValid && devCursor !== undefined) w.lastSeen = devCursor;
    let undo = '';
    try {
      undo = String(w.story.parent.undoName);
    } catch {
      /* no document */
    }
    const cheap = `${undo}\u0000${sample?.start ?? ''}\u0000${sample?.text ?? ''}`;
    if (cheap === w.cheap && now - (w.lengthAt ?? 0) < LENGTH_EVERY_MS) {
      if (w.changedAt !== undefined && leftTheStory(w)) resetTyped(w);
      else if (w.changedAt === undefined && w.benchOpen && now - w.lastActivity > BENCH_IDLE_MS) {
        closeKeptBench();
        w.benchOpen = false;
      }
      return;
    }
    w.cheap = cheap;
    w.lengthAt = now;
    const length = Number(w.story.length);
    noteWatch('read', { length, was: w.length, changedAt: w.changedAt, cursor: cursorIn(w.story), undo });
    // A letter typed over a selected letter keeps the length: the cursor's paragraph text tells (audit 2026-12-03).
    const retyped = length === w.length && !!sample && !!w.sample && sample.start === w.sample.start && sample.text !== w.sample.text;
    w.sample = sample;
    if (length !== w.length || retyped) {
      w.length = length;
      w.lastActivity = now;
      // Cmd+Z or Redo brought back text Flatter had already set: nothing to do (typing empties the redo list).
      let undone = false;
      try {
        undone = String(w.story.parent.redoName) !== '';
      } catch {
        /* no document */
      }
      if (undone) {
        noteWatch('undone', { redo: String(w.story.parent.redoName), length, base: w.baseLength });
        // Back to the text as Flatter left it: nothing to re-set. Otherwise an earlier edit of this burst is still there
        // (typing in ¶A, then in ¶B, Cmd+Z takes back only ¶B; audit 2026-12-09: ¶A stayed without its breaks), or a
        // Redo brought one back: the burst stays pending and is re-set when the cursor leaves the story. Paragraphs the
        // undo gave back their breaks are taken out again when typed in.
        if (w.changedAt === undefined || length === w.baseLength) resetBaseline(w);
        else w.stripped = undefined;
        return;
      }
      const cursor = cursorIn(w.story);
      // The cursor left before the change was noticed (a quick click outside): its last place in the story.
      const at = cursor ?? w.lastSeen;
      if (at !== undefined) {
        w.min = Math.min(w.min ?? at, at);
        w.max = Math.max(w.max ?? at, at);
      }
      w.changedAt = now;
      calmWhileTyping(w, cursor);
      return;
    }
    if (w.changedAt !== undefined && leftTheStory(w)) {
      resetTyped(w);
    } else if (w.changedAt === undefined && w.benchOpen && now - w.lastActivity > BENCH_IDLE_MS) {
      closeKeptBench();
      w.benchOpen = false;
    }
  } catch {
    /* the document is closing; the next poll stops */
  }
}

/**
 * Typing has begun in a paragraph Flatter set (2026-12-06): its fixed breaks come out at once (stripEdited), so it reads
 * as ordinary text while the designer types instead of lines broken where they no longer fit; the re-set after the
 * pause sets it again. Once per paragraph and burst, and not after a Return (the re-set sorts that out).
 */
function calmWhileTyping(w: Watch, cursor: number | undefined): void {
  if (cursor === undefined) return;
  try {
    const story = w.story;
    if (Number(story.paragraphs.length) !== w.paragraphs) return;
    const starts = asArray(story.paragraphs.everyItem().index).map(Number);
    const paragraph = paragraphAt(starts, cursor);
    if (w.stripped?.has(paragraph)) return;
    (w.stripped ??= new Set()).add(paragraph);
    const t0 = Date.now();
    const r = stripEdited(story, paragraph, cursor);
    if (!r.removed) return;
    diag.add('note', `typing in ¶${paragraph + 1}: its ${r.removed} fixed characters taken out until the re-set (${Date.now() - t0} ms)`);
    // Flatter's own change is not typing: the watch takes the text as it is now, the edit stays located at the cursor.
    w.length = Number(story.length);
    w.sample = cursorParagraph(story);
    w.cheap = undefined;
    // Positions seen earlier in this burst: before the paragraph they stay, after it they move back by what came out,
    // inside it they become the cursor's new place.
    const start = starts[paragraph]!;
    const end = starts[paragraph + 1] ?? Number.POSITIVE_INFINITY;
    const shift = (x: number | undefined): number | undefined => (x === undefined || x < start ? x : x >= end ? x - r.removed : (r.cursor ?? x));
    w.min = shift(w.min);
    w.max = shift(w.max);
    if (r.cursor !== undefined && devStory?.isValid) devCursor = r.cursor;
  } catch {
    /* the re-set after the pause still comes */
  }
}

/**
 * Typing is done when the cursor is no longer in the story's text (designer, 2026-12-06): a click outside the story,
 * Escape (the frame is selected then), another document. A pause, moving to another paragraph of the story or a click
 * in the panel are not: re-setting after a third of a second without a key set paragraphs mid-sentence, and keys typed
 * during a long re-set landed in a paragraph that had just been rearranged.
 */
function leftTheStory(w: Watch): boolean {
  if (devStory?.isValid) return devCursor === undefined;
  return cursorIn(w.story) === undefined;
}

/** After typing: re-set the edited paragraphs, then later ones whose lines InDesign broke on its own. */
function resetTyped(w: Watch, settle = true): void {
  const story = w.story;
  const t0 = Date.now();
  state.busy = true;
  w.benchOpen = true;
  try {
    const cursor = cursorIn(story);
    const starts = asArray(story.paragraphs.everyItem().index).map(Number);
    const added = starts.length - w.paragraphs;
    const length = Number(story.length);
    const at = (i: number | undefined) => (i === undefined ? undefined : paragraphAt(starts, Math.max(0, Math.min(length, i))));
    // Where the text changed; the cursor only when no change was located (it may have moved on since: Escape, a click
    // into a far paragraph, Cmd+Down would otherwise re-set everything in between).
    const edits = [at(w.min), at(w.max)].filter((p): p is number => p !== undefined);
    let marks = edits.length ? edits : [at(cursor)].filter((p): p is number => p !== undefined);
    // Noticed only after the cursor left, with no place seen (2026-12-06): the paragraphs whose length changed.
    if (!marks.length && w.baseStarts && w.baseLength !== undefined) {
      const changed = changedParagraphs(w.baseStarts, w.baseLength, starts, length);
      if (changed) marks = [changed.from, changed.to];
    }
    if (!marks.length) return;
    // A Return splits a paragraph: the one before the cursor's is edited too.
    const from = Math.max(0, Math.min(...marks) - Math.max(0, added));
    const to = Math.max(...marks);
    let r = resetEdited(story, undefined, { from, to, added }, cursor, LOOSE_AHEAD);
    if (!r) return;
    diag.add('note', `re-set ${scopeText(r.live.scope)}: ${Date.now() - t0} ms, ${r.report.missed ? `${r.report.missed} paragraph(s) with lines InDesign broke early` : 'every line as planned'} · ${Object.entries(r.report.timings ?? {}).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    // A line InDesign broke before Flatter's break leaves a word alone on a short line (2026-12-06, the designer's long
    // paragraph after a burst of typing): measure the paragraphs again from scratch and set them once more.
    if (r.report.missed) {
      clearMeasureCache();
      const again = resetEdited(story, undefined, { from: r.live.scope.from, to: r.live.scope.to, added: 0 }, r.cursor ?? cursor, LOOSE_AHEAD);
      if (again) {
        r = again;
        diag.add('note', `re-set again after a full measure: ${again.report.missed ? `${again.report.missed} still with early lines` : 'every line as planned'}`);
      }
    }
    // Paragraphs added or joined before or inside the preview move it: the sliders keep working on the same text
    // (audit 2026-12-04).
    const p = state.preview;
    if (added && p && p.storyId === storyKey(story)) {
      if (from < p.from) {
        p.from = Math.max(0, p.from + added);
        p.to = Math.max(p.from, p.to + added);
      } else if (from <= p.to) p.to = Math.max(p.from, p.to + added);
      if (state.storyId === p.storyId) state.scope = scopeKey(p);
    }
    if (devStory?.isValid && r.cursor !== undefined) devCursor = r.cursor;
    const loose = r.followed.length;
    const ms = Date.now() - t0;
    state.lines = r.report.lines;
    w.log.push({ ms, paragraphs: scopeText(r.live.scope), loose, missed: r.report.missed, timings: r.report.timings, ...(devStory?.isValid ? { detail: r.report.result.paragraphs.map((p) => ({ p: p.index, planned: p.plan.lines.length, steered: p.steered, set: asArray(story.paragraphs.item(p.index).lines.everyItem().contents).map((c: Any) => String(c).slice(-6)).join('|') })) } : {}) });
    if (w.log.length > 20) w.log.shift();
    const more = loose ? `, then ${loose} later ${loose === 1 ? 'paragraph' : 'paragraphs'}` : '';
    setStatus('Re-set after typing', r.report.missed ? 'bad' : 'ok', `${scopeText(r.live.scope)}${more} in ${ms} ms.`);
  } catch (e) {
    fail(e);
  } finally {
    try {
      resetBaseline(w);
    } catch {
      /* the story is gone */
    }
    // Called on the way into another action (flushTyping): that action carries on, no catch-up of the selection.
    if (settle) idle();
    else state.busy = false;
  }
}

function onSelectionChanged(): void {
  // InDesign calls this on every selection change: a story removed meanwhile must not end in an error dialog (audit
  // 2026-12-05); the failure goes to Copy diagnostics instead.
  try {
    selectionChanged();
  } catch (e) {
    diag.add('error', `selection: ${String((e as Error)?.message ?? e)}`);
  }
}

function selectionChanged(): void {
  // Flatter's own hidden measuring document opens and closes while it works.
  if (state.busy) return;
  // Typing ends when the cursor leaves the story's text (Escape, a click outside it): set the edited paragraphs now.
  const typed = state.watch;
  if (typed && typed.changedAt !== undefined && !state.job && isActiveBuild() && leftTheStory(typed)) resetTyped(typed, false);
  const story = targetStory();
  // Nothing selected (Escape to look at the rag): the panel keeps showing the story it works on.
  if (!story && state.live?.story?.isValid) {
    showTarget(state.live.story);
    return;
  }
  if (!story) {
    $('target').textContent = 'Select a text frame or put the cursor in text.';
    showEstimate(undefined);
    showLanguage(undefined);
    updateUnfreezeButton(undefined);
    return;
  }
  showTarget(story);
  showLanguage(story);
  updateUnfreezeButton(story);
  if (state.watch?.storyId !== storyKey(story)) watchStory(story);
  if (state.storyId !== storyKey(story)) {
    state.live = undefined;
    state.failed = undefined;
    state.preview = undefined;
    state.storyId = storyKey(story);
    // The other story's result goes with it: its Problems list stayed on screen, and a line clicked there selected a
    // line of the wrong story (audit 2026-12-06).
    $('report').innerHTML = '';
    state.lastResult = undefined;
    state.lastLines = undefined;
    state.lines = undefined;
    state.lastMs = undefined;
    const stored = storedSettings(story);
    if (stored) {
      // The controls now show the story's own settings, not a saved style's.
      forgetPreset();
      settingsToUI(stored);
    }
    if (stored && isFrozen(story)) setStatus(FROZEN_HINT, '', 'Preview re-sets a few paragraphs; Unfreeze takes the fixed line breaks out.');
    else if (stored) setStatus('Flatter is on this story.', '', 'Press Preview to adjust it.');
    else setStatus('', '');
  }
}

/**
 * The selection listener, registered once per panel start. A panel reloaded (UXP Developer Tool) or updated without an
 * InDesign restart left its old listener behind, and InDesign then showed "Script context is not available anymore"
 * on every selection. Each listener carries a label naming its owner (the release or the dev build), so a new start
 * removes its own old one and never another plugin's (listener ids start again after a restart, 2026-11-26).
 */
function listenForSelection(): void {
  const owner = BUILD;
  try {
    const raw = app.eventListeners.everyItem().getElements();
    for (const l of Array.isArray(raw) ? raw : [raw]) {
      if (l?.isValid && String(l.eventType) === 'afterSelectionChanged' && l.extractLabel('flatter-owner') === owner) l.remove();
    }
  } catch {
    /* nothing to remove */
  }
  const listener = app.addEventListener('afterSelectionChanged', onSelectionChanged);
  try {
    listener.insertLabel('flatter-owner', owner);
  } catch {
    /* the next start cannot clean up; harmless */
  }
}

// --- New version available (ADR-050) --------------------------------------------------------------

const UPDATE_KEY = 'flatter-update';

function readUpdateCache(): UpdateCache | undefined {
  const v = readStorage<Partial<UpdateCache> | undefined>(UPDATE_KEY, undefined);
  return v && typeof v.checkedAt === 'number' ? (v as UpdateCache) : undefined;
}

/** Show the line when the release tag is newer than this build; hide it otherwise. */
function showUpdate(tag: string | undefined): void {
  const el = $('update');
  const newer = !!tag && isNewer(tag, FLATTER_VERSION);
  el.textContent = newer ? `New version ${tag!.replace(/^v/, '')} available` : '';
  el.style.display = newer ? '' : 'none';
}

/**
 * Ask GitHub for the latest release, at most once a day (the answer is kept in the panel's storage). Quietly does
 * nothing offline, when GitHub refuses (rate limit) or when the request is not allowed.
 */
async function checkForUpdate(): Promise<void> {
  const cache = readUpdateCache();
  showUpdate(cache?.latest);
  if (!checkDue(cache, Date.now())) return;
  try {
    const res = await fetch(LATEST_RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
    const tag = res.ok ? tagFrom(await res.json()) : undefined;
    const next: UpdateCache = { checkedAt: Date.now(), latest: tag ?? cache?.latest };
    try {
      localStorage.setItem(UPDATE_KEY, JSON.stringify(next));
    } catch {
      /* asked again next start */
    }
    showUpdate(next.latest);
  } catch {
    /* offline: the line stays as it was */
  }
}

/** The GitHub page with the download, in the designer's browser. */
function openReleases(): void {
  try {
    void require('uxp').shell.openExternal(RELEASES_PAGE, 'Flatter opens its download page on GitHub.');
  } catch {
    setStatus(`Download the new version from ${RELEASES_PAGE}`, 'ok');
  }
}

/**
 * Which Flatter build the designer used last (2026-12-06): with a dev build loaded beside the installed release, both
 * watched the same story and re-set it on their own; their breaks piled up (216 in a paragraph of about 110 lines). Only
 * the build used last changes text after typing; any click or move in a panel claims it.
 */
const BUILD = FLATTER_DEV ? 'flatter-dev' : 'flatter';
const ACTIVE_LABEL = 'flatter-active-build';

function claimActive(): void {
  try {
    if (String(app.extractLabel(ACTIVE_LABEL)) !== BUILD) app.insertLabel(ACTIVE_LABEL, BUILD);
  } catch {
    /* quitting */
  }
}

function isActiveBuild(): boolean {
  try {
    const active = String(app.extractLabel(ACTIVE_LABEL));
    return !active || active === BUILD;
  } catch {
    return true;
  }
}

/**
 * Every click, slider move and change in the panel passes here first (ADR-055). The panel's code runs one thing at a
 * time, so when a click arrives nothing else is running: work that should have started already starts now, and a
 * busy mark with no work left waiting is a leftover and goes. The designer's 0.9.1 panel ignored every button, Remove
 * rag included, with InDesign and the panel's code both idle (2026-12-04).
 */
function rescue(e?: Any): void {
  // Clicks and changes claim the build in use; a slider's input events (one per pixel) do not: each claim is an
  // app-label round trip into InDesign (audit 2026-12-06).
  if (e?.type !== 'input') claimActive();
  try {
    if (e && e.type !== 'input') {
      let el = e.target;
      while (el && !el.id && el.parentElement) el = el.parentElement;
      if (el?.id && el.id !== 'diagnostics') diag.add('action', `${e.type} ${el.id}${state.busy ? ' (busy)' : ''}`);
    }
    pumpLater();
    if (state.busy && !state.job && !pendingCount()) {
      const now = Date.now();
      const line = `the panel was marked busy with no work waiting; continuing (timer ${heartbeat.timer ? now - heartbeat.timer : '?'} ms ago, idle call ${heartbeat.idle ? now - heartbeat.idle : '?'} ms ago)`;
      console.warn(`[flatter] ${line}`);
      diag.add('note', line);
      state.busy = false;
      state.pending = false;
    }
  } catch {
    /* never in the way of the click itself */
  }
}

/** The diagnostics report: facts about this InDesign and the panel's state, the self-check, the last events. */
function diagnosticsText(): string {
  const now = Date.now();
  const facts: [string, string | number | boolean | undefined][] = [];
  const fact = (label: string, read: () => string | number | boolean | undefined) => {
    try {
      facts.push([label, read()]);
    } catch (e) {
      facts.push([label, `(could not read: ${String((e as Error)?.message ?? e)})`]);
    }
  };
  let locale = '';
  let uxp = '';
  try {
    locale = String(app.locale);
  } catch {
    /* unknown */
  }
  try {
    uxp = String(require('uxp').versions?.uxp ?? '');
  } catch {
    /* unknown */
  }
  let platform = '';
  try {
    const os = require('os');
    platform = `${String(os.platform())} ${String(os.release?.() ?? '')}`.trim();
  } catch {
    /* unknown */
  }
  fact('Open documents', () => Number(app.documents.length));
  const story = workingStory();
  if (story) {
    fact('Story', () => { const s = storySize(story); return `${s.paragraphs} ¶, ${s.chars} characters, ${Number(story.textContainers.length)} frames`; });
    fact('Story language', () => languageShown?.name || undefined);
    fact('Flatter on this story', () => (isFrozen(story) ? 'frozen (Apply to whole story)' : hasFixedBreaks(story) ? 'preview breaks' : storedSettings(story) ? 'settings stored' : 'no'));
    fact('Document units', () => String(story.parent.viewPreferences.horizontalMeasurementUnits));
  } else facts.push(['Story', 'none selected']);
  fact('Busy', () => state.busy);
  fact('Whole-story job running', () => !!state.job);
  fact('Watching for typing', () => !!state.watch);
  fact('Preview paragraphs', () => (state.preview ? `${state.preview.from + 1}–${state.preview.to + 1}` : undefined));
  fact('Work waiting', () => pendingCount());
  fact('Panel timer last ran', () => (heartbeat.timer ? `${now - heartbeat.timer} ms ago` : 'never'));
  fact('InDesign idle call last ran', () => (heartbeat.idle ? `${now - heartbeat.idle} ms ago` : 'never'));
  fact('Typing check', () => (pollStats.n ? `${pollStats.n} checks, mean ${(pollStats.total / pollStats.n).toFixed(1)} ms, max ${pollStats.max} ms` : undefined));
  fact('Settings', () => JSON.stringify(settingsFromUI()));
  const check = loadCheck();
  return formatDiagnostics(
    {
      flatter: FLATTER_VERSION,
      indesign: String(app.version),
      platform,
      locale,
      uxp,
      facts,
      selfCheck: check ? [`${check.ok ? 'passed' : 'FAILED'} on InDesign ${check.indesign}, Flatter ${check.plugin}${check.at ? `, ${check.at}` : ''}${check.ms ? ` (${check.ms} ms)` : ''}`, ...(check.checks ?? [])] : ['not run yet'],
    },
    diag.list(),
    now,
  );
}

/** Open one of the panel's dialogs (flyout menu or dev channel); a dialog already open stays as it is. */
/**
 * Window sizes for the dialogs (2026-12-09): InDesign does not size a dialog's window by its content, so the
 * hyphenation settings were cut off at the bottom. UXP's own call takes the size and lets the window be made taller.
 */
const DIALOG_SIZES: Record<string, { width: number; height: number }> = { hyphDialog: { width: 310, height: 580 } };

const DIALOG_IDS = ['hyphDialog', 'aboutDialog'];

/** Whether one of the panel's modal dialogs is open: InDesign refuses DOM writes meanwhile. */
function dialogOpen(): boolean {
  return DIALOG_IDS.some((id) => !!($(id) as unknown as { open?: boolean }).open);
}

/** A dialog closed (its promise settled or its close event): a change made inside it is set now. */
function dialogClosed(): void {
  if (!state.dialogTick || dialogOpen()) return;
  state.dialogTick = false;
  diag.add('note', 'dialog closed: setting the change made in it');
  scheduleTick();
}

function openDialog(id: string, what: string): void {
  const d = $(id) as unknown as { open?: boolean; showModal?: () => unknown; show?: () => unknown; uxpShowModal?: (o: unknown) => unknown };
  if (d.open) return;
  try {
    const size = DIALOG_SIZES[id];
    const r = size && d.uxpShowModal ? d.uxpShowModal({ resize: 'vertical', size }) : d.showModal ? d.showModal() : d.show?.();
    // The promise settles when the dialog closes (Done, Esc, the window's close button); the close event is the second
    // way to hear of it. Whichever comes first runs the waiting tick, the other finds nothing waiting.
    Promise.resolve(r).then(dialogClosed, dialogClosed);
  } catch (e) {
    diag.add('error', `${what} dialog: ${String((e as Error)?.message ?? e)}`);
  }
}

/** The hyphenation settings dialog (with the Advanced section at its foot). */
function openHyphenationSettings(): void {
  $('overrideClamps').checked = overrideClamps();
  openDialog('hyphDialog', 'hyphenation settings');
}

/** Advanced settings (designer, 2026-12-19): the Advanced section of the same settings window, scrolled into view. */
function openAdvanced(): void {
  $('overrideClamps').checked = overrideClamps();
  openDialog('hyphDialog', 'hyphenation settings');
  later(() => {
    try {
      const body = $('hyphDialog').querySelector('.dialog-body');
      if (body) body.scrollTop = body.scrollHeight;
      $('advSection').scrollIntoView?.();
    } catch {
      /* the window shows the section anyway when it is tall enough */
    }
  }, 150);
}

/** About Flatter: the version and who built it (designer, 2026-12-07). */
function openAbout(): void {
  $('aboutName').textContent = `Flatter ${FLATTER_VERSION}`;
  openDialog('aboutDialog', 'about');
}

/** Copy the diagnostics to the clipboard; if the clipboard refuses, show the text to select by hand. */
function copyDiagnostics(): void {
  const text = diagnosticsText();
  const note = $('diagnosticsNote');
  const shown = () => {
    note.style.display = '';
    note.textContent = 'Copied.';
  };
  try {
    const clip = (navigator as Any).clipboard;
    const done = clip?.setContent ? clip.setContent({ 'text/plain': text }) : clip?.writeText ? clip.writeText(text) : Promise.reject(new Error('no clipboard'));
    Promise.resolve(done).then(shown, () => showTextToCopy(text));
  } catch {
    showTextToCopy(text);
  }
}

/**
 * Every press, release, click and focus change the panel receives, with whether it was busy (2026-12-05: clicks that
 * sometimes need a second try). A press without a click after it means the panel got the press but the control did
 * not act; no press at all means InDesign never handed the click to the panel. The last 200, for the dev channel; the
 * presses also go to Copy diagnostics.
 */
const pointerTrace: { at: number; type: string; id: string; busy: boolean; job: boolean; x?: number; y?: number }[] = [];

function tracePointer(e: Any): void {
  try {
    let el = e?.target;
    while (el && !el.id && el.parentElement) el = el.parentElement;
    const id = String(el?.id ?? (e?.target === window ? 'window' : e?.target?.tagName ?? '?'));
    pointerTrace.push({ at: Date.now(), type: String(e?.type), id, busy: !!state.busy, job: !!state.job, ...(typeof e?.clientX === 'number' ? { x: Math.round(e.clientX), y: Math.round(e.clientY) } : {}) });
    if (pointerTrace.length > 200) pointerTrace.shift();
    if (e?.type === 'pointerdown') diag.add('action', `press ${id}${state.busy ? ' (busy)' : ''}`);
    else if (e?.type === 'focus' || e?.type === 'blur') diag.add('note', `panel ${e.type}`);
  } catch {
    /* never in the way of the click itself */
  }
}

function init(): void {
  // Capture: before any control's own handler.
  for (const name of ['click', 'input', 'change']) document.addEventListener(name, rescue, true);
  for (const name of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) document.addEventListener(name, tracePointer, true);
  for (const name of ['focus', 'blur']) window.addEventListener(name, tracePointer);
  // Measuring documents carry the build's name: the release and the dev panel never close each other's (audit 2026-12-04).
  setBenchOwner(BUILD);
  // A measuring document left open (a reload of the panel) closes now (2026-12-03).
  closeStrayBenches();
  // Hidden documents open from named files in the panel's data folder: no "Untitled-N" numbers used up (ADR-051).
  try {
    // The files already there, read first: InDesign is never asked to open a file that does not exist.
    void require('uxp')
      .storage.localFileSystem.getDataFolder()
      .then(async (folder: Any) => {
        const names = (await folder.getEntries()).map((e: Any) => String(e.name));
        setHiddenDocumentFolder(String(folder.nativePath), names);
      })
      .catch(() => undefined);
  } catch {
    /* plain new documents */
  }
  // Sliders set the text when they are let go (2026-12-05); while one moves only its label follows. Setting the text on
  // every move kept the panel busy for most of a drag, and a release that arrived meanwhile could be lost: the slider
  // then stayed stuck as if still held (designer's 184-page document), and the next click only ended that drag.
  for (const id of ['zone', 'band', 'maxHyph', 'minBefore', 'minAfter', 'senseBal', 'trackMax', 'wordMin', 'wordMax', 'glyphMax', 'edges']) {
    $(id).addEventListener('input', () => {
      // The slider moved away from a typed value it could not show: from now on it is the slider's own.
      const t = typed.get(id);
      if (t && Number($(id).value) !== t.shown) typed.delete(id);
      syncLabels();
    });
    $(id).addEventListener('change', onInput);
  }
  for (const id of FIELD_SLIDERS) {
    const field = $(`${id}Field`);
    field.addEventListener('input', () => editing.add(id));
    field.addEventListener('change', () => commitField(id));
    field.addEventListener('blur', () => editing.has(id) && commitField(id));
    field.addEventListener('keydown', (e: Any) => {
      if (e.key === 'Enter') commitField(id);
      else if (e.key === 'Escape') {
        editing.delete(id);
        showFields();
      }
    });
  }
  $('overrideClamps').checked = overrideClamps();
  $('overrideClamps').addEventListener('change', () => setOverrideClamps(checked('overrideClamps')));
  for (const id of ['phase', 'mode', 'hyphenation', 'sense', 'continuous', 'ruleRepeat', 'ruleDash', 'emergencyHyph']) $(id).addEventListener('change', onInput);
  $('zoneAuto').addEventListener('change', () => {
    syncLabels();
    onInput();
  });
  $('presetPick').addEventListener('change', loadPreset);
  $('presetSave').addEventListener('click', savePreset);
  // Return in the name field saves too (audit 2026-12-06).
  $('presetName').addEventListener('keydown', (e: Any) => {
    if (e.key === 'Enter') savePreset();
  });
  $('presetDelete').addEventListener('click', () => deletePreset());
  migratePresets();
  showPresets();
  // The estimate depends on Laufweite (more writes).
  for (const id of ['trackMax', 'wordMin', 'wordMax', 'glyphMax']) $(id).addEventListener('change', () => showEstimate(workingStory()));
  // Preview measures afresh each time (it was Recompute too): five paragraphs measure in well under a second.
  $('preview').addEventListener('click', () => {
    if (refuseWhileBusy()) return;
    state.recovery = undefined;
    clearMeasureCache();
    state.live = undefined;
    state.failed = undefined;
    apply('Preview', true);
  });
  $('remove').addEventListener('click', remove);
  $('applyWhole').addEventListener('click', applyWhole);
  $('cancelWhole').addEventListener('click', () => {
    state.cancelWhole = true;
    $('progressLabel').textContent = 'Cancelling…';
  });
  const setStyle = (style: 'aesthetic' | 'functional') => {
    if (state.style === style) return;
    state.style = style;
    onInput();
  };
  $('styleAesthetic').addEventListener('click', () => setStyle('aesthetic'));
  $('styleFunctional').addEventListener('click', () => setStyle('functional'));
  $('alarmRecheck').addEventListener('click', () => void runSelfCheck(false));
  $('alarmClose').addEventListener('click', hideAlarm);
  $('alarmCopy').addEventListener('click', copyAlarmDetails);
  $('brand').textContent = `Flatter v. ${FLATTER_VERSION}`;
  later(selfCheckIfNeeded, 1500);
  // The idle loop runs from the start: it also starts work whose timer did not fire (ADR-052).
  watcher();
  if (FLATTER_DEV) devHeartbeat();
  $('unfreeze').addEventListener('click', unfreeze);
  $('detailsToggle').addEventListener('click', () => {
    state.showDetails = !state.showDetails;
    $('detailsToggle').textContent = state.showDetails ? '▾ Details' : '▸ Details';
    $('details').style.display = state.showDetails && $('details').textContent ? '' : 'none';
  });
  $('report').addEventListener('click', (e: Any) => {
    let el = e.target;
    if (el?.id === 'notesToggle' || el?.parentElement?.id === 'notesToggle') {
      state.showNotes = !state.showNotes;
      if (state.lastResult) renderResult(state.lastResult, state.lastMs, false);
      return;
    }
    if (el?.id === 'problemsToggle' || el?.parentElement?.id === 'problemsToggle') {
      state.showProblems = !state.showProblems;
      if (state.lastResult) renderResult(state.lastResult, state.lastMs, false);
      return;
    }
    while (el && el.id !== 'report' && !el.dataset?.l) el = el.parentElement;
    if (el?.dataset?.l !== undefined) jumpTo(Number(el.dataset.p), Number(el.dataset.l));
  });
  $('update').addEventListener('click', openReleases);
  $('diagnostics').addEventListener('click', copyDiagnostics);
  $('hyphClose').addEventListener('click', () => ($('hyphDialog') as unknown as { close: () => void }).close());
  $('aboutClose').addEventListener('click', () => ($('aboutDialog') as unknown as { close: () => void }).close());
  for (const id of DIALOG_IDS) $(id).addEventListener('close', dialogClosed);
  diag.add('note', `panel started (${environment()})`);
  // A panel just started (opened or reloaded) is the one in use.
  claimActive();
  // A few seconds after start, so the first selection and Preview never wait for the network.
  later(() => void checkForUpdate(), 4000);
  listenForSelection();
  syncLabels();
  onSelectionChanged();
  if (FLATTER_DEV) startDevChannel({
      runSelfCheck,
      showAlarm,
      alarmState,
      typed: (cursor: number | undefined) => {
        devCursor = cursor;
      },
      diagnostics: () => diagnosticsText(),
      report: () => String($('report').innerHTML),
      events: (since = 0) => [...watchTrace.filter((t) => t.at > since), ...pointerTrace.filter((t) => t.at > since), ...tickTrace.filter((t) => t.at > since).map((t) => ({ ...t, type: 'tick' }))],
      toggle: (id: string) => {
        // A click, as the designer does: Spectrum's checkbox toggles itself and sends its own change event.
        const el = $(id);
        const before = !!el.checked;
        el.click();
        if (!!el.checked === before) {
          el.checked = !before;
          onInput();
        }
      },
      jobRunning: () => !!state.job,
      stick: () => {
        state.busy = true;
        return { busy: state.busy, waiting: pendingCount() };
      },
      click: (id: string) => {
        const before = state.busy;
        // Bubbling, like a real click: the report's toggles are handled by the report itself.
        $(id).dispatchEvent(new Event('click', { bubbles: true }));
        return { before, after: state.busy, status: String($('status')?.textContent ?? '') };
      },
      update: (tag?: string) => {
        showUpdate(tag ?? readUpdateCache()?.latest);
        return { shown: String($('update').textContent ?? ''), cache: readUpdateCache() };
      },
      watchInfo: () => ({ poll: { ...pollStats, at: undefined, gaps: undefined, gapMax: Math.max(0, ...pollStats.gaps), gapsOver300: pollStats.gaps.filter((g) => g > 300).length, gapMedian: [...pollStats.gaps].sort((a, b) => a - b)[pollStats.gaps.length >> 1] ?? 0, mean: pollStats.n ? pollStats.total / pollStats.n : 0, idle: watcher().idle, restarts: watcher().restarts() }, cursor: devCursor, watching: !!state.watch, storyId: state.watch?.storyId, log: state.watch?.log ?? [], benchOpen: state.watch?.benchOpen, status: String($('status')?.textContent ?? '') }),
      applyWhole,
      ui: (cmd: Any) => {
        if (cmd.zoneAuto !== undefined) $('zoneAuto').checked = !!cmd.zoneAuto;
        if (cmd.glyph !== undefined) setSlider('glyphMax', Number(cmd.glyph));
        if (cmd.edges !== undefined) setSlider('edges', Number(cmd.edges));
        // tracking: false puts every limit at zero (breaks only); true restores the defaults (ADR-073).
        if (cmd.tracking === false) breaksOnly();
        else if (cmd.tracking === true) {
          setSlider('trackMax', 5);
          setSlider('wordMin', 90);
          setSlider('wordMax', 110);
        }
        if (cmd.dash !== undefined) $('ruleDash').checked = !!cmd.dash;
        if (cmd.minBefore !== undefined) setSlider('minBefore', Number(cmd.minBefore));
        if (cmd.minAfter !== undefined) setSlider('minAfter', Number(cmd.minAfter));
        // Advanced settings and the number fields (2026-12-19): override = the checkbox, type = { slider id: text }.
        if (cmd.override !== undefined) {
          $('overrideClamps').checked = !!cmd.override;
          setOverrideClamps(!!cmd.override);
        }
        for (const [id, text] of Object.entries((cmd.type ?? {}) as Record<string, string>)) {
          $(`${id}Field`).value = String(text);
          commitField(id);
        }
        if (cmd.emergency !== undefined) $('emergencyHyph').checked = !!cmd.emergency;
        if (cmd.hyphDialog) {
          openHyphenationSettings();
          // A modal dialog holds back the panel's idle work, the dev channel included: a test measures it and closes it
          // again (2026-12-09: a dialog left open stalled the next dev command until the designer closed it).
          if (cmd.peek) {
            setTimeout(() => {
              devDialogLayout = { dialog: box('hyphDialog'), emergency: box('emergencyHyph'), dash: box('ruleDash'), done: box('hyphClose') };
              ($('hyphDialog') as unknown as { close: () => void }).close();
            }, 800);
          }
        }
        if (cmd.aboutDialog) openAbout();
        if (cmd.advDialog) {
          openAdvanced();
          if (cmd.peek) {
            setTimeout(() => {
              devDialogLayout = { dialog: box('hyphDialog'), override: box('overrideClamps'), done: box('hyphClose') };
              ($('hyphDialog') as unknown as { close: () => void }).close();
            }, 800);
          }
        }
        if (cmd.save) {
          $('presetName').value = String(cmd.save);
          savePreset();
        }
        if (cmd.load) {
          pick('presetPick', String(cmd.load));
          loadPreset();
        }
        // The dev channel is its own confirmation.
        if (cmd.delete) deletePreset(true);
        const story = targetStory();
        if (story) {
          state.emStory = undefined;
          showTarget(story);
        }
        syncLabels();
        const menu = Array.from($('presetMenu').querySelectorAll('sp-menu-item') as ArrayLike<Any>).map((i) => String(i.textContent));
        return {
          ...(devDialogLayout ? { dialogLayout: devDialogLayout } : {}),
          settings: settingsFromUI(),
          zoneLabel: String($('zoneLabel').textContent),
          em: state.em,
          presets: Object.keys(loadPresets()),
          menu,
          deleteDisabled: !!$('presetDelete').disabled,
          status: String($('status').textContent),
          trackingOn: trackingOn(),
          override: overrideClamps(),
          fields: Object.fromEntries(FIELD_SLIDERS.map((id) => [id, { field: String($(`${id}Field`).value ?? ''), slider: Number($(id).value), value: num(id), disabled: !!$(`${id}Field`).disabled }])),
        };
      },
      setTarget: (story: Any) => {
        devStory = story;
        state.live = undefined;
        state.recovery = undefined;
      },
      apply: () => apply(),
      verify: () => tick(),
      slide: (zone: number) => {
        // A depth in em means the slider, not the column width (ADR-078).
        $('zoneAuto').checked = false;
        syncLabels();
        setSlider('zone', zone);
        onInput();
      },
      tickInfo: () => ({ lastTickMs: state.lastTickMs, report: String($('report').innerHTML), status: String($('status').textContent), meta: String($('meta').textContent) }),
      busy: () => state.busy,
      result: () => (state.lastResult ? { asPlanned: `${state.lastResult.linesAsPlanned}/${state.lastResult.linesPlanned}`, action: state.lastAction, meta: String($('meta').textContent ?? '') } : undefined),
    });
}

// The panel starts whatever entrypoints.setup does. 0.6.3 and 0.6.4 gave setup a plugin lifecycle hook (destroy, to
// remove the selection listener on unload) and the panel never started in InDesign 2027: no listener, Apply did
// nothing (2026-11-18). Listeners left behind by reloads only happen with the UXP Developer Tool.
try {
  const { entrypoints } = require('uxp');
  entrypoints.setup({
    panels: {
      flatterPanel: {
        show() {
          /* the panel's DOM is the page itself */
        },
        // The panel's flyout menu (≡): the hyphenation settings live in a dialog (designer, 2026-12-07).
        menuItems: [
          { id: 'hyphSettings', label: 'Flatter hyphenation settings…' },
          { id: 'advanced', label: 'Advanced settings…' },
          { id: 'about', label: 'About Flatter' },
        ],
        invokeMenu(id: string) {
          if (id === 'hyphSettings') openHyphenationSettings();
          else if (id === 'advanced') openAdvanced();
          else if (id === 'about') openAbout();
        },
      },
    },
  });
} catch {
  /* the panel works without the entry point setup */
}
init();
