/**
 * Public InDesign operations: check and fix settings, apply, remove. Each runs
 * as one undo step ("Flatter: …") through app.doScript (spike S8).
 */
import { FlatterUserError } from './errors.ts';
import { bakeChunks, insertedLength, type BreakWrite, type TrackingWrite } from './bake-chunks.ts';
import { typedMarks } from './typed-marks.ts';
import { DEFAULT_MAX_ROUNDS, FlatterSession, type ApplyResult, type ApplySettings } from './apply.ts';
import { asArray, CONTROL_LAYER, controlLayer, DomPort, indesign, localNames, readLanguageRuns, removeBands, TOOTH_LABEL, type Any } from './dom-port.ts';
import { paragraphLanguages, rememberLocale } from './languages.ts';
import { valueRuns } from './runs.ts';
import { ownedScope, pairEdited, alignPrints, paragraphAt, paragraphPrint, remapByParagraph } from './paragraph-match.ts';
import { checkParagraph, checkStory, FIXED_FROM_AUTO, keepsAlignment, REQUIRED_SETTINGS, type SettingIssue, type SettingValue } from './settings.ts';

export const STORY_LABEL = 'flatter';

export interface StoryState {
  version: 1;
  settings: ApplySettings;
  /** Original attribute values per paragraph, restored by Remove. */
  originals: Record<string, Record<string, SettingValue>>;
  /** Story-level originals (optical margin alignment, frames ignoring wrap). */
  storyOriginals: { opticalMarginAlignment?: boolean; ignoreWrap?: Record<string, boolean> };
  /** Base tracking per paragraph before the tracking rescue touched it. */
  tracking?: Record<string, number>;
  /** Horizontal scale per paragraph before Flatter scaled glyphs (percent), for Remove (2026-12-02). */
  scale?: Record<string, number>;
  appliedAt: string;
  /** Set while the story is frozen (Freeze, plan §6.6): its line breaks are fixed characters. */
  frozen?: { at: string; breaks: number; hyphens: number };
  /** Paragraphs a Preview set with fixed line breaks (ADR-044), so Unfreeze and Remove take them out too. */
  baked?: boolean;
  /**
   * Paragraphs a Preview set (ADR-044), keyed by paragraph number like `originals`: a re-set while typing touches only
   * these (every paragraph when the story is frozen whole).
   */
  set?: Record<string, number>;
  /**
   * Fingerprint of every paragraph when the record was saved (paragraph-match.ts): the keys of `originals` and
   * `tracking` are paragraph numbers, and paragraphs added or deleted since shift them; readCurrentState maps them back.
   */
  prints?: string[];
}

export interface Check {
  paragraphIssues: SettingIssue[];
  storyIssues: string[];
}

/** Turn whatever the DOM returns (enum objects, numbers, strings) into a comparable value. */
export function settingValue(v: unknown): SettingValue {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return v;
  }
  if (v && typeof v === 'object') {
    const name = (v as { name?: unknown }).name;
    if (typeof name === 'string') return name;
    return String(v);
  }
  return String(v);
}

/**
 * After a failed operation, undo whatever it changed before failing (its own undo step only),
 * so a story is never left with fixed settings but no record of the originals.
 */
function rollBack(name: string, inDoc?: Any): void {
  try {
    // The story's own document: the self-check works in a hidden one while the user's document is active (2026-11-26).
    const doc = inDoc ?? indesign().app.activeDocument;
    if (doc && String(doc.undoName) === name) doc.undo();
  } catch {
    /* nothing to undo */
  }
}

/**
 * Run with every measurement in points, whatever the document's units, and restore the user's setting.
 * Flatter's widths, teeth and tracking are all in points; in a millimetre document InDesign otherwise
 * reports positions in millimetres (found in the user's TestFile, 2026-10-17).
 */
export function inPoints<T>(fn: () => T): T {
  const id = indesign();
  const prefs = id.app.scriptPreferences;
  const before = prefs.measurementUnit;
  if (before === id.MeasurementUnits.POINTS) return fn();
  prefs.measurementUnit = id.MeasurementUnits.POINTS;
  try {
    return fn();
  } finally {
    prefs.measurementUnit = before;
  }
}

/** One undo step of its own; on failure whatever it changed is rolled back. */
function undoable<T>(name: string, fn: () => T, doc?: Any): T {
  return undoableMode(name, 'entire', fn, doc);
}

/** The settings Flatter needs, checked for the whole story or only paragraphs from..to (a preview). */
export function checkSettings(story: Any, only?: { from: number; to: number }): Check {
  localNames();
  return inPoints(() => readSettings(story, only));
}

function readSettings(story: Any, only?: { from: number; to: number }, storyChecks = true): Check {
  const doc = story.parent;
  const paras = story.paragraphs;
  const issues: SettingIssue[] = [];
  const alignments = asArray(paras.everyItem().justification).map(String);
  const starts = asArray(paras.everyItem().index).map(Number);
  const text = Array.from(String(story.contents));
  const first = only ? Math.max(0, only.from) : 0;
  const last = only ? Math.min(paras.length - 1, only.to) : paras.length - 1;
  // The language most letters carry decides the language-dependent settings, not the first letter's. A preview or
  // re-set reads the language runs of its own paragraphs only (2026-12-04: the whole story's took 0.7 s of a Preview
  // in a 1,000-paragraph story).
  const runs = only ? readLanguageRuns(story, paras.itemByRange(first, Math.max(first, last)).texts.item(0)) : readLanguageRuns(story);
  // Many paragraphs: each setting for all of them in one read (ADR-060; one read per paragraph and setting took about
  // 6 s in the panel on a 1,248-paragraph story). A few (a preview, a re-set): paragraph by paragraph.
  const all = last - first + 1 > 20 ? new Map<string, unknown[]>() : undefined;
  if (all) {
    for (const s of REQUIRED_SETTINGS) {
      try {
        all.set(s.attribute, asArray(paras.everyItem()[s.attribute]));
      } catch {
        /* attribute missing in this version */
      }
    }
  }
  for (let p = first; p <= last; p++) {
    // Centred paragraphs are left alone (ADR-026).
    if (keepsAlignment(alignments[p]!)) continue;
    const para = all ? undefined : paras.item(p);
    const current: Record<string, SettingValue> = {};
    for (const s of REQUIRED_SETTINGS) {
      try {
        const raw = all ? all.get(s.attribute)?.[p] : para[s.attribute];
        if (all && !all.has(s.attribute)) continue;
        current[s.attribute] = enumName(settingValue(raw), s.attribute);
      } catch {
        /* attribute missing in this version */
      }
    }
    const { language } = paragraphLanguages(runs, text.slice(starts[p]!, starts[p + 1] ?? text.length), starts[p]!);
    issues.push(...checkParagraph(p, current, language));
  }
  // The story-level checks look at every frame and make InDesign compose the whole story (overflows): only for the
  // messages that show them, not for fixing settings (2026-12-04).
  if (!storyChecks) return { paragraphIssues: issues, storyIssues: [] };
  const frames = asArray(story.textContainers);
  const layer = doc.layers.itemByName(CONTROL_LAYER);
  const storyIssues = checkStory({
    opticalMarginAlignment: !!story.storyPreferences.opticalMarginAlignment,
    ignoresWrap: frames.some((f: Any) => !!f.textFramePreferences.ignoreWrap),
    wrapOnlyBeneath: !!doc.textPreferences.zOrderTextWrap,
    controlLayerNotOnTop: layer.isValid ? layer.index !== 0 : false,
    overset: !!story.overflows,
  });
  return { paragraphIssues: issues, storyIssues };
}

/** Enum values come back as numbers in UXP; map the ones we compare by name. */
function enumName(v: SettingValue, attribute: string): SettingValue {
  if (typeof v !== 'number') return v;
  const id = indesign();
  const enums: Record<string, Any> = { justification: id.Justification, providerHyphenationStyle: id.HyphenationStyleEnum, leading: id.Leading };
  const e = enums[attribute];
  if (!e) return v;
  for (const k of Object.keys(e)) if (Number(e[k]) === v) return k;
  return v;
}

/** A stored value as InDesign takes it back: enum names become enum values. */
function setValue(attribute: string, v: SettingValue): unknown {
  const id = indesign();
  if (attribute === 'leading' && v === 'AUTO') return id.Leading.AUTO;
  const enums: Record<string, Any> = { justification: id.Justification, providerHyphenationStyle: id.HyphenationStyleEnum, balanceRaggedLines: id.BalanceLinesStyle };
  const e = enums[attribute];
  if (e && typeof v === 'string' && e[v] !== undefined) return e[v];
  return v;
}

function readState(story: Any): StoryState | undefined {
  const s = story.extractLabel(STORY_LABEL);
  if (!s) return undefined;
  try {
    return JSON.parse(s) as StoryState;
  } catch {
    return undefined;
  }
}

/** Every paragraph's fingerprint, in story order (one read). */
function paragraphPrints(story: Any): string[] {
  return asArray(story.paragraphs.everyItem().contents).map((c: Any) => paragraphPrint(String(c)));
}

/**
 * The stored record with its paragraph numbers mapped to today's paragraphs (2026-11-19): after paragraphs were added
 * or deleted, Remove used to give paragraphs their neighbours' originals. `lost` counts stored paragraphs that were not
 * found again (deleted, or their start rewritten); their originals are dropped. Records saved before fingerprints
 * existed are used as they are.
 */
function readCurrentState(story: Any, edited?: { from: number; to: number }): { state: StoryState; lost: number; matched?: Set<number> } | undefined {
  const state = readState(story);
  if (!state) return undefined;
  if (!state.prints) return { state, lost: 0 };
  const now = paragraphPrints(story);
  if (now.length === state.prints.length && now.every((p, k) => p === state.prints![k])) return { state, lost: 0, matched: new Set(now.keys()) };
  const map = alignPrints(state.prints, now);
  if (edited) pairEdited(map, edited, state.prints.length);
  const originals = remapByParagraph(state.originals, map);
  const tracking = remapByParagraph(state.tracking, map);
  const scale = remapByParagraph(state.scale, map);
  if (state.set) state.set = remapByParagraph(state.set, map).record;
  state.originals = originals.record;
  if (state.tracking) state.tracking = tracking.record;
  if (state.scale) state.scale = scale.record;
  state.prints = now;
  // Current paragraphs found again in the record: they existed before the edit (only new ones may change hands).
  // A paragraph whose originals and tracking were both lost counts once (audit 2026-12-04).
  return { state, lost: Math.max(originals.lost, tracking.lost), matched: new Set(map.values()) };
}

/** Fix the settings the plugin needs, remembering the originals for Remove. */
/**
 * Fix the settings Flatter needs and record the originals for Remove. A preview fixes only its own paragraphs
 * (2026-11-26: a preview on five paragraphs made a whole justified story left-aligned); Apply to whole story all.
 */
function fixSettingsInPlace(story: Any, state: StoryState, only?: { from: number; to: number }, teeth = false): void {
  localNames();
  const { paragraphIssues } = inPoints(() => readSettings(story, only, false));
  const paras = story.paragraphs;
  // Auto leading becomes the fixed value InDesign used: size × auto leading, per paragraph (read once for all).
  let sizes: number[] | undefined;
  let autos: number[] | undefined;
  const byAttribute = new Map<string, [number, unknown][]>();
  for (const issue of paragraphIssues) {
    const key = String(issue.paragraph);
    const orig = (state.originals[key] ??= {});
    if (!(issue.attribute in orig)) orig[issue.attribute] = issue.current;
    let value: unknown;
    if (issue.fix === FIXED_FROM_AUTO) {
      sizes ??= asArray(paras.everyItem().pointSize).map(Number);
      autos ??= asArray(paras.everyItem().autoLeading).map(Number);
      value = (sizes[issue.paragraph]! * autos[issue.paragraph]!) / 100;
    } else value = setValue(issue.attribute, issue.fix);
    const list = byAttribute.get(issue.attribute) ?? [];
    list.push([issue.paragraph, value]);
    byAttribute.set(issue.attribute, list);
  }
  // One write per run of consecutive paragraphs with the same value (ADR-060).
  for (const [attribute, entries] of byAttribute) writeParagraphRuns(paras, attribute, entries);
  if (story.storyPreferences.opticalMarginAlignment) {
    state.storyOriginals.opticalMarginAlignment ??= true;
    story.storyPreferences.opticalMarginAlignment = false;
  }
  // Only the old teeth steering needs text wrap on (the teeth are wrap objects). Preview and Apply to whole story leave
  // "Ignore Text Wrap" as the designer set it; the measuring skips wrap objects on such frames' pages (audit 2026-12-04).
  if (teeth) for (const f of asArray(story.textContainers)) {
    if (f.textFramePreferences.ignoreWrap) {
      (state.storyOriginals.ignoreWrap ??= {})[String(f.id)] = true;
      f.textFramePreferences.ignoreWrap = false;
    }
  }
}

export interface ApplyReport extends ApplyResult {
  ms: number;
  probes: number;
  /** Where the time went, in ms. */
  timings: { fixSettings: number; prepare: number; plan: number; steerAndVerify: number };
}

/** A story Flatter is working on, kept alive by the panel between slider ticks. */
export interface LiveSession {
  story: Any;
  port: DomPort;
  session: FlatterSession;
  state: StoryState;
  /** The story's text and basic formatting when it was measured (see storySignature). */
  signature: string;
}

/**
 * Text plus the formatting that changes widths, per paragraph. Tracking is left out on purpose: Flatter
 * writes it itself. A different signature means the measurements are out of date.
 */
export function storySignature(story: Any): string {
  try {
    const paras = story.paragraphs.everyItem();
    const parts = [
      String(story.contents),
      asArray(paras.pointSize).join(','),
      asArray(paras.appliedFont).map((f: Any) => String(f?.name ?? f)).join(','),
      asArray(paras.horizontalScale).join(','),
      asArray(paras.kerningMethod).map(String).join(','),
      asArray(paras.appliedLanguage).map((l: Any) => String(l?.name ?? l)).join(','),
      asArray(paras.justification).map(String).join(','),
    ];
    return parts.join('\u0000');
  } catch {
    return '';
  }
}

/**
 * The story was edited (text, size, font, language) since Flatter measured it. The panel then measures
 * again instead of planning with old widths, which set every line wrong (designer's report, 2026-10-27).
 */
export function liveIsStale(live: LiveSession): boolean {
  if (!live.story?.isValid) return true;
  return storySignature(live.story) !== live.signature;
}

/** Steps in a document's undo history, or undefined when it cannot be read. */
function historyLength(doc: Any): number | undefined {
  try {
    const n = Number(doc.undoHistory.length);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

function undoableMode<T>(name: string, mode: 'entire' | 'merge', fn: () => T, doc?: Any): T {
  const id = indesign();
  // A step that failed before changing the document adds nothing to its history: undoing then would take back the
  // designer's previous step, often an earlier "Flatter: Preview" of the same name (audit 2026-12-04).
  let target: Any;
  try {
    target = doc ?? id.app.activeDocument;
  } catch {
    target = undefined;
  }
  const before = target ? historyLength(target) : undefined;
  let result: T | undefined;
  let error: unknown;
  let failed = false;
  id.app.doScript(
    () => {
      try {
        result = inPoints(fn);
      } catch (e) {
        error = e;
        failed = true;
      }
    },
    id.ScriptLanguage.UXPSCRIPT,
    [],
    // AUTO_UNDO merges into the previous undo step (spike S9): a whole slider drag is one step.
    mode === 'entire' ? id.UndoModes.ENTIRE_SCRIPT : id.UndoModes.AUTO_UNDO,
    name,
  );
  if (failed) {
    // Ticks merge into the previous step: rolling back would discard the whole Apply.
    const after = target?.isValid ? historyLength(target) : undefined;
    if (mode === 'entire' && (before === undefined || after === undefined || after > before)) rollBack(name, doc);
    throw error;
  }
  return result as T;
}

/**
 * Fix settings, measure and probe, plan, steer and verify: one undo step "Flatter: Apply".
 * Returns a live session the panel can keep adjusting.
 */
export function openSession(story: Any, settings: ApplySettings = {}, opts: { fixSettings?: boolean; paragraphs?: { from: number; to: number } } = {}): { live: LiveSession; report: ApplyReport } {
  const t0 = Date.now();
  if (isFrozen(story)) throw new FlatterUserError('This story is frozen. Unfreeze it to change the rag.');
  return undoableMode('Flatter: Preview', 'entire', () => {
    const doc = story.parent;
    const state: StoryState = readCurrentState(story)?.state ?? { version: 1, settings, originals: {}, storyOriginals: {}, appliedAt: '' };
    state.settings = settings;
    const tFix = Date.now();
    if (opts.fixSettings !== false) fixSettingsInPlace(story, state, opts.paragraphs, true);
    const fixMs = Date.now() - tFix;
    const layer = controlLayer(doc);
    const port = new DomPort(doc, story, layer);
    // A preview on selected paragraphs: only those are planned and steered.
    if (opts.paragraphs) port.only = opts.paragraphs;
    // Measure without the tracking an earlier Apply added.
    if (state.tracking) port.resetTracking(state.tracking);
    if (state.scale) port.resetScale(state.scale);
    // A story duplicated from a Flatter story carries its tracking but not its record.
    if (settings.tracking?.enabled) port.resetLeftoverTracking();
    const session = new FlatterSession(port);
    const tPrep = Date.now();
    try {
      session.prepare(settings);
      port.saveProbes();
    } finally {
      port.dispose();
    }
    const tPlan = Date.now();
    session.plan(settings);
    const tSteer = Date.now();
    session.steer();
    const result = session.verify(settings.maxRounds ?? DEFAULT_MAX_ROUNDS);
    port.dropParkedTeeth();
    saveState(story, state, port);
    const timings = { fixSettings: fixMs, prepare: tPlan - tPrep, plan: tSteer - tPlan, steerAndVerify: Date.now() - tSteer };
    return { live: { story, port, session, state, signature: storySignature(story) }, report: { ...result, ms: Date.now() - t0, probes: port.probes, timings } };
  }, story.parent);
}

/**
 * A slider tick: re-plan with new settings and move the teeth, without reading back.
 * The first tick of a drag opens the undo step "Flatter: Adjust"; later ticks merge into it.
 */
export function liveUpdate(live: LiveSession, settings: ApplySettings, firstOfDrag: boolean): void {
  undoableMode('Flatter: Adjust', firstOfDrag ? 'entire' : 'merge', () => {
    live.session.plan(settings);
    try {
      live.session.steer();
    } catch {
      // Cmd+Z took back teeth or strips the port still remembers: find them again and steer once more (2026-11-26).
      live.port.forgetObjects();
      live.session.steer();
    }
    live.state.settings = settings;
  }, live.story.parent);
}

/** After a pause: read back, re-plan refused points, move misplaced teeth. Merges into the current step. */
export function liveVerify(live: LiveSession): ApplyResult {
  return undoableMode('Flatter: Adjust', 'merge', () => {
    const r = live.session.verify(live.state.settings.maxRounds ?? DEFAULT_MAX_ROUNDS);
    live.port.dropParkedTeeth();
    saveState(live.story, live.state, live.port);
    return r;
  }, live.story.parent);
}

function saveState(story: Any, state: StoryState, port: DomPort): void {
  if (Object.keys(port.baseTracking).length) state.tracking = { ...state.tracking, ...port.baseTracking };
  if (Object.keys(port.baseScale).length) state.scale = { ...state.scale, ...port.baseScale };
  state.appliedAt = new Date().toISOString();
  state.prints = paragraphPrints(story);
  story.insertLabel(STORY_LABEL, JSON.stringify(state));
}

// --- Preview with fixed line breaks (ADR-044) -----------------------------------------------------

/** One planned line of a preview and where InDesign set it. */
export interface PreviewLine {
  paragraph: number;
  line: number;
  role: 'long' | 'short';
  kind: string;
  /** Distance from the right edge of the measure the plan aims for (points). */
  target: number;
  /** Planned distance from the edge. */
  planned: number;
  /** Distance from the edge as set (planned plus the difference between set and planned ink width); undefined if overset. */
  actual?: number;
  /** Width available to the line. */
  available: number;
  /** The line's band as distances from the edge (lo nearer the edge). */
  band: [number, number];
  /** The plan pulls the line onto its target (precise Laufweite); otherwise anywhere in its band is right. */
  precise: boolean;
}

export interface PreviewReport {
  result: ApplyResult;
  lines: PreviewLine[];
  /** Planned lines InDesign set with a different line count (it broke a line the plan did not). */
  missed: number;
  ms: number;
  timings: Record<string, number>;
}

/** A preview kept alive by the panel between slider ticks: its paragraphs carry Flatter's fixed line breaks. */
export interface PreviewSession {
  story: Any;
  port: DomPort;
  session: FlatterSession;
  state: StoryState;
  scope: { from: number; to: number };
  /** scopeSignature after the last write: anything else means the text was edited. */
  signature: string;
}

/**
 * What a preview's slider ticks compare (2026-12-04): the previewed paragraphs' text, start and the formatting that
 * changes widths, plus the story's length and paragraph count (an edit elsewhere that adds or removes text or
 * paragraphs moves the preview). The whole-story signature read every paragraph's font and language one by one: in
 * the designer's 1,013-paragraph story (185,000 characters, 87 frames) each tick did that twice and the panel seemed
 * to hang.
 */
export function scopeSignature(story: Any, scope: { from: number; to: number }): string {
  try {
    const paras = story.paragraphs;
    const parts = [String(story.length), String(paras.length)];
    for (let p = scope.from; p <= scope.to; p++) {
      const para = paras.item(p);
      if (!para.isValid) break;
      const font = para.appliedFont;
      const language = para.appliedLanguage;
      parts.push(String(para.index), String(para.contents), String(para.pointSize), String(font?.name ?? font), String(para.horizontalScale), String(para.kerningMethod), String(language?.name ?? language), String(para.justification));
    }
    return parts.join('\u0000');
  } catch {
    return '';
  }
}

/**
 * Take Flatter's fixed line breaks and hyphens out of these paragraphs and put their tracking and scale back to the
 * recorded bases. Paragraph numbers do not change (forced line breaks are not paragraph returns).
 */
function unbakeScope(story: Any, scope: { from: number; to: number }, state: StoryState | undefined): number {
  for (let p = scope.from; p <= scope.to; p++) {
    const para = story.paragraphs.item(p);
    if (!para.isValid) break;
    const t = state?.tracking?.[String(p)];
    const v = state?.scale?.[String(p)];
    if (t !== undefined) para.texts.item(0).tracking = t;
    if (v !== undefined) para.texts.item(0).horizontalScale = v;
  }
  const cond = story.parent.conditions.itemByName(FROZEN_CONDITION);
  if (!cond.isValid) return 0;
  const last = Math.min(scope.to, Number(story.paragraphs.length) - 1);
  if (last < scope.from) return 0;
  // Marked characters the designer typed keep their place (ADR-063).
  releaseTyped(story, cond, scope.from, last);
  return removeByCondition(story.paragraphs.itemByRange(scope.from, last).texts.item(0), cond);
}

/** Plan with these settings and write the breaks, tracking and scale of the scope's paragraphs, then read them back. */
function bakePreview(live: PreviewSession, settings: ApplySettings, timings: Record<string, number>, sign = true): PreviewReport {
  const t0 = Date.now();
  const { story, port, session } = live;
  session.plan(settings);
  const tPlan = Date.now();
  const list = session.bakeList();
  const doc = story.parent;
  let cond = doc.conditions.itemByName(FROZEN_CONDITION);
  if (!cond.isValid) cond = doc.conditions.add({ name: FROZEN_CONDITION });
  cond.visible = true;
  const writes = port.bakeWrites(list);
  // A few paragraphs: everything in one call (breaks from the end of the story backwards, then the moved tracking).
  const split = bakeChunks(writes.tracking, writes.breaks);
  port.writeChunk({ breaks: split.breaks.flat(), tracking: split.tracking.flat() }, FROZEN_CONDITION);
  const tWrite = Date.now();
  live.state.settings = settings;
  live.state.baked = true;
  const set = port.setLines(live.scope.from, live.scope.to);
  const planned = session.result();
  const lines: PreviewLine[] = [];
  let missed = 0;
  // The session's own comparison read the lines before the breaks went in: compare with the lines as set instead. With
  // fixed breaks a paragraph is set as planned when InDesign set exactly the planned lines.
  // A paragraph that runs on into the overset text shows only its first lines: those must end at their fixed breaks.
  // InDesign composes the overset lines its own way (they end mid-word), so their number says nothing.
  const asPlanned = (index: number, got: number, planned: number): boolean => {
    if (got === planned) return true;
    try {
      const last = story.paragraphs.item(index).characters.lastItem();
      return asArray(last.parentTextFrames).length === 0 && !looseParagraphs(story, index, index).length;
    } catch {
      return false;
    }
  };
  const same = new Map(planned.paragraphs.map((p) => [p.index, asPlanned(p.index, set.filter((l) => l.paragraph === p.index).length, p.plan.lines.length)]));
  const paragraphs = planned.paragraphs.map((p) => {
    const got = set.filter((l) => l.paragraph === p.index);
    const visible = got.filter((l) => l.start !== undefined).length;
    const ok = same.get(p.index)!;
    const { mismatch: _m, ...rest } = p;
    return { ...rest, steered: ok, visibleLines: visible, linesAsPlanned: ok ? visible : 0 };
  });
  const oversetLines = set.filter((l) => l.start === undefined).length;
  const result: ApplyResult = {
    ...planned, paragraphs, rounds: 0, teeth: 0, roundLog: [], oversetLines,
    linesPlanned: paragraphs.reduce((n, p) => n + p.visibleLines, 0),
    linesAsPlanned: paragraphs.reduce((n, p) => n + p.linesAsPlanned, 0),
  };
  for (const p of result.paragraphs) {
    const got = set.filter((l) => l.paragraph === p.index);
    if (!same.get(p.index)) missed++;
    p.plan.lines.forEach((l, i) => {
      const g = got[i];
      const ink = g?.start !== undefined && g.end !== undefined ? g.end - g.start : undefined;
      // A first line's start includes its indent; the plan's ink width does not.
      const scale = l.available / Math.max(1e-6, p.plan.params.measure);
      const lo = l.role === 'long' ? 0 : p.plan.params.flatterzone * scale;
      lines.push({
        paragraph: p.index, line: i, role: l.role, kind: l.kind, available: l.available,
        band: [lo, lo + p.plan.params.band * scale],
        precise: !!(p.plan.params.tracking.enabled && p.plan.params.tracking.mode === 'precise'),
        target: l.available - l.targetWidth, planned: l.gap,
        ...(ink !== undefined && got.length === p.plan.lines.length ? { actual: l.gap - (ink - l.inkWidth) } : {}),
      });
    });
  }
  Object.assign(timings, { plan: tPlan - t0, write: tWrite - tPlan, read: Date.now() - tWrite });
  const tSave = Date.now();
  saveState(story, live.state, port);
  // A re-set while typing needs no signature (slider ticks compare it; a re-set makes the next tick measure again).
  if (sign) live.signature = scopeSignature(story, live.scope);
  timings.save = Date.now() - tSave;
  return { result, lines, missed, ms: 0, timings };
}

/** Measure, plan and write the scope's paragraphs (inside an undo step opened by the caller). */
function previewBody(story: Any, settings: ApplySettings, scope: { from: number; to: number }, fixSettings = true, given?: StoryState, sign = true): { live: PreviewSession; report: PreviewReport } {
  const t0 = Date.now();
  const doc = story.parent;
  const state: StoryState = given ?? readCurrentState(story)?.state ?? { version: 1, settings, originals: {}, storyOriginals: {}, appliedAt: '' };
  state.settings = settings;
  state.set ??= {};
  for (let p = scope.from; p <= scope.to; p++) state.set[String(p)] = 1;
  const tUnbake = Date.now();
  unbakeScope(story, scope, state);
  // Teeth and strips of an earlier live preview go: nothing of Flatter's stays in the document but the text.
  removeTeeth(doc, story);
  removeBands(doc, String(story.id));
  const tFix = Date.now();
  if (fixSettings) fixSettingsInPlace(story, state, scope);
  const port = new DomPort(doc, story, () => controlLayer(doc));
  port.only = scope;
  if (state.tracking) port.baseTracking = { ...state.tracking };
  if (state.scale) port.baseScale = { ...state.scale };
  // A re-set while typing works on paragraphs Flatter set: their base tracking is on record.
  if (settings.tracking?.enabled && fixSettings) port.resetLeftoverTracking();
  const session = new FlatterSession(port);
  const tPrep = Date.now();
  try {
    session.prepare(settings);
    port.saveProbes();
  } finally {
    port.dispose();
    // The control layer only held the scratch frame: no helper objects stay in the document (ADR-044; audit 2026-12-03).
    removeEmptyControlLayer(doc);
  }
  const live: PreviewSession = { story, port, session, state, scope, signature: '' };
  const timings: Record<string, number> = { unbake: tFix - tUnbake, fixSettings: tPrep - tFix, prepare: Date.now() - tPrep };
  const report = bakePreview(live, settings, timings, sign);
  return { live, report: { ...report, ms: Date.now() - t0 } };
}

/**
 * Preview (ADR-044): measure and plan a few paragraphs and write their line breaks into the text as fixed breaks with
 * the "Flatter frozen" condition, like Apply to whole story; no teeth, no band strips. One undo step "Flatter: Preview".
 */
export function openPreview(story: Any, settings: ApplySettings, scope: { from: number; to: number }): { live: PreviewSession; report: PreviewReport } {
  return undoableMode('Flatter: Preview', 'entire', () => previewBody(story, settings, scope), story.parent);
}

/**
 * Re-set paragraphs after the text was edited (ADR-044, live typing): their old fixed breaks come out, they are
 * measured and planned again and get new breaks. Merges into the edit's own undo step, so Cmd+Z takes back the edit
 * and the re-set together. `cursor` (a story index, as before the re-set) is put back at the same place in the text.
 */
export function resetEdited(story: Any, settings: ApplySettings | undefined, edited: { from: number; to: number; added?: number }, cursor?: number, follow = 0): { live: PreviewSession; report: PreviewReport; cursor?: number; followed: number[] } | undefined {
  // Only paragraphs Flatter set; a paragraph a Return split off one of them (no record yet) belongs to it too.
  const current = readCurrentState(story, edited);
  const state = current?.state;
  if (!state || !(state.baked || state.frozen)) return undefined;
  // Without fingerprints (old records) nothing is known to be new: no paragraph changes hands.
  const runs = ownedScope(state, edited, Number(story.paragraphs.length), current.matched ?? new Set(Array.from({ length: Number(story.paragraphs.length) }, (_, k) => k)));
  if (!runs) return undefined;
  const scope = { from: runs[0]!.from, to: runs[runs.length - 1]!.to };
  // The story's own settings unless told otherwise: the panel may show another story's.
  const use = settings ?? state.settings;
  return undoableMode('Flatter: Re-set', 'merge', () => {
    // Where the cursor is, counted in the paragraph's text without Flatter's characters.
    let at: { paragraph: number; offset: number } | undefined;
    const cond = story.parent.conditions.itemByName(FROZEN_CONDITION);
    if (cond.isValid) releaseTyped(story, cond, edited.from, edited.to);
    if (cursor !== undefined) {
      const starts = asArray(story.paragraphs.everyItem().index).map(Number);
      const paragraph = paragraphAt(starts, cursor);
      const start = starts[paragraph]!;
      const flatter = cursor > start && cond.isValid ? conditionedIn(story.paragraphs.item(paragraph), cond).filter((k) => k < cursor).length : 0;
      at = { paragraph, offset: cursor - start - flatter };
    }
    // The paragraphs carry Flatter's settings already (a new one from a Return inherits them). Each run on its own: a
    // paragraph Flatter did not set between two it did stays as it is.
    let out: { live: PreviewSession; report: PreviewReport } | undefined;
    let cursorBreaks: { at: number; hyphen?: boolean }[] | undefined;
    for (const run of runs) {
      const one = previewBody(story, use, run, false, state, false);
      if (at && at.paragraph >= run.from && at.paragraph <= run.to) cursorBreaks = one.live.session.bakeList().find((p) => p.index === at!.paragraph)?.breaks ?? [];
      if (!out) out = one;
      else {
        out.report.missed += one.report.missed;
        out.report.lines = [...out.report.lines, ...one.report.lines];
        out.report.result = { ...out.report.result, paragraphs: [...out.report.result.paragraphs, ...one.report.result.paragraphs] };
      }
    }
    if (!out) throw new Error('Flatter: nothing to re-set');
    out.live.scope = scope;
    // Later paragraphs Flatter set whose lines InDesign now breaks on its own (they moved next to a wrap or into a
    // narrower column): re-set too, each on its own. They come after the cursor, so it stays where it is.
    const followed: number[] = [];
    if (follow > 0) {
      const last = Number(story.paragraphs.length) - 1;
      for (const p of looseParagraphs(story, scope.to + 1, Math.min(last, scope.to + follow))) {
        if (!state.frozen && !state.set?.[String(p)]) continue;
        const more = previewBody(story, use, { from: p, to: p }, false, state, false);
        out.report.missed += more.report.missed;
        followed.push(p);
      }
    }
    let moved: number | undefined;
    // Only a cursor in a re-set paragraph moves; elsewhere InDesign's own position stands (its Flatter characters were
    // not taken out, so counting them off would move it back: audit 2026-12-03).
    if (at && cursorBreaks) {
      const start = Number(story.paragraphs.item(at.paragraph).index);
      const inserted = cursorBreaks.filter((b) => b.at <= at!.offset).reduce((n, b) => n + (b.hyphen ? 2 : 1), 0);
      moved = Math.min(start + at.offset + inserted, Number(story.characters.length));
      try {
        indesign().app.select(story.insertionPoints.item(moved));
      } catch {
        /* the cursor stays where InDesign put it */
      }
    }
    return { ...out, followed, ...(moved !== undefined ? { cursor: moved } : {}) };
  }, story.parent);
}

/**
 * A slider tick on a preview: take the scope's breaks out, plan again with the new settings, write the new breaks.
 * The first tick of a drag opens the undo step "Flatter: Adjust"; later ticks merge into it.
 */
export function previewUpdate(live: PreviewSession, settings: ApplySettings, firstOfDrag: boolean): PreviewReport {
  const t0 = Date.now();
  return undoableMode('Flatter: Adjust', firstOfDrag ? 'entire' : 'merge', () => {
    const tUnbake = Date.now();
    unbakeScope(live.story, live.scope, live.state);
    const timings: Record<string, number> = { unbake: Date.now() - tUnbake };
    const report = bakePreview(live, settings, timings);
    return { ...report, ms: Date.now() - t0 };
  }, live.story.parent);
}

/** App label that passes the paragraph range to LOOSE_SCRIPT. */
const LOOSE_LABEL = 'flatter-loose-job';
/** Paragraphs in the range with a line InDesign broke on its own (not at a fixed break, a paragraph end or overset). */
const LOOSE_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${LOOSE_LABEL}') + ')');`,
  'var story = app.documents.itemByID(job.doc).stories.itemByID(job.story);',
  'var n = story.paragraphs.length;',
  'var out = [];',
  'for (var p = job.from; p <= job.to && p < n; p++) {',
  '  var lines = story.paragraphs.item(p).lines;',
  '  var ends = lines.everyItem().contents;',
  '  if (!(ends instanceof Array)) continue;',
  '  for (var i = 0; i < ends.length - 1; i++) {',
  '    var c = ends[i];',
  '    var last = c.charAt(c.length - 1);',
  "    if (last !== '\\n' && last !== '\\r' && lines.item(i).parentTextFrames.length) { out.push(p); break; }",
  '  }',
  '}',
  "out.join(',');",
].join('\n');

/**
 * Paragraphs from `from` to `to` that InDesign set with a line Flatter did not break (ADR-044): after an edit moved
 * them, a line that now sits next to a text wrap or in a narrower column no longer fits its fixed break. One
 * ExtendScript call.
 */
export function looseParagraphs(story: Any, from: number, to: number): number[] {
  const id = indesign();
  const app = id.app;
  if (to < from) return [];
  app.insertLabel(LOOSE_LABEL, JSON.stringify({ doc: Number(story.parent.id), story: Number(story.id), from, to }));
  let result = '';
  try {
    result = String(app.doScript(LOOSE_SCRIPT, id.ScriptLanguage.JAVASCRIPT, [], id.UndoModes.AUTO_UNDO, 'Flatter'));
  } finally {
    app.insertLabel(LOOSE_LABEL, '');
  }
  return result ? result.split(',').map(Number) : [];
}

/** The preview's text was edited since Flatter last wrote it. */
export function previewIsStale(live: PreviewSession): boolean {
  if (!live.story?.isValid) return true;
  return scopeSignature(live.story, live.scope) !== live.signature;
}

/** Set a story in strict alternating rag. One undo step. */
export function applyFlatter(story: Any, settings: ApplySettings = {}, opts: { fixSettings?: boolean } = {}): ApplyReport {
  return openSession(story, settings, opts).report;
}

/** The story Flatter last stored settings for, if any. */
export function storedSettings(story: Any): ApplySettings | undefined {
  return readState(story)?.settings;
}

/** Remove a story's teeth (and the control layer when it is empty). */
function removeEmptyControlLayer(doc: Any): void {
  try {
    const layer = doc.layers.itemByName(CONTROL_LAYER);
    if (layer.isValid && Number(layer.pageItems.length) === 0) layer.remove();
  } catch {
    /* the layer stays; nothing on it */
  }
}

function removeTeeth(doc: Any, story: Any): number {
  const layer = doc.layers.itemByName(CONTROL_LAYER);
  let removed = 0;
  if (!layer.isValid) return 0;
  for (const it of asArray(layer.pageItems.everyItem().getElements())) {
    if (it.extractLabel(TOOTH_LABEL) === String(story.id)) {
      it.remove();
      removed++;
    }
  }
  if (Number(layer.pageItems.length) === 0) layer.remove();
  return removed;
}

/** Remove Flatter from a story: teeth, label, and every setting it changed. One undo step. */
export function removeFlatter(story: Any): { teethRemoved: number; settingsRestored: number; paragraphsNotFound: number; nothing?: boolean; timings?: Record<string, number> } {
  // Nothing of Flatter's here: no undo step, no label written, the document stays unchanged (audit 2026-12-04).
  if (!readState(story) && !frozenCharactersIn(story)) return { teethRemoved: 0, settingsRestored: 0, paragraphsNotFound: 0, nothing: true };
  return undoable('Flatter: Remove', () => {
    const doc = story.parent;
    const timings: Record<string, number> = {};
    let t = Date.now();
    const lap = (name: string) => {
      timings[name] = Date.now() - t;
      t = Date.now();
    };
    // Paragraphs found again first (before Unfreeze saves the mapped record), then the fixed line breaks go.
    const current = readCurrentState(story);
    const state = current?.state;
    lap('findParagraphs');
    unfreezeInPlace(story, state);
    lap('unfreeze');
    const teethRemoved = removeTeeth(doc, story);
    removeBands(doc, String(story.id));
    lap('teeth');
    let settingsRestored = 0;
    if (state) {
      const paras = story.paragraphs;
      // One write per run of consecutive paragraphs with the same original value (ADR-060).
      const byAttribute = new Map<string, [number, unknown][]>();
      for (const [p, attrs] of Object.entries(state.originals)) {
        for (const [a, v] of Object.entries(attrs)) {
          const list = byAttribute.get(a) ?? [];
          list.push([Number(p), setValue(a, v)]);
          byAttribute.set(a, list);
        }
      }
      for (const [attribute, entries] of byAttribute) settingsRestored += writeParagraphRuns(paras, attribute, entries);
      lap('settings');
      resetTrackingTo(story, state.tracking);
      resetScaleTo(story, state.scale);
      lap('trackingAndScale');
      if (state.storyOriginals.opticalMarginAlignment) story.storyPreferences.opticalMarginAlignment = true;
      for (const f of asArray(story.textContainers)) if (state.storyOriginals.ignoreWrap?.[String(f.id)]) f.textFramePreferences.ignoreWrap = true;
    }
    story.insertLabel(STORY_LABEL, '');
    lap('rest');
    return { teethRemoved, settingsRestored, paragraphsNotFound: current?.lost ?? 0, timings };
  }, story.parent);
}

/** Condition that marks the characters Freeze inserts, so Unfreeze removes exactly those. */
export const FROZEN_CONDITION = 'Flatter frozen';

/** The story is frozen: its line breaks are fixed characters (see freezeFlatter). */
export function isFrozen(story: Any): boolean {
  return !!readState(story)?.frozen;
}

/** Flatter's line breaks are in the text (a Preview or Apply to whole story): typing in it re-sets paragraphs (ADR-044). */
export function hasFixedBreaks(story: Any): boolean {
  const state = readState(story);
  return !!(state?.frozen || state?.baked);
}

/**
 * Freeze (plan §6.6): fix the current line breaks in the text, for hand-off to a computer whose
 * InDesign may hyphenate differently. Every visible line that does not already end a paragraph gets a
 * forced line break; a line InDesign hyphenated (or broke at a discretionary hyphen) also gets a real
 * hyphen. Both carry the condition "Flatter frozen". Teeth and band strips are removed; tracking stays.
 * Overset lines are left alone. One undo step.
 */
export function freezeFlatter(story: Any): { breaks: number; hyphens: number; linesBefore: number; linesAfter: number } {
  return undoable('Flatter: Freeze', () => {
    const doc = story.parent;
    const id = indesign();
    // Paragraph numbers as they are now (paragraphs added or deleted since Apply), for the base tracking below.
    const state = readCurrentState(story)?.state;
    if (!state) throw new FlatterUserError('Apply Flatter to this story before freezing it.');
    if (state.frozen) return { breaks: 0, hyphens: 0, linesBefore: 0, linesAfter: 0 };
    story.recompose();
    const text = Array.from(String(story.contents));
    const paraStarts = [0];
    text.forEach((c, k) => {
      if (c === '\r') paraStarts.push(k + 1);
    });
    // Where each visible line ends (index of the next line's first character), read per frame.
    const ends: { at: number; hyphen: boolean }[] = [];
    let linesBefore = 0;
    for (const container of asArray(story.textContainers)) {
      const lines = container.lines;
      const n = Number(lines.length);
      if (!n) continue;
      linesBefore += n;
      const lengths = asArray(lines.everyItem().contents).map((c: Any) => Array.from(String(c)).length);
      let at = Number(lines.item(0).characters.item(0).index);
      for (let i = 0; i < n; i++) {
        at += lengths[i]!;
        const last = text[at - 1] ?? '';
        const next = text[at];
        // Story end, paragraph end, or a break that is already there: nothing to fix.
        if (next === undefined || last === '\r' || last === '\n' || /[\u0003\u0004\u0018\u0019]/.test(last)) continue;
        const hyphen = last === '\u00AD' || (/\p{L}/u.test(last) && /\p{L}/u.test(next));
        ends.push({ at, hyphen });
      }
    }
    let cond = doc.conditions.itemByName(FROZEN_CONDITION);
    if (!cond.isValid) cond = doc.conditions.add({ name: FROZEN_CONDITION });
    cond.visible = true;
    let hyphens = 0;
    // From the end backwards, so earlier positions stay valid.
    for (const e of ends.reverse()) {
      const p = paragraphAt(paraStarts, e.at - 1);
      const base = state.tracking?.[String(p)] ?? Number(story.characters.item(Math.max(0, e.at - 1)).tracking);
      story.insertionPoints.item(e.at).contents = id.SpecialCharacters.FORCED_LINE_BREAK;
      if (e.hyphen) {
        story.insertionPoints.item(e.at).contents = '-';
        hyphens++;
      }
      const inserted = story.characters.itemByRange(e.at, e.at + (e.hyphen ? 1 : 0));
      inserted.applyConditions([cond], true);
      // No tracking after the line's last glyph: InDesign counts it when fitting the line.
      inserted.tracking = base;
    }
    // The fixed breaks hold the lines now: teeth and strips go.
    removeTeeth(doc, story);
    removeBands(doc, String(story.id));
    story.recompose();
    let linesAfter = 0;
    for (const container of asArray(story.textContainers)) linesAfter += Number(container.lines.length);
    state.frozen = { at: new Date().toISOString(), breaks: ends.length, hyphens };
    story.insertLabel(STORY_LABEL, JSON.stringify(state));
    return { breaks: ends.length, hyphens, linesBefore, linesAfter };
  }, story.parent);
}

export interface WholeStoryResult {
  paragraphs: number;
  lines: number;
  breaks: number;
  hyphens: number;
  missed: number;
  ms: number;
  timings: Record<string, number>;
}

/** Where a Set whole story job stands, for the panel's progress bar. */
export interface WholeStoryProgress {
  phase: 'measuring' | 'planning' | 'writing' | 'checking' | 'done';
  /** Measuring: paragraphs measured and in total; writing: write chunks done and in total. */
  done: number;
  total: number;
  /** Paragraphs Flatter sets (known after measuring). */
  paragraphs: number;
}

/**
 * Set whole story as a job of steps (2026-11-26, ADR-036): every paragraph with these settings, written as fixed line
 * breaks (frozen), without the live steering that makes long stories slow (ADR-032). Each `step()` is one InDesign
 * script call, so the panel can redraw a progress bar (and offer Cancel) between steps. The first step opens the undo
 * step "Flatter: Set whole story" (unfreeze, settings, measuring, planning); the write chunks and the final check merge
 * into it, so one Cmd+Z undoes everything. Text edited between steps (the document stays usable) stops the job and
 * rolls it back: the planned positions would no longer fit.
 */
export interface WholeStoryJob {
  /** Run the next step. Returns true when the job is finished (then `result` is set). Throws after rolling back. */
  step(): boolean;
  /** Undo everything written so far (between steps). True when the story is exactly as before. */
  cancel(): boolean;
  progress(): WholeStoryProgress;
  result?: WholeStoryResult;
}

const WHOLE_STORY_UNDO = 'Flatter: Set whole story';

/**
 * Measuring steps of Apply to whole story (ADR-059): a step measures batches until this much time has passed; a batch
 * grows or shrinks so it takes about MEASURE_BATCH_MS (a panel's calls into InDesign are several times slower than a
 * script's, and long paragraphs cost more).
 */
const MEASURE_STEP_MS = 250;
const MEASURE_BATCH_MS = 150;

export function startWholeStory(story: Any, settings: ApplySettings = {}): WholeStoryJob {
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  let phase: WholeStoryProgress['phase'] = 'measuring';
  let port: DomPort | undefined;
  let state: StoryState | undefined;
  let list: ReturnType<FlatterSession['bakeList']> = [];
  let chunks: { breaks?: BreakWrite[]; tracking?: TrackingWrite[] }[] = [];
  let next = 0;
  /** Measuring in steps (ADR-059): the next paragraph to measure, and the story's paragraph count. */
  let measureNext = 0;
  let measureBatch = 2;
  let session: FlatterSession | undefined;
  let paragraphCount = 0;
  let tPrepared = 0;
  let expectedLength = 0;
  let breaks = 0;
  let tWrite = 0;
  let trackingWrites = 0;

  let opened = false;
  /**
   * Take back what the job wrote after its first step: undo its step when it is still the document's last one, else
   * (something was done in between) remove the inserted characters by their condition, as Unfreeze does.
   */
  const takeBack = (): boolean => {
    if (!opened) return true;
    opened = false;
    // The document was closed between steps: nothing left to take back (audit 2026-12-04).
    if (!story.isValid) return true;
    const doc = story.parent;
    if (String(doc.undoName) === WHOLE_STORY_UNDO) {
      doc.undo();
      return true;
    }
    undoable('Flatter: Clean up', () => {
      const current = readCurrentState(story)?.state;
      if (!current) return;
      current.frozen = { at: '', breaks: 0, hyphens: 0 };
      unfreezeInPlace(story, current);
    }, doc);
    return false;
  };
  const fail = (e: unknown): never => {
    phase = 'done';
    try {
      port?.dispose();
    } catch {
      /* closed */
    }
    // A failed first step rolled its own undo step back (undoable).
    takeBack();
    // A story closed or deleted meanwhile is the designer's doing, not an InDesign incompatibility.
    if (!story.isValid) throw new FlatterUserError('The document or story was closed while the whole story was being set.');
    throw e;
  };

  const measure = (): void => {
    undoable(WHOLE_STORY_UNDO, () => {
      const doc = story.parent;
      unfreezeInPlace(story);
      state = readCurrentState(story)?.state ?? { version: 1, settings, originals: {}, storyOriginals: {}, appliedAt: '' };
      // Tracking from an earlier rag back to the base first: everything after (settings, measuring, inserting the
      // breaks) is several times slower in text split into thousands of tracking ranges (2026-11-19).
      resetTrackingTo(story, state.tracking);
      resetScaleTo(story, state.scale);
      state.settings = settings;
      delete state.frozen;
      delete state.set;
      const tFix = Date.now();
      fixSettingsInPlace(story, state);
      // A live rag (a preview) gives way: its teeth and strips go, its tracking is reset before measuring.
      removeTeeth(doc, story);
      removeBands(doc, String(story.id));
      port = new DomPort(doc, story, () => controlLayer(doc));
      // The tracking was reset to these bases above (resetTrackingTo): only record them, no second round of writes.
      if (state.tracking) port.baseTracking = { ...state.tracking };
      if (state.scale) port.baseScale = { ...state.scale };
      if (settings.tracking?.enabled) port.resetLeftoverTracking();
      paragraphCount = Number(story.paragraphs.length);
      // The record now: if the job stops half-way, Remove still finds the originals.
      saveState(story, state, port);
      Object.assign(timings, { fixSettings: Date.now() - tFix });
    }, story.parent);
    opened = true;
    phase = 'measuring';
    tPrepared = Date.now();
  };

  /** Stop when the story or the document changed between steps (an edit, Cmd+Z). */
  const unchanged = (): void => {
    if (!story.isValid) throw new FlatterUserError('The text changed while Flatter was setting the whole story. Press Apply to whole story again.');
    if (String(story.parent.undoName) !== WHOLE_STORY_UNDO) {
      throw new FlatterUserError('The document changed while Flatter was setting the whole story. Press Apply to whole story again.');
    }
  };

  /**
   * Measuring in steps of about a quarter of a second (ADR-059): the letter widths of a few paragraphs at a time go
   * into the measuring cache, so the panel can redraw its progress bar and take a Cancel in between. On a
   * 1,248-paragraph story the one measuring step froze the panel for minutes (ADR-058). Nothing is written into the
   * designer's document here.
   */
  const measureSome = (): void => {
    unchanged();
    if (!session) {
      session = new FlatterSession(port!);
      session.beginPrepare(settings);
    }
    const t = Date.now();
    while (measureNext < paragraphCount && Date.now() - t < MEASURE_STEP_MS) {
      const to = Math.min(paragraphCount - 1, measureNext + measureBatch - 1);
      const tb = Date.now();
      // Probing writes its cache label into the document: inside the job's undo step.
      undoableMode(WHOLE_STORY_UNDO, 'merge', () => session!.addParagraphs(port!.paragraphsIn(measureNext, to)), story.parent);
      const ms = Math.max(1, Date.now() - tb);
      measureBatch = Math.max(1, Math.min(40, Math.round(((to - measureNext + 1) * MEASURE_BATCH_MS) / ms)));
      measureNext = to + 1;
    }
    if (measureNext >= paragraphCount) phase = 'planning';
  };

  const planAll = (): void => {
    unchanged();
    undoableMode(WHOLE_STORY_UNDO, 'merge', () => {
      const doc = story.parent;
      const tPrep = Date.now();
      try {
        // Every paragraph is measured and probed: only the read-back of the lines is left.
        session!.finishPrepare();
        port!.saveProbes();
      } finally {
        port!.dispose();
      }
      const tPlan = Date.now();
      session!.plan(settings);
      list = session!.bakeList();
      let cond = doc.conditions.itemByName(FROZEN_CONDITION);
      if (!cond.isValid) cond = doc.conditions.add({ name: FROZEN_CONDITION });
      cond.visible = true;
      const writes = port!.bakeWrites(list);
      const split = bakeChunks(writes.tracking, writes.breaks);
      chunks = [...split.breaks.map((b) => ({ breaks: b })), ...split.tracking.map((t) => ({ tracking: t }))];
      breaks = writes.breaks.length;
      trackingWrites = writes.tracking.length;
      expectedLength = Number(story.characters.length);
      saveState(story, state!, port!);
      Object.assign(timings, { measure: tPrep - tPrepared, prepare: tPlan - tPrep, plan: Date.now() - tPlan });
    }, story.parent);
    phase = chunks.length ? 'writing' : 'checking';
    tWrite = Date.now();
  };

  const write = (): void => {
    const chunk = chunks[next]!;
    if (!story.isValid || Number(story.characters.length) !== expectedLength) {
      throw new FlatterUserError('The text changed while Flatter was setting the whole story. Press Apply to whole story again.');
    }
    // Something else became the last undo step (an edit, Cmd+Z): the next chunk would merge into it (2026-11-26).
    if (String(story.parent.undoName) !== WHOLE_STORY_UNDO) {
      throw new FlatterUserError('The document changed while Flatter was setting the whole story. Press Apply to whole story again.');
    }
    port!.writeChunk(chunk, FROZEN_CONDITION);
    expectedLength += chunk.breaks ? insertedLength(chunk.breaks) : 0;
    next++;
    if (next === chunks.length) {
      phase = 'checking';
      timings.write = Date.now() - tWrite;
    }
  };

  const check = (): WholeStoryResult =>
    undoableMode(WHOLE_STORY_UNDO, 'merge', () => {
      const tCheck = Date.now();
      // Lines InDesign broke on its own: every visible line should end at a forced break or a paragraph end.
      story.recompose();
      const text = Array.from(String(story.contents));
      // Paragraph number of every character, to look only at the paragraphs Flatter set (not centred heads).
      const planned = new Set(list.map((p) => p.index));
      const paragraphOf: number[] = [];
      let para = 0;
      for (const c of text) {
        paragraphOf.push(para);
        if (c === '\r') para++;
      }
      let lines = 0;
      let missed = 0;
      for (const container of asArray(story.textContainers)) {
        const n = Number(container.lines.length);
        if (!n) continue;
        const lengths = asArray(container.lines.everyItem().contents).map((c: Any) => Array.from(String(c)).length);
        let at = Number(container.lines.item(0).characters.item(0).index);
        for (const len of lengths) {
          at += len;
          if (!planned.has(paragraphOf[at - 1] ?? -1)) continue;
          lines++;
          const last = text[at - 1] ?? '';
          if (text[at] !== undefined && !/[\r\n\u2028\u0003\u0004\u0018\u0019]/.test(last)) missed++;
        }
      }
      const hyphens = list.reduce((s, p) => s + p.breaks.filter((b) => b.hyphen).length, 0);
      state!.frozen = { at: new Date().toISOString(), breaks, hyphens };
      saveState(story, state!, port!);
      Object.assign(timings, { trackingWrites, chunks: chunks.length, check: Date.now() - tCheck });
      return { paragraphs: list.length, lines, breaks, hyphens, missed, ms: Date.now() - t0, timings };
    }, story.parent);

  const job: WholeStoryJob = {
    step() {
      try {
        if (!opened && phase === 'measuring') measure();
        else if (phase === 'measuring') measureSome();
        else if (phase === 'planning') planAll();
        else if (phase === 'writing') write();
        else if (phase === 'checking') {
          job.result = check();
          phase = 'done';
          opened = false;
        }
      } catch (e) {
        // measure() rolled its own undo step back already; later steps merged into it.
        fail(e);
      }
      return phase === 'done';
    },
    cancel() {
      phase = 'done';
      try {
        port?.dispose();
      } catch {
        /* closed */
      }
      return takeBack();
    },
    progress: () => (phase === 'measuring' || phase === 'planning' ? { phase, done: measureNext, total: paragraphCount, paragraphs: paragraphCount } : { phase, done: next, total: chunks.length, paragraphs: list.length }),
  };
  return job;
}

/** Set whole story in one go (all steps of startWholeStory): tests, the self-check and scripts. */
export function setWholeStory(story: Any, settings: ApplySettings = {}): WholeStoryResult {
  const job = startWholeStory(story, settings);
  while (!job.step()) {
    /* next step */
  }
  return job.result!;
}

/** Take the characters Freeze inserted back out (no undo step of its own). */
function unfreezeInPlace(story: Any, given?: StoryState): number {
  const state = given ?? readCurrentState(story)?.state;
  const cond = story.parent.conditions.itemByName(FROZEN_CONDITION);
  let removed = 0;
  // Text copied out of a Flatter story carries its breaks and hyphens but no record: Remove takes them out too.
  // Marked characters the designer typed keep their place: only Flatter's own go (ADR-063).
  if (cond.isValid) releaseTyped(story, cond);
  if (cond.isValid && !state) removed = removeByCondition(story, cond);
  if (cond.isValid && (state?.frozen || state?.baked)) {
    // Tracking back to each paragraph's base first: removing characters from text split into thousands of tracking
    // ranges cost about 30 ms each, from whole paragraphs a few (2026-11-19).
    resetTrackingTo(story, state.tracking);
    resetScaleTo(story, state.scale);
    removed = removeByCondition(story, cond);
  }
  // The per-character fallback only for a frozen story whose GREP change removed nothing: it reads every '-' and
  // line break, and ran for every story once the condition existed in a document (2026-11-26).
  if (cond.isValid && removed === 0 && (state?.frozen || state?.baked)) {
    const text = Array.from(String(story.contents));
    for (let k = text.length - 1; k >= 0; k--) {
      if (text[k] !== '\n' && text[k] !== '-') continue;
      const ch = story.characters.item(k);
      const names = asArray(ch.appliedConditions).map((c: Any) => String(c.name));
      if (names.includes(FROZEN_CONDITION)) {
        ch.remove();
        removed++;
      }
    }
  }
  if (state?.frozen || state?.baked || state?.set) {
    delete state.frozen;
    delete state.baked;
    // No paragraph carries fixed breaks any more: none is Flatter's to re-set while typing (audit 2026-12-03).
    delete state.set;
    story.insertLabel(STORY_LABEL, JSON.stringify(state));
  }
  return removed;
}

/** Each recorded paragraph's tracking back to its base (whole paragraphs, one write each). */
function resetTrackingTo(story: Any, base: Record<string, number> | undefined): void {
  writeTextRuns(story, base, 'tracking');
}

/** Each recorded paragraph's horizontal scale back to its base (whole paragraphs, one write per run). */
function resetScaleTo(story: Any, base: Record<string, number> | undefined): void {
  writeTextRuns(story, base, 'horizontalScale');
}

/**
 * Set a paragraph attribute run by run (ADR-060): consecutive paragraphs with the same value in one write. A run
 * InDesign refuses is written paragraph by paragraph, and one paragraph refusing does not stop the others
 * (2026-11-26). Returns how many paragraph values were written.
 */
function writeParagraphRuns(paras: Any, attribute: string, entries: readonly [number, unknown][]): number {
  const n = Number(paras.length);
  let written = 0;
  for (const [a, b0, v] of valueRuns(entries)) {
    if (a >= n) continue;
    const b = Math.min(b0, n - 1);
    try {
      (a === b ? paras.item(a) : paras.itemByRange(a, b))[attribute] = v;
      written += b - a + 1;
    } catch {
      for (let p = a; p <= b; p++) {
        try {
          paras.item(p)[attribute] = v;
          written++;
        } catch {
          /* left as it is */
        }
      }
    }
  }
  return written;
}

/** Set a character attribute on whole recorded paragraphs, run by run of equal values, as character ranges (ADR-060). */
function writeTextRuns(story: Any, base: Record<string, number> | undefined, attribute: string): void {
  const entries = Object.entries(base ?? {}).map(([p, v]) => [Number(p), v] as const);
  if (!entries.length) return;
  const starts = asArray(story.paragraphs.everyItem().index).map(Number);
  const length = Number(story.length);
  for (const [a, b0, v] of valueRuns(entries)) {
    if (a >= starts.length) continue;
    const b = Math.min(b0, starts.length - 1);
    const from = starts[a]!;
    const to = (b + 1 < starts.length ? starts[b + 1]! : length) - 1;
    if (to < from) continue;
    story.characters.itemByRange(from, to)[attribute] = v;
  }
}

/** Run a GREP find or change with these settings and put the user's Find/Change GREP settings back afterwards. */
function withGrep<T>(cond: Any, fn: (app: Any) => T, findWhat = '[\\n-]'): T {
  const app = indesign().app;
  const NOTHING = indesign().NothingEnum.NOTHING;
  const saved = { find: app.findGrepPreferences.properties, change: app.changeGrepPreferences.properties };
  // The designer's Find/Change options must not hide Flatter's characters (locked stories or layers, hidden layers,
  // master pages, footnotes): old breaks left in place would be measured as forced breaks (audit 2026-12-04).
  const options: Record<string, unknown> = {};
  const pin = { includeLockedStoriesForFind: true, includeLockedLayersForFind: true, includeHiddenLayers: true, includeMasterPages: true, includeFootnotes: true };
  for (const [k, v] of Object.entries(pin)) {
    try {
      options[k] = app.findChangeGrepOptions[k];
      app.findChangeGrepOptions[k] = v;
    } catch {
      /* not in this InDesign */
    }
  }
  try {
    app.findGrepPreferences = NOTHING;
    app.changeGrepPreferences = NOTHING;
    app.findGrepPreferences.findWhat = findWhat;
    app.findGrepPreferences.appliedConditions = [cond];
    return fn(app);
  } finally {
    app.findGrepPreferences = NOTHING;
    app.changeGrepPreferences = NOTHING;
    for (const [k, v] of Object.entries(options)) {
      try {
        app.findChangeGrepOptions[k] = v;
      } catch {
        /* read-only */
      }
    }
    for (const [prefs, props] of [[app.findGrepPreferences, saved.find], [app.changeGrepPreferences, saved.change]] as const) {
      for (const [k, v] of Object.entries(props ?? {})) {
        try {
          prefs[k] = v;
        } catch {
          /* read-only or not applicable */
        }
      }
    }
  }
}

/** Whether this story has characters with Flatter's condition (one GREP find). */
function frozenCharactersIn(story: Any): boolean {
  try {
    const cond = story.parent.conditions.itemByName(FROZEN_CONDITION);
    if (!cond.isValid) return false;
    return withGrep(cond, () => asArray(story.findGrep()).length > 0);
  } catch {
    return false;
  }
}

/**
 * Remove every character of this text (a story or a range) that carries the condition, with one GREP change. Returns
 * how many characters went, or 0 when the change did not run.
 */
function removeByCondition(text: Any, cond: Any): number {
  const before = Number(text.characters.length);
  try {
    return withGrep(cond, (app) => {
      app.changeGrepPreferences.changeTo = '';
      text.changeGrep();
      return before - Number(text.characters.length);
    });
  } catch {
    return 0;
  }
}

/**
 * Text typed right after one of Flatter's fixed breaks takes its condition (i60-condition-inherit, 2026-12-03): a typed
 * hyphen or Shift+Return there would be removed as Flatter's own. Before Flatter removes its characters by condition
 * (a re-set, Preview, Unfreeze, Remove, Apply to whole story again), the marked characters the designer typed lose the
 * mark (`typedMarks`). Paragraphs `from`..`to`, or the whole story without them (ADR-063). Marks are found in one
 * ExtendScript call: from the panel, a whole story's thousands of found characters took seconds to read one by one.
 */
function releaseTyped(story: Any, cond: Any, from?: number, to?: number): number {
  const id = indesign();
  const app = id.app;
  app.insertLabel(MARKS_LABEL, JSON.stringify({ doc: Number(story.parent.id), story: Number(story.id), name: String(cond.name), ...(from !== undefined && to !== undefined ? { from, to } : {}) }));
  let found = '';
  try {
    found = String(app.doScript(MARKS_SCRIPT, id.ScriptLanguage.JAVASCRIPT));
  } catch {
    return 0;
  } finally {
    app.insertLabel(MARKS_LABEL, '');
  }
  if (!found || found.startsWith('!')) return 0;
  const [typedPart = '', markPart = ''] = found.split('|');
  const typed = typedPart ? typedPart.split(';').map((r) => r.split(',').map(Number) as [number, number]) : [];
  const marks = markPart ? markPart.split(';').map((m) => ({ at: Number(m.slice(1)), ch: m[0] === 'h' ? '-' : '\n' })) : [];
  if (!typed.length && !marks.length) return 0;
  const starts = asArray(story.paragraphs.everyItem().index).map(Number);
  const release = typedMarks(marks, typed, starts);
  if (!release.length) return 0;
  // UXP refuses an empty list of conditions; ExtendScript takes it (2026-12-03).
  app.insertLabel(RELEASE_LABEL, JSON.stringify({ doc: Number(story.parent.id), story: Number(story.id), ranges: release, name: FROZEN_CONDITION }));
  try {
    return Number(app.doScript(RELEASE_SCRIPT, id.ScriptLanguage.JAVASCRIPT, [], id.UndoModes.AUTO_UNDO, 'Flatter')) || 0;
  } catch {
    return 0;
  } finally {
    app.insertLabel(RELEASE_LABEL, '');
  }
}

const MARKS_LABEL = 'flatter-marks-job';
/**
 * The story's (or paragraphs from..to's) characters carrying the condition: "typed ranges|marks", typed ranges as
 * "first,last;…" (marked characters other than breaks and hyphens), marks as "n<index>" for a break, "h<index>" for a
 * hyphen. Find/Change options pinned and restored as in withGrep. findGrep on a range of characters finds only the first
 * (2026-12-02), so a scope is searched paragraph by paragraph. Never throws: "!" and the error on failure.
 */
const MARKS_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${MARKS_LABEL}') + ')');`,
  'var out = "!";',
  'var opts = app.findChangeGrepOptions, saved = {};',
  "var pin = ['includeLockedStoriesForFind', 'includeLockedLayersForFind', 'includeHiddenLayers', 'includeMasterPages', 'includeFootnotes'];",
  'try {',
  '  var doc = app.documents.itemByID(job.doc);',
  '  var story = doc.stories.itemByID(job.story);',
  '  var cond = doc.conditions.itemByName(job.name);',
  '  for (var i = 0; i < pin.length; i++) { try { saved[pin[i]] = opts[pin[i]]; opts[pin[i]] = true; } catch (e) {} }',
  '  var targets = [];',
  '  if (job.from === undefined) targets.push(story);',
  '  else { var last = Math.min(job.to, story.paragraphs.length - 1); for (var p = Math.max(0, job.from); p <= last; p++) targets.push(story.paragraphs.item(p)); }',
  '  var typed = [], marks = [];',
  '  for (var t = 0; t < targets.length; t++) {',
  '    app.findGrepPreferences = NothingEnum.NOTHING;',
  '    app.findGrepPreferences.appliedConditions = [cond];',
  "    app.findGrepPreferences.findWhat = '[^\\\\n-]+';",
  '    var a = targets[t].findGrep();',
  '    for (var k = 0; k < a.length; k++) typed.push(a[k].index + "," + (a[k].index + a[k].characters.length - 1));',
  "    app.findGrepPreferences.findWhat = '[\\\\n-]';",
  '    var b = targets[t].findGrep();',
  '    for (var m = 0; m < b.length; m++) marks.push((b[m].contents === "-" ? "h" : "n") + b[m].index);',
  '  }',
  '  out = typed.join(";") + "|" + marks.join(";");',
  '} catch (e) {',
  '  out = "!" + e;',
  '} finally {',
  '  app.findGrepPreferences = NothingEnum.NOTHING;',
  '  for (var key in saved) { try { opts[key] = saved[key]; } catch (e) {} }',
  '}',
  'out;',
].join('\n');

const RELEASE_LABEL = 'flatter-release-job';
/** Takes the condition named in the job off each character of the ranges, keeping any other condition. */
const RELEASE_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${RELEASE_LABEL}') + ')');`,
  'var story = app.documents.itemByID(job.doc).stories.itemByID(job.story);',
  'var n = 0;',
  'for (var r = 0; r < job.ranges.length; r++) {',
  '  for (var k = job.ranges[r][0]; k <= job.ranges[r][1]; k++) {',
  '    var ch = story.characters.item(k);',
  '    var cs = ch.appliedConditions;',
  '    var keep = [];',
  '    for (var i = 0; i < cs.length; i++) if (cs[i].name !== job.name) keep.push(cs[i]);',
  '    if (keep.length !== cs.length) { ch.appliedConditions = keep; n++; }',
  '  }',
  '}',
  'n;',
].join('\n');

/**
 * Story positions of the characters of this paragraph that carry the condition (Flatter's fixed breaks and hyphens).
 * findGrep on a paragraph finds them all; on a range of characters it found only the first (2026-12-02).
 */
function conditionedIn(paragraph: Any, cond: Any): number[] {
  try {
    return withGrep(cond, () => asArray(paragraph.findGrep()).map((t: Any) => Number(t.index)));
  } catch {
    return [];
  }
}

/** Unfreeze: remove the fixed line breaks and hyphens Freeze inserted. One undo step. Apply again afterwards. */
export function unfreezeFlatter(story: Any): number {
  return undoable('Flatter: Unfreeze', () => unfreezeInPlace(story), story.parent);
}

/** The languages the panel's buttons set (InDesign language names). */
export const LANGUAGES = { de: 'German: 2006 Reform', en: 'English: USA' } as const;

/**
 * Set the language of whole stories (every linked frame). One undo step "Flatter: Language".
 * The language decides hyphenation (ours and InDesign's) and some required settings, so a story Flatter
 * works on must be applied again afterwards.
 */
export function setStoryLanguage(stories: readonly Any[], language: string): number {
  return undoable('Flatter: Language', () => {
    for (const story of stories) story.texts.item(0).appliedLanguage = language;
    return stories.length;
  }, stories[0]?.parent);
}

/** The story's language name, or "mixed" when its text uses more than one. */
export function storyLanguage(story: Any): string {
  try {
    // Per paragraph: reading every style range (thousands with tracked word spaces) slows later edits.
    const languages = asArray(story.paragraphs.everyItem().appliedLanguage);
    const names = [...new Set(languages.map((l: Any) => String(l?.name ?? l)))];
    // Locale codes for the panel's language note (names follow InDesign's own language, ADR-039).
    for (const name of names) {
      try {
        const l = languages.find((x: Any) => String(x?.name ?? x) === name);
        if (l?.icuLocaleName !== undefined) rememberLocale(name, String(l.icuLocaleName));
      } catch {
        /* no locale code */
      }
    }
    return names.length === 1 ? names[0]! : names.length ? 'mixed' : '';
  } catch {
    return '';
  }
}
