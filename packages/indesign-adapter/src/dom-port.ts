/**
 * The Port implemented with the InDesign DOM (UXP). Only this file and dom.ts
 * touch InDesign. Findings from docs/spike-results.md are applied throughout:
 * bulk reads, teeth without stroke set at creation, the control layer on top,
 * probing with "x <word>" in a scratch frame, settings re-applied in place.
 */
import { FlatterUserError } from './errors.ts';
import type { BreakWrite, TrackingWrite } from './bake-chunks.ts';
import type { BandSpec, LineSlot, ToothSpec } from './geometry.ts';
import { paragraphLanguages, rememberLocale, type LanguageRun } from './languages.ts';
import { paragraphAt } from './paragraph-match.ts';
import type { ParagraphData, Port, ReadLine, TrackingSpan } from './port.ts';
import { textArea } from './geometry.ts';
import { indesignNames, keepsAlignment, ragOnLeft } from './settings.ts';

export type Any = any;
declare const require: (m: string) => any;
export const indesign = (): Any => require('indesign');

/**
 * Names that follow InDesign's own language (ADR-039, 2026-11-27): a German InDesign refused "Adobe Single-line
 * Composer". InDesign translates its language-independent keys only in ExtendScript (UXP's translateKeyString returns
 * the key unchanged), so one short ExtendScript call looks them up the first time they are needed.
 */
export interface LocalNames {
  singleLineComposer: string;
  german: string;
}
const NAME_KEYS: Record<keyof LocalNames, string> = { singleLineComposer: '$ID/HL Single', german: '$ID/de_DE_2006' };
const ENGLISH_NAMES: LocalNames = { singleLineComposer: 'Adobe Single-line Composer', german: 'German: 2006 Reform' };
let localNamesCache: LocalNames | undefined;

export function localNames(): LocalNames {
  if (localNamesCache) return localNamesCache;
  const keys = Object.keys(NAME_KEYS) as (keyof LocalNames)[];
  const names: LocalNames = { ...ENGLISH_NAMES };
  try {
    const id = indesign();
    const script = `[${keys.map((k) => `app.translateKeyString('${NAME_KEYS[k]}')`).join(', ')}].join('\\n')`;
    const out = String(id.app.doScript(script, id.ScriptLanguage.JAVASCRIPT)).split('\n');
    keys.forEach((k, i) => {
      const v = out[i];
      if (v && !v.startsWith('$ID/')) names[k] = v;
    });
    // Kept only after a lookup that ran: a failed one is tried again next time (audit 2026-12-04).
    localNamesCache = names;
  } catch {
    /* the English names, this time */
  }
  indesignNames.singleLineComposer = names.singleLineComposer;
  return names;
}

/**
 * The document's [None] swatch, found without its name (2026-11-30, GitHub issue #1): '$ID/None' is the key of dozens
 * of "None" texts, and in a German InDesign its translation is not the swatch's name, so the teeth got an invalid colour
 * ("Ungültiger Parameter"). [None] is the only swatch of the plain Swatch class (colours, tints, gradients and mixed inks
 * have their own); it is normally the first.
 */
export function noneSwatch(doc: Any): Any {
  try {
    const found = asArray(doc.swatches.everyItem().getElements()).find((s: Any) => String(s.constructorName) === 'Swatch');
    if (found) return found;
  } catch {
    /* fall through */
  }
  return doc.swatches.item(0);
}

export const CONTROL_LAYER = 'Flatter (Steuerung)';
export const TOOTH_LABEL = 'flatter-tooth';
export const PROBE_LABEL = 'flatter-probe';
/**
 * Heavy steering writes run as a separate script that InDesign runs to completion (2026-11-18): a panel's DOM calls
 * are time-shared and measured 6–10 times slower (Adobe: plugins share time with InDesign; use app.doScript). Starting
 * the script and loading InDesign's DOM in it costs about 1.5 s, so only passes with at least this many writes go
 * there; fewer are written directly. The script's text must not contain "async" followed by a word (InDesign would run
 * it asynchronously and return at once).
 */
const BATCH_MIN_WRITES = 600;
const BATCH_SCRIPT = [
  "const id = require('indesign');",
  'const app = id.app;',
  "const job = JSON.parse(require('uxp').script.args[0]);",
  'const prefs = app.scriptPreferences;',
  'const unit = prefs.measurementUnit;',
  'prefs.measurementUnit = id.MeasurementUnits.POINTS;',
  'try {',
  '  const doc = app.documents.itemByID(job.doc);',
  '  for (const m of job.moves) doc.rectangles.itemByID(m[0]).geometricBounds = [m[1], m[2], m[3], m[4]];',
  '  const chars = doc.stories.itemByID(job.story).characters;',
  '  for (const w of job.tracking) {',
  '    const r = w[0] === w[1] ? chars.item(w[0]) : chars.itemByRange(w[0], w[1]);',
  "    if (w[3] === 's') r.horizontalScale = w[2]; else r.tracking = w[2];",
  '  }',
  "  require('uxp').script.setResult('done ' + (job.moves.length + job.tracking.length));",
  '} finally {',
  '  prefs.measurementUnit = unit;',
  '}',
].join('\n');

/**
 * Set whole story, one chunk of writes (2026-11-26, ADR-036): forced line breaks (with a hyphen where a planned line
 * ends inside a word), tagged with the condition Freeze uses so Unfreeze and Remove take them out again, or tracking
 * ranges. ExtendScript, not UXP: an ExtendScript text starts at once (a UXP script spends 0.25–1.3 s loading
 * InDesign's DOM) and wrote twice as fast (`i47-chunk-start`). The job comes in the app label below (UXP has no
 * script arguments for ExtendScript); positions are story indices, breaks sorted from the end.
 */
const BAKE_LABEL = 'flatter-bake';
const BAKE_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${BAKE_LABEL}') + ')');`,
  'var doc = app.documents.itemByID(job.doc);',
  'var story = doc.stories.itemByID(job.story);',
  'var chars = story.characters;',
  'var n = 0;',
  'if (job.breaks) {',
  '  var cond = doc.conditions.itemByName(job.condition);',
  '  var ips = story.insertionPoints;',
  '  for (var i = 0; i < job.breaks.length; i++) {',
  '    var b = job.breaks[i];',
  "    ips.item(b[0]).contents = b[1] ? '-\\n' : '\\n';",
  '    chars.itemByRange(b[0], b[0] + (b[1] ? 1 : 0)).applyConditions([cond], true);',
  '    n++;',
  '  }',
  '}',
  'if (job.tracking) {',
  '  for (var j = 0; j < job.tracking.length; j++) {',
  '    var w = job.tracking[j];',
  '    var r = w[0] === w[1] ? chars.item(w[0]) : chars.itemByRange(w[0], w[1]);',
  "    if (w[3] === 's') r.horizontalScale = w[2]; else r.tracking = w[2];",
  '    n++;',
  '  }',
  '}',
  "'done ' + n;",
].join('\n');

/** App label that passes the frames to read to FRAME_LINES_SCRIPT. */
const FRAME_LINES_LABEL = 'flatter-frame-lines-job';

/**
 * ExtendScript: the lines of a story's frames in one call (ADR-061), for reading a whole story back (Apply to whole
 * story): from the panel, four calls per frame took seconds on a story threaded through 171 frames. One row per frame:
 * "first|line;line…" with each line "contents,x,baseline" (contents URI-encoded), "" for a frame without lines, "!" when
 * a line is not plain text (the panel then reads that frame itself).
 */
const FRAME_LINES_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${FRAME_LINES_LABEL}') + ')');`,
  'var story = app.documents.itemByID(job.doc).stories.itemByID(job.story);',
  'var unit = app.scriptPreferences.measurementUnit;',
  'app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;',
  'var out = [];',
  'try {',
  '  var cs = story.textContainers;',
  '  for (var k = job.from; k <= job.to && k < cs.length; k++) {',
  '    var lines = cs[k].lines;',
  '    var n = lines.length;',
  "    if (!n) { out.push(''); continue; }",
  '    var c = lines.everyItem().contents, x = lines.everyItem().horizontalOffset, b = lines.everyItem().baseline;',
  // One line: everyItem() answers with a value, not a list.
  '    if (!(c instanceof Array)) { c = [c]; x = [x]; b = [b]; }',
  '    var rows = [], plain = true;',
  "    for (var i = 0; i < n; i++) { if (typeof c[i] !== 'string') { plain = false; break; } rows.push(encodeURIComponent(c[i]) + ',' + x[i] + ',' + b[i]); }",
  "    out.push(plain ? lines.item(0).characters.item(0).index + '|' + rows.join(';') : '!');",
  '  }',
  '} finally {',
  '  app.scriptPreferences.measurementUnit = unit;',
  '}',
  "out.join('\\n');",
].join('\n');

/** App label that passes a paragraph range to LINES_SCRIPT. */
const LINES_LABEL = 'flatter-lines-job';

/**
 * ExtendScript: where the lines of a paragraph range start and where their ink ends (the last character that is not a
 * space, a break or a soft hyphen), two reads per line. Rows "paragraph,line,start,end"; start and end are empty for
 * an overset line. Runs to completion at once (6–10 times faster than the same reads from the panel, 2026-11-18).
 */
const LINES_SCRIPT = [
  `var job = eval('(' + app.extractLabel('${LINES_LABEL}') + ')');`,
  'var story = app.documents.itemByID(job.doc).stories.itemByID(job.story);',
  'var out = [];',
  // Points, whatever the document's units (audit 2026-12-03: it relied on the caller's setting reaching this engine).
  'var unit = app.scriptPreferences.measurementUnit;',
  'app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;',
  'try {',
  'for (var p = job.from; p <= job.to; p++) {',
  '  var para = story.paragraphs.item(p);',
  '  if (!para.isValid) break;',
  '  var lines = para.lines;',
  '  var n = lines.length;',
  '  for (var i = 0; i < n; i++) {',
  '    var line = lines.item(i);',
  '    var c = line.contents;',
  '    var k = c.length - 1;',
  "    while (k > 0 && /[\\s\\u00ad\\u2028]/.test(c.charAt(k))) k--;",
  // InDesign counts a character outside the Basic Multilingual Plane (an emoji) once, the string twice.
  '    var kc = k;',
  '    for (var q = 0; q <= k; q++) { var cc = c.charCodeAt(q); if (cc >= 0xDC00 && cc <= 0xDFFF) kc--; }',
  '    try {',
  '      var ch = line.characters;',
  "      out.push(p + ',' + i + ',' + ch.item(0).horizontalOffset + ',' + ch.item(kc).endHorizontalOffset);",
  '    } catch (e) {',
  "      out.push(p + ',' + i + ',,');",
  '    }',
  '  }',
  '}',
  '} finally {',
  '  app.scriptPreferences.measurementUnit = unit;',
  '}',
  "out.join(';');",
].join('\n');

/** One line of a paragraph as set: where it starts and where its ink ends (points; undefined when overset). */
export interface SetLine {
  paragraph: number;
  line: number;
  start?: number;
  end?: number;
}

/** Probe cache entries from other versions are dropped (see the DomPort constructor). */
const PROBE_VERSION = 'v3';
const TOLERANCE = 0.4;

/**
 * The tracking a paragraph had before Flatter, when Flatter has no record of it. An even paragraph
 * keeps its value. A mixed one (left over from an earlier Flatter run whose record was lost, for
 * example after the paragraph was split) falls back to its paragraph style's tracking. Reading the
 * first letter, as before, would turn a tracked first line into the whole paragraph's base.
 */
export function baseTrackingOf(para: Any): number {
  const values = asArray(para.textStyleRanges.everyItem().tracking).map(Number);
  if (values.every((v) => v === values[0])) return values[0] || 0;
  return Number(para.appliedParagraphStyle?.tracking) || 0;
}

export const asArray = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

/** A paragraph's horizontal scale in percent: its letters' common value, else its paragraph style's (100 by default). */
export function baseScaleOf(para: Any): number {
  const values = asArray(para.textStyleRanges.everyItem().horizontalScale).map(Number);
  if (values.every((v) => v === values[0])) return values[0] || 100;
  return Number(para.appliedParagraphStyle?.horizontalScale) || 100;
}

/**
 * Story paragraphs (by start index) whose letters do not share one horizontal scale (two reads over the story's style
 * ranges). Flatter does not scale their glyphs: the designer set the scale of some letters on purpose.
 */
export function mixedScaleStarts(story: Any, starts: readonly number[], text: Any = story): Set<number> {
  const ranges = text.textStyleRanges.everyItem();
  const idx = asArray(ranges.index).map(Number);
  const sc = asArray(ranges.horizontalScale).map(Number);
  return mixedValueStarts(idx, sc, starts, Number(story.characters.length));
}

/**
 * Pure part of mixedScaleStarts: ranges starting at `idx` with `values`, paragraphs starting at `starts` (both
 * ascending), text length `length`. Returns the starts of paragraphs that overlap ranges of more than one value.
 */
export function mixedValueStarts(idx: readonly number[], values: readonly number[], starts: readonly number[], length: number): Set<number> {
  const out = new Set<number>();
  const first = new Map<number, number>();
  let p = 0;
  for (let r = 0; r < idx.length; r++) {
    const from = idx[r]!;
    const to = r + 1 < idx.length ? idx[r + 1]! : length;
    while (p + 1 < starts.length && starts[p + 1]! <= from) p++;
    // Every paragraph this range overlaps, from the one it starts in.
    for (let q = p; q < starts.length && starts[q]! < to; q++) {
      const seen = first.get(q);
      if (seen === undefined) first.set(q, values[r]!);
      else if (seen !== values[r]) out.add(starts[q]!);
    }
  }
  return out;
}

/** A paragraph to measure: its index, where it starts in the story, its length without the return. */
export interface MeasureJob {
  index: number;
  start: number;
  length: number;
  para: Any;
}

/** One copy to the bench holds at most this much text (leading 2 pt: about 7,000 lines fit the frame). */
const MEASURE_CHUNK_CHARS = 200_000;
const MEASURE_CHUNK_PARAGRAPHS = 2_000;

/** Character attributes that change glyph widths: a cached measurement is reused only when all of them match. */
const WIDTH_ATTRIBUTES = [
  'appliedFont', 'fontStyle', 'pointSize', 'tracking', 'kerningMethod', 'horizontalScale', 'capitalization', 'position', 'ligatures',
  'otfContextualAlternate', 'otfDiscretionaryLigature', 'otfFigureStyle', 'otfStylisticSets', 'otfSwash', 'otfOrdinal', 'otfFraction',
  'otfTitling', 'otfSlashedZero', 'otfLocale', 'otfMark', 'characterDirection', 'appliedLanguage',
  // Justification settings set left-aligned text at their desired values (audit 2026-12-03).
  'desiredWordSpacing', 'desiredLetterSpacing', 'desiredGlyphScaling',
];

const SHARP_S_CAPS = 'ß in All Caps or Small Caps (InDesign reserves more room for it than it draws)';

/**
 * ß in All Caps or Small Caps: InDesign's line breaker needs several points more room for it than the drawn
 * line takes (6.5 pt for one ß in Minion Pro 10 pt small caps, 37 pt for four), so lines with it break early
 * (2026-10-27). The same for Cap To Small Cap (the menu's "OpenType All Small Caps").
 */
function sharpSInCapitals(para: Any): boolean {
  const caps = asArray(para.textStyleRanges.everyItem().capitalization).map(String);
  const text = asArray(para.textStyleRanges.everyItem().contents).map(String);
  return caps.some((c, i) => /^(ALL_CAPS|SMALL_CAPS|CAP_TO_SMALL_CAP)$/.test(c) && text[i]!.includes('ß'));
}

/**
 * The paragraph's width-relevant formatting, range by range. The first letter's attributes are not enough: small
 * caps or a tracked word inside the paragraph reused the measurements of plain text (2026-10-27).
 */
function measureKey(para: Any): string {
  const ranges = para.textStyleRanges.everyItem();
  const parts = [PROBE_VERSION, asArray(ranges.length).join(',')];
  for (const a of WIDTH_ATTRIBUTES) {
    try {
      parts.push(asArray(ranges[a]).map((v: Any) => String(v?.name ?? v)).join(','));
    } catch {
      parts.push('?');
    }
  }
  return parts.join('|');
}

/**
 * Measurements kept while the plugin is loaded, keyed by the paragraph's formatting signature and
 * text: re-applying a long paragraph does not re-measure it. clearMeasureCache() forces a fresh measure
 * (the panel's Recompute does this, e.g. after changing formatting inside a paragraph).
 */
const measureCache = new Map<string, number[]>();

/**
 * The measuring bench kept open between re-sets while the designer types (ADR-044): a hidden document, closed by
 * closeKeptBench when typing pauses for longer or Flatter stops watching. Only for the document it measured for.
 */
const keptBench: { keep: boolean; doc?: Any; text?: Any; from?: Any; trace: string[] } = { keep: false, trace: [] };
/** Dev builds log the bench's life to the console (UXP log), which survives a crash of InDesign (2026-12-03). */
export const benchLog: { to?: (line: string) => void } = {};
const benchTrace = (e: string) => {
  benchLog.to?.(`bench ${e}`);
  keptBench.trace.push(e);
  if (keptBench.trace.length > 30) keptBench.trace.shift();
};

/** Keep the measuring bench open between runs for this document (true), or close it now (false). */
export function keepBench(doc: Any | undefined): void {
  benchTrace(doc ? 'keep' : 'unkeep');
  if (!doc) {
    keptBench.keep = false;
    closeKeptBench();
    // Flatter stops watching: any other measuring document nobody uses goes too.
    closeStrayBenches();
    return;
  }
  if (!sameDoc(keptBench.from, doc)) closeKeptBench();
  keptBench.keep = true;
  keptBench.from = doc;
}

/** UXP hands out a new object for the same document on every access: compare by id (2026-12-02). */
function sameDoc(a: Any, b: Any): boolean {
  try {
    return !!a && !!b && Number(a.id) === Number(b.id);
  } catch {
    return false;
  }
}

/** For the dev panel's tests: whether a bench is kept open. */
export function keptBenchState(): { keep: boolean; open: boolean; textValid: boolean; trace: string[] } {
  return { keep: keptBench.keep, open: !!keptBench.doc?.isValid, textValid: !!keptBench.text?.isValid, trace: [...keptBench.trace] };
}

/** Close a kept measuring bench. */
export function closeKeptBench(): void {
  if (keptBench.doc) benchTrace('close');
  closeBench(keptBench.doc);
  keptBench.doc = undefined;
  keptBench.text = undefined;
}

/**
 * Flatter's hidden documents carry a name (ADR-051). A new document takes InDesign's next "Untitled-N" number, hidden
 * or not, so the designer's first own document of a session was "Untitled-4". Opened from a saved file instead, a
 * hidden document is called after the file and takes no number. The panel names a folder (its data folder); each
 * file is made once per InDesign version (that first time takes one number) and reopened from then on, always closed
 * without saving. Scripts name no folder and get plain new documents.
 */
const hiddenFiles: { dir?: string; made: Set<string> } = { made: new Set() };
/** The folder for the files, and the file names already in it (InDesign is only asked to open a file that exists). */
export function setHiddenDocumentFolder(dir: string | undefined, existing: readonly string[] = []): void {
  hiddenFiles.dir = dir ? dir.replace(/[\\/]+$/, '') : undefined;
  hiddenFiles.made = new Set(existing);
}
/** Ids of hidden documents open from their file right now: a second open of the same file would return the same one. */
const hiddenOpen = new Set<number>();

export function openHiddenDocument(name: 'measuring' | 'self-check'): Any {
  const id = indesign();
  const major = String(id.app.version).split('.')[0];
  const sep = hiddenFiles.dir?.includes('\\') ? '\\' : '/';
  const fileName = `Flatter ${name} ${major}.indd`;
  const file = hiddenFiles.dir ? `${hiddenFiles.dir}${sep}${fileName}` : undefined;
  if (file && hiddenFiles.made.has(fileName)) {
    try {
      const doc = id.app.open(file, false);
      if (doc?.isValid && !hiddenOpen.has(Number(doc.id)) && !closedBenches.has(Number(doc.id)) && Number(doc.layoutWindows.length) === 0) {
        hiddenOpen.add(Number(doc.id));
        return doc;
      }
    } catch {
      /* not made yet, or from another InDesign: made below */
    }
  }
  // showingWindow as a plain argument: InDesign 2027 opens a window for { showingWindow: false } (2026-12-03).
  const doc = id.app.documents.add(false);
  if (file) {
    try {
      doc.save(file);
      hiddenOpen.add(Number(doc.id));
      hiddenFiles.made.add(fileName);
    } catch {
      /* the folder cannot be written: an "Untitled" document, as before */
    }
  }
  return doc;
}

/** Close one of Flatter's hidden documents, once, without saving. */
export function closeHiddenDocument(doc: Any | undefined): void {
  closeBench(doc);
}

/**
 * Ids of measuring documents Flatter closed. InDesign still lists a document for a moment after closing it, and closing
 * it a second time made InDesign quit (2026-12-03, found with the dev panel's trace): closeStrayBenches skips them.
 */
const closedBenches = new Set<number>();
function closeBench(doc: Any | undefined): void {
  try {
    if (!doc?.isValid) return;
    const key = Number(doc.id);
    if (closedBenches.has(key)) return;
    closedBenches.add(key);
    hiddenOpen.delete(key);
    doc.close(indesign().SaveOptions.NO);
  } catch {
    /* already closed */
  }
}

/**
 * Marks Flatter's measuring documents (2026-12-03) with the build that made them. The release panel, the dev panel and
 * scripts each close only their own leftovers: two panels closing the same document both made InDesign quit (audit
 * 2026-12-04). The panel names itself at start (`setBenchOwner`); scripts keep the default.
 */
const BENCH_LABEL = 'flatter-bench';
const benchOwner = { name: 'flatter-script' };
export function setBenchOwner(name: string): void {
  benchOwner.name = name;
}
/** Ids of the measuring documents ports are measuring in right now: never closed as strays. */
const benchesInUse = new Set<number>();

/**
 * Close measuring documents nobody uses (2026-12-03): the designer found one left open with a window. Only ones this
 * build labelled: an unlabelled one may belong to an older release still measuring in it.
 */
export function closeStrayBenches(): number {
  let closed = 0;
  try {
    for (const doc of asArray(indesign().app.documents.everyItem().getElements()) as Any[]) {
      try {
        if (!doc?.isValid || benchesInUse.has(Number(doc.id)) || closedBenches.has(Number(doc.id))) continue;
        if (String(doc.extractLabel(BENCH_LABEL)) !== benchOwner.name) continue;
        benchLog.to?.(`bench close stray ${Number(doc.id)}`);
        closeBench(doc);
        closed++;
      } catch {
        /* closing already, or not ours to read */
      }
    }
  } catch {
    /* no documents */
  }
  if (closed) benchTrace(`strays ${closed}`);
  return closed;
}
/** Ligature limit per font and size (NaN: the font sets none of the sample's ligatures). */
const ligatureCache = new Map<string, number>();
/** Common ligatures; a font sets at least one of them if it has standard ligatures. */
const LIGATURE_SAMPLE = 'fi fl ff ffi ffl ft fb fh fj fk Th';
export function clearMeasureCache(): void {
  measureCache.clear();
}

/** Find or create the control layer, keep it on top, never printing, never suppressing wrap. */
export function controlLayer(doc: Any): Any {
  const id = indesign();
  let layer = doc.layers.itemByName(CONTROL_LAYER);
  if (!layer.isValid) {
    const active = doc.activeLayer;
    layer = doc.layers.add({ name: CONTROL_LAYER });
    doc.activeLayer = active;
  }
  layer.properties = { printable: false, suppressTextWrapWhenLayerHidden: false, locked: false };
  if (layer.index !== 0) layer.move(id.LocationOptions.AT_BEGINNING);
  return layer;
}

/** Layer for the band view: just below the control layer, never printed, locked against stray clicks. */
export const BAND_LAYER = 'Flatter (Ansicht)';
export const BAND_LABEL = 'flatter-band';
/** Band colours, as in the playground: blue for the long band, orange for the short band. */
const BAND_COLORS = {
  long: { name: 'Flatter Band lang', rgb: [37, 99, 235] },
  short: { name: 'Flatter Band kurz', rgb: [234, 88, 12] },
  zone: { name: 'Flatter Zone', rgb: [13, 148, 136] },
} as const;
const BAND_OPACITY = 22;

/** The band layer, created on demand, placed second from the top (under the control layer). */
export function bandLayer(doc: Any): Any {
  const id = indesign();
  let layer = doc.layers.itemByName(BAND_LAYER);
  if (!layer.isValid) {
    const active = doc.activeLayer;
    layer = doc.layers.add({ name: BAND_LAYER });
    doc.activeLayer = active;
  }
  layer.properties = { printable: false, locked: false };
  const control = doc.layers.itemByName(CONTROL_LAYER);
  if (control.isValid) {
    if (Number(layer.index) !== 1) layer.move(id.LocationOptions.AFTER, control);
  } else if (Number(layer.index) !== 0) layer.move(id.LocationOptions.AT_BEGINNING);
  return layer;
}

/** Remove a story's bands; the layer and colours go when no bands are left in the document. */
export function removeBands(doc: Any, storyKey: string): number {
  const layer = doc.layers.itemByName(BAND_LAYER);
  if (!layer.isValid) return 0;
  layer.locked = false;
  let removed = 0;
  for (const it of asArray(layer.pageItems.everyItem().getElements())) {
    if (it.extractLabel(BAND_LABEL) === storyKey) {
      it.remove();
      removed++;
    }
  }
  if (!Number(layer.pageItems.length)) {
    layer.remove();
    for (const c of Object.values(BAND_COLORS)) {
      const sw = doc.colors.itemByName(c.name);
      if (sw.isValid) sw.remove();
    }
  } else layer.locked = true;
  return removed;
}

/** Paragraph attributes copied into the probe frame so InDesign hyphenates the same way. */
const PROBE_ATTRIBUTES = [
  'appliedFont', 'fontStyle', 'pointSize', 'appliedLanguage', 'tracking', 'kerningMethod', 'horizontalScale', 'capitalization',
  'ligatures', 'otfContextualAlternate', 'hyphenation', 'hyphenateAfterFirst', 'hyphenateBeforeLast', 'hyphenateWordsLongerThan',
  'hyphenateCapitalizedWords', 'hyphenateLastWord', 'hyphenationZone', 'hyphenWeight', 'providerHyphenationStyle', 'hyphenateLadderLimit',
];

export class DomPort implements Port {
  private readonly id = indesign();
  private scratch: Any | undefined;
  private paragraphsCache: ParagraphData[] | undefined;
  private paraStarts: number[] = [];
  private probeCache: Record<string, Record<string, number[]>>;
  probes = 0;

  readonly doc: Any;
  readonly story: Any;
  /** The control layer, or how to make it: only the teeth (old live steering) need it. */
  private layerSource: Any | (() => Any);
  get layer(): Any {
    if (typeof this.layerSource === 'function') this.layerSource = this.layerSource();
    return this.layerSource;
  }

  /** Work on these paragraphs only (a preview on a selection); the others are left as they are. */
  only: { from: number; to: number } | undefined;

  constructor(doc: Any, story: Any, layer: Any | (() => Any)) {
    this.doc = doc;
    this.story = story;
    this.layerSource = layer;
    // Only keep results of the current probe version: before version 2 probing returned nothing in a
    // story Fix Settings had touched (Hyphenate Last Word), and those empty results were cached.
    const stored = parseJson<Record<string, Record<string, number[]>>>(doc.extractLabel(PROBE_LABEL)) ?? {};
    this.probeCache = Object.fromEntries(Object.entries(stored).filter(([k]) => k.startsWith(PROBE_VERSION)));
  }

  storyKey(): string {
    return String(this.story.id);
  }

  overset(): boolean {
    return !!this.story.overflows;
  }

  /** Story index of the last character that sits in a frame (-1 if none). Overset text has no position. */
  private visibleEnd(): number {
    const containers = asArray(this.story.textContainers);
    for (let k = containers.length - 1; k >= 0; k--) {
      const chars = containers[k].characters;
      if (chars.length) return Number(chars.lastItem().index);
    }
    return -1;
  }

  /**
   * Read and measure these paragraphs (ADR-059) and add them to the port's paragraph list: Apply to whole story prepares
   * a few paragraphs per step, and afterwards the port knows them all, as after one paragraphs() call.
   */
  paragraphsIn(from: number, to: number): ParagraphData[] {
    const only = this.only;
    const before = this.paragraphsCache;
    this.only = { from, to };
    this.paragraphsCache = undefined;
    try {
      const batch = this.paragraphs();
      this.paragraphsCache = [...(before ?? []), ...batch];
      return batch;
    } catch (e) {
      this.paragraphsCache = before;
      throw e;
    } finally {
      this.only = only;
    }
  }

  paragraphs(): ParagraphData[] {
    if (this.paragraphsCache) return this.paragraphsCache;
    const story = this.story;
    const text = Array.from(String(story.contents));
    const count = story.characters.length;
    if (text.length !== count) throw new Error(`story text (${text.length}) and characters (${count}) do not line up`);
    const paras = story.paragraphs;
    const n = paras.length;
    // Paragraph starts from one read: lengths follow from them (and the story's length for the last one).
    const startIndex = asArray(paras.everyItem().index).map(Number);
    const lengths = startIndex.map((a, p) => (p + 1 < n ? startIndex[p + 1]! : count) - a);
    // A few paragraphs (a preview, a re-set while typing): their attributes only, not the whole story's (2026-12-02:
    // reading every paragraph took most of a one-paragraph re-set). Other entries stay empty and are never used.
    const lo = this.only ? Math.max(0, Math.min(this.only.from, n - 1)) : 0;
    const hi = this.only ? Math.max(lo, Math.min(this.only.to, n - 1)) : n - 1;
    // A paragraph range (itemByRange) answers with one value for the whole range, not one per paragraph (2026-12-02),
    // so a scope is read paragraph by paragraph.
    const scoped = this.only ? Array.from({ length: hi - lo + 1 }, (_, k) => paras.item(lo + k)) : undefined;
    const every = scoped ? undefined : paras.everyItem();
    const read = <T>(attr: string, f: (v: Any) => T): T[] => {
      const values = scoped ? scoped.map((para) => f(para[attr])) : asArray(every[attr]).map(f);
      const out: T[] = new Array(n);
      values.forEach((v, k) => (out[lo + k] = v));
      return out;
    };
    const sizes = read('pointSize', Number);
    const hyphenationOn = read('hyphenation', (v: Any) => v === true);
    const acrossColumns = read('hyphenateAcrossColumns', (v: Any) => v === true);
    const leadings = read('leading', (v: Any) => v);
    const autoLeading = read('autoLeading', Number);
    const left = read('leftIndent', Number);
    const right = read('rightIndent', Number);
    const first = read('firstLineIndent', Number);
    const spaceBefore = read('spaceBefore', Number);
    const spaceAfter = read('spaceAfter', Number);
    const alignments = read('justification', String);
    const capLines = read('dropCapLines', Number);
    const capChars = read('dropCapCharacters', Number);
    const column = this.columnWidth();
    const visibleEnd = this.visibleEnd();
    let indentsAtWrap = true;
    try {
      indentsAtWrap = this.doc.textPreferences.honourTextIndentsWithTextWrap !== false;
    } catch {
      /* older InDesign: its default */
    }
    // Only the planned paragraphs' style ranges when there are few (a story set whole has thousands of ranges).
    const scopeText = this.only ? paras.itemByRange(lo, hi).texts.item(0) : story;
    const languageRuns = readLanguageRuns(story, scopeText);
    const paraStartsAll: number[] = [];
    for (let p = 0, s = 0; p < n; p++) {
      paraStartsAll.push(s);
      s += lengths[p]!;
    }
    let mixedScale = new Set<number>();
    try {
      mixedScale = mixedScaleStarts(story, paraStartsAll, scopeText);
    } catch {
      /* unknown: treat every paragraph as one scale */
    }
    const out: ParagraphData[] = [];
    const jobs: (MeasureJob & { key: string })[] = [];
    let start = 0;
    this.paraStarts = [];
    for (let p = 0; p < n; p++) {
      const len = lengths[p]!;
      this.paraStarts.push(start);
      const end = start + len;
      // Leave out paragraphs that start in the overset text: none of their lines can be steered.
      // A paragraph that starts in a frame is planned whole; only its visible lines get teeth.
      // Centred paragraphs are left alone (ADR-026); right-aligned ones are ragged on the left (ADR-037).
      if (start <= visibleEnd && len > 1 && (!this.only || (p >= this.only.from && p <= this.only.to)) && !keepsAlignment(alignments[p]!)) {
        let chars = text.slice(start, end);
        if (chars[chars.length - 1] === '\r') chars = chars.slice(0, -1);
        const para = paras.item(p);
        // Measure on very wide lines in the probe frame (spike S2): exact, and independent of where
        // the story currently breaks (a letter before a break loses its kerning, a space at a line
        // end has an unreliable width).
        const key = `${measureKey(para)}\u0000${chars.join('')}`;
        const advances = measureCache.get(key) ?? [];
        const trackedAdvances = measureCache.get(`tracked\u0000${key}`) ?? [];
        if (!advances.length || !trackedAdvances.length) jobs.push({ index: p, start, length: chars.length, para, key });
        const size = sizes[p]!;
        const lead = typeof leadings[p] === 'number' ? (leadings[p] as number) : (size * autoLeading[p]!) / 100;
        const hKey = `hyphen\u0000${this.probeKey(para)}`;
        let hyphenWidth = measureCache.get(hKey)?.[0];
        if (hyphenWidth === undefined) {
          hyphenWidth = this.hyphenWidth(para);
          measureCache.set(hKey, [hyphenWidth]);
        }
        const { language, runs } = paragraphLanguages(languageRuns, chars, start);
        out.push({
          index: p,
          chars,
          advances,
          trackedAdvances,
          language,
          ...(runs ? { languages: runs } : {}),
          hyphenWidth,
          size,
          leading: lead,
          measure: column - left[p]! - right[p]!,
          columnWidth: column,
          hyphenation: hyphenationOn[p],
          firstLineIndent: first[p]!,
          leftIndent: left[p]!,
          spaceBefore: spaceBefore[p]!,
          spaceAfter: spaceAfter[p]!,
          hyphenateAcrossColumns: acrossColumns[p]!,
          rightIndent: right[p]!,
          alignment: alignments[p]!,
          indentsAtWrap,
          ...(capLines[p]! > 0 && capChars[p]! > 0 ? { dropCap: { lines: capLines[p]!, chars: capChars[p]! } } : {}),
          ...(chars.includes('\u0007') ? { indentHere: true } : {}),
          ...(mixedScale.has(start) ? { mixedScale: true } : {}),
          ...(chars.includes('ß') && sharpSInCapitals(para) ? { unsupported: [SHARP_S_CAPS] } : {}),
        });
      }
      start = end;
    }
    // Measure every paragraph not cached yet, in as few copies to the bench as possible.
    if (jobs.length) {
      const measured = this.measureParagraphs(jobs, text);
      const byIndex = new Map(out.map((d) => [d.index, d]));
      for (const j of jobs) {
        const m = measured.get(j.index)!;
        measureCache.set(j.key, m.advances);
        measureCache.set(`tracked\u0000${j.key}`, m.trackedAdvances);
        const data = byIndex.get(j.index)!;
        data.advances = m.advances;
        data.trackedAdvances = m.trackedAdvances;
      }
    }
    for (const data of out) {
      this.markerWidths(data);
      // Only paragraphs whose ligatures change widths need the limit.
      if (data.trackedAdvances?.some((w, i) => Math.abs(w - data.advances[i]!) > 0.001)) {
        const limit = this.ligatureBreak(paras.item(data.index));
        if (limit !== undefined) data.ligatureBreak = limit;
      }
    }
    this.paragraphsCache = out;
    return out;
  }

  /**
   * Page number markers (U+0018: current or next page number) show the page's number, but the bench sets them on its own
   * first page as one digit. On page 15 a line with one was a digit too narrow and lost its last word (2026-11-26).
   * InDesign also reports the marker's position as one digit wide while it sets every digit, so the width is the
   * bench's one-digit width times the characters of the page's name (a read per marker).
   */
  private markerWidths(data: ParagraphData): void {
    if (!data.chars.includes('\u0018')) return;
    const start = this.paraStarts[data.index]!;
    const advances = [...data.advances];
    const tracked = data.trackedAdvances ? [...data.trackedAdvances] : undefined;
    data.chars.forEach((c, k) => {
      if (c !== '\u0018') return;
      let digits = 1;
      try {
        const frame = asArray(this.story.characters.item(start + k).parentTextFrames)[0];
        digits = Math.max(1, Array.from(String(frame?.parentPage?.name ?? '1')).length);
      } catch {
        /* overset: one digit */
      }
      const extra = advances[k]! * (digits - 1);
      advances[k] = advances[k]! + extra;
      if (tracked) tracked[k] = tracked[k]! + extra;
    });
    data.advances = advances;
    if (tracked) data.trackedAdvances = tracked;
  }

  probe(words: readonly string[], data: ParagraphData, language = data.language): Map<string, number[]> {
    const para = this.story.paragraphs.item(data.index);
    const key = this.probeKey(para, language);
    const cache = (this.probeCache[key] ??= {});
    // Own entries only: "constructor" is "in" every object and was never probed.
    const missing = words.filter((w) => !Object.hasOwn(cache, w));
    if (missing.length) {
      const frame = this.scratchFrame(para, language);
      for (const w of missing) cache[w] = w.includes('-') ? this.probeCompound(frame, w) : this.probeWord(frame, w);
      // Written into the document once the paragraphs are prepared (saveProbes), not after every paragraph: the whole,
      // growing cache was rewritten about once per paragraph of a long story (audit 2026-12-05).
      this.probesChanged = true;
    }
    return new Map(words.map((w) => [w, Object.hasOwn(cache, w) ? cache[w]! : []]));
  }

  private probesChanged = false;

  /** Keep new probe results in the document (its label), for later sessions. Call after preparing, inside the undo step. */
  saveProbes(): void {
    if (!this.probesChanged) return;
    this.doc.insertLabel(PROBE_LABEL, JSON.stringify(this.probeCache));
    this.probesChanged = false;
  }

  readLines(): ReadLine[] {
    const story = this.story;
    story.recompose();
    if (!this.paraStarts.length) this.paragraphs();
    const text = Array.from(String(story.contents));
    const frames = this.frames();
    const containers = asArray(story.textContainers);
    // Only the frames that hold the paragraphs worked on, and two after them (a re-plan may push lines on) (2026-12-04:
    // in a 1,248-paragraph story threaded through 171 frames a re-set after typing read every line of every frame,
    // 3.4 s of 5.2 s in a script). Whole-story work (no scope) reads them all.
    let fromC = 0;
    let toC = containers.length - 1;
    if (this.only && this.paraStarts.length && containers.length > 3) {
      const frameIndex = (charIndex: number): number | undefined => {
        try {
          const f = asArray(story.characters.item(Math.max(0, Math.min(text.length - 1, charIndex))).parentTextFrames)[0];
          if (!f) return undefined;
          const k = frames.findIndex((x) => x.id === Number(f.id));
          return k >= 0 ? k : undefined;
        } catch {
          return undefined;
        }
      };
      const a = this.paraStarts[Math.max(0, this.only.from)] ?? 0;
      const next = this.paraStarts[this.only.to + 1];
      const b = next !== undefined ? next - 1 : text.length - 1;
      const fa = frameIndex(a);
      const fb = frameIndex(b);
      if (fa !== undefined) fromC = fa;
      // The scope's end is overset (no frame): read on to the last frame.
      if (fb !== undefined) toC = Math.min(containers.length - 1, fb + 2);
    }
    const dataOf = new Map((this.paragraphsCache ?? []).map((p) => [p.index, p]));
    // A whole story: every frame's lines in one script call (ADR-061).
    const fromScript = new Map<number, { first: number; contents: string[][]; xs: number[]; baselines: number[] }>();
    if (!this.only && containers.length > 3) {
      const app = this.id.app;
      app.insertLabel(FRAME_LINES_LABEL, JSON.stringify({ doc: Number(this.doc.id), story: Number(story.id), from: fromC, to: toC }));
      let result = '';
      try {
        result = String(app.doScript(FRAME_LINES_SCRIPT, this.id.ScriptLanguage.JAVASCRIPT));
      } catch {
        result = '';
      } finally {
        app.insertLabel(FRAME_LINES_LABEL, '');
      }
      result.split('\n').forEach((row, k) => {
        if (!row || row === '!') return;
        const bar = row.indexOf('|');
        const lines = row.slice(bar + 1).split(';').map((l) => l.split(','));
        fromScript.set(fromC + k, {
          first: Number(row.slice(0, bar)),
          contents: lines.map((l) => Array.from(decodeURIComponent(l[0] ?? ''))),
          xs: lines.map((l) => Number(l[1])),
          baselines: lines.map((l) => Number(l[2])),
        });
      });
    }
    const out: ReadLine[] = [];
    const lineInPara = new Map<number, number>();
    let first = -1;
    // Columns numbered through the story's frames in flow order (flow.ts pours planned lines into them).
    const columnBase: number[] = [];
    frames.reduce((n, f, k) => ((columnBase[k] = n), n + f.columns.length), 0);
    containers.forEach((container: Any, ci: number) => {
      if (ci < fromC || ci > toC) return;
      // Lines are read per frame: overset lines have no baseline, and reading them throws.
      const pre = fromScript.get(ci);
      const lines = pre ? undefined : container.lines;
      const n = pre ? pre.contents.length : Number(lines.length);
      if (!n) return;
      const contents = pre ? pre.contents : asArray(lines.everyItem().contents).map((c: Any) => Array.from(String(c)));
      const xs = pre ? pre.xs : asArray(lines.everyItem().horizontalOffset).map(Number);
      const baselines = pre ? pre.baselines : asArray(lines.everyItem().baseline).map(Number);
      if (first < 0) first = pre ? pre.first : Number(lines.item(0).characters.item(0).index);
      const frame = frames[ci]!;
      for (let i = 0; i < n; i++) {
        const len = contents[i]!.length;
        const p = paragraphAt(this.paraStarts, first);
        const pStart = this.paraStarts[p]!;
        let last = first + len - 1;
        while (last > first && /^[\s\r\u00ad]$/.test(text[last] ?? '')) last--;
        const lastChar = text[first + len - 1] ?? '';
        const nextChar = text[first + len] ?? '';
        // A line ending at the user's discretionary hyphen is hyphenated too (2026-11-26: it read back as not
        // hyphenated, so Preview refused every soft hyphen while Apply to whole story used them).
        const softHyphen = lastChar === '\u00ad';
        const col = frame.columns.find((c) => xs[i]! >= c.left - 0.5 && xs[i]! <= c.right + 0.5) ?? frame.columns[0]!;
        const data = dataOf.get(p);
        const size = data?.size ?? 10;
        let [left, right] = this.wrapNarrowed(frame.page, baselines[i]!, size, col.left, col.right);
        const column = columnBase[ci]! + frame.columns.indexOf(col);
        const k = lineInPara.get(p) ?? 0;
        // A right-aligned line starts where its text happens to begin (the rag): its measure starts at the column, the
        // indents and any wrap object on the left (ADR-037).
        // The first line of a drop-cap paragraph starts with the cap, and InDesign reports the cap's baseline (lines
        // further down) for it: its text, position and baseline, start at the next character (2026-11-26).
        let baseline = baselines[i]!;
        let capX: number | undefined;
        if (k === 0 && data?.dropCap) {
          try {
            const c = story.characters.item(first + data.dropCap.chars);
            capX = Number(c.horizontalOffset);
            baseline = Number(c.baseline);
            [left, right] = this.wrapNarrowed(frame.page, baseline, size, col.left, col.right);
          } catch {
            /* the cap fills the line */
          }
        }
        const startX = data && ragOnLeft(data.alignment, frame.rightHand)
          ? textArea([col.left, col.right], [left, right], { left: data.leftIndent ?? 0, right: data.rightIndent ?? 0, first: data.firstLineIndent, atWrap: data.indentsAtWrap !== false }, k === 0)[0]
          : (capX ?? xs[i]!);
        const slot: LineSlot = { page: frame.page, baseline, startX, columnLeft: left, columnRight: right, gutter: col.gutter, size, limit: frame.bottom, column, columnBounds: [col.left, col.right], rightHand: frame.rightHand };
        lineInPara.set(p, k + 1);
        out.push({ paragraph: p, line: k, lastVisible: last - pStart, hyphenated: softHyphen || (/\p{L}/u.test(lastChar) && /\p{L}/u.test(nextChar)), slot });
        first += len;
      }
    });
    return out;
  }

  /**
   * Text-wrap objects that are not Flatter's (images, other frames), per page index, as boxes [top, left, bottom,
   * right] including their wrap offsets. Read once per session; Flatter planned full-width lines beside an image
   * before (2026-10-30). Jump-object and next-column wraps are left out: InDesign moves those lines, it does not
   * shorten them, and the read-back already shows where they went.
   */
  private obstacles = new Map<number, number[][]>();
  /** Layers whose objects never narrow text: Flatter's own, hidden ones that suppress wrap. */
  private skippedLayers: Set<number> | undefined;

  /**
   * The wrap objects on one page, read the first time a line on that page needs them (2026-12-04: reading every page
   * item of a 70-page document for one re-set cost about a second in a script).
   */
  private obstaclesOn(page: number): number[][] {
    const have = this.obstacles.get(page);
    if (have) return have;
    const out: number[][] = [];
    this.obstacles.set(page, out);
    const frames = this.frames();
    const onPage = frames.filter((f) => f.page === page);
    // Every frame of this story on the page ignores text wrap: no object narrows its lines there (ADR-049).
    if (onPage.length && onPage.every((f) => f.ignoreWrap)) return out;
    if (!this.skippedLayers) {
      this.skippedLayers = new Set();
      for (const layer of asArray(this.doc.layers.everyItem().getElements()) as Any[]) {
        const name = String(layer.name);
        if (name === CONTROL_LAYER || name === BAND_LAYER || (!layer.visible && layer.suppressTextWrapWhenHidden)) this.skippedLayers.add(Number(layer.id));
      }
    }
    const own = new Set(frames.map((f) => f.id));
    let items: Any[] = [];
    try {
      items = asArray(this.doc.pages.item(page).allPageItems) as Any[];
    } catch {
      return out;
    }
    for (const it of items) {
      try {
        if (own.has(Number(it.id)) || this.skippedLayers.has(Number(it.itemLayer?.id))) continue;
        const wrap = it.textWrapPreferences;
        const mode = String(wrap.textWrapMode);
        if (mode === 'NONE' || mode === 'JUMP_OBJECT_TEXT_WRAP' || mode === 'NEXT_COLUMN_TEXT_WRAP' || wrap.inverse) continue;
        const b = asArray(it.geometricBounds).map(Number);
        const off = asArray(wrap.textWrapOffset).map(Number);
        out.push([b[0]! - (off[0] ?? 0), b[1]! - (off[1] ?? 0), b[2]! + (off[2] ?? 0), b[3]! + (off[3] ?? 0)]);
      } catch {
        /* an item without wrap preferences */
      }
    }
    return out;
  }

  /**
   * The part of a column a line beside a text-wrap object may use: an object at the column's left edge moves the
   * line's start, any other one ends the line where the object begins (bounding box, both sides treated as right).
   */
  /** A column at a baseline after other objects' text wrap (Port.narrow, for predicted slots). */
  narrow(page: number, baseline: number, size: number, left: number, right: number): [number, number] {
    return this.wrapNarrowed(page, baseline, size, left, right);
  }

  private wrapNarrowed(page: number, baseline: number, size: number, left: number, right: number): [number, number] {
    const boxes = this.obstaclesOn(page);
    if (!boxes.length) return [left, right];
    const top = baseline - size * 0.75;
    const bottom = baseline + size * 0.25;
    for (const [t, l, b, r] of boxes) {
      if (b! <= top || t! >= bottom || r! <= left || l! >= right) continue;
      // A box over the whole line: InDesign would have put no line here, so the object's real wrap shape (a contour,
      // the outline InDesign detected in a placed PDF or image) leaves room the box does not show. The box is no
      // guide for this line; leave it out (2026-12-04: a placed PDF's artboard frame made a line -597 pt wide).
      if (l! <= left + 0.5 && r! >= right - 0.5) continue;
      if (l! <= left + 0.5) left = Math.max(left, r!);
      else right = Math.min(right, l!);
    }
    return [left, right];
  }

  /** Teeth of this story with the bounds last written; filled on first use (one label scan). */
  private teethCache: { rect: Any; bounds: number[]; page: number; label: string; textOnRight: boolean }[] | undefined;

  /** Counters for performance diagnosis (spike S4). */
  teethStats = { created: 0, moved: 0, parked: 0, relabelled: 0 };

  /** Forget the teeth and strips remembered (Cmd+Z may have taken some back); the next write finds them again. */
  forgetObjects(): void {
    this.teethCache = undefined;
    this.bandCache = undefined;
    this.batch = undefined;
  }

  setTeeth(teeth: readonly ToothSpec[]): void {
    const id = this.id;
    if (!this.teethCache) {
      this.teethCache = this.existingTeeth().map((rect: Any) => ({ rect, bounds: rect.geometricBounds.map(Number), page: Number(rect.parentPage?.documentOffset ?? -1), label: '', textOnRight: String(rect.textWrapPreferences.textWrapSide) === 'RIGHT_SIDE' }));
    }
    const cache = this.teethCache;
    // Teeth are reused per page, in order: matching them by list position made a tooth jump pages
    // whenever the line count on an earlier page changed, and a tooth cannot move between pages, so it
    // was deleted and created again (2026-10-17).
    const pools = new Map<number, typeof cache>();
    for (const c of cache) {
      const pool = pools.get(c.page) ?? [];
      pool.push(c);
      pools.set(c.page, pool);
    }
    const next = new Map<number, number>();
    const used = new Set<(typeof cache)[number]>();
    let none: Any;
    for (const t of teeth) {
      const label = `${t.paragraph}:${t.line}`;
      const pool = pools.get(t.page) ?? [];
      pools.set(t.page, pool);
      const k = next.get(t.page) ?? 0;
      next.set(t.page, k + 1);
      const have = pool[k];
      if (have) {
        // Only write what changed: each DOM call costs about a millisecond (spike S4).
        if (have.bounds.some((v, j) => Math.abs(v - t.bounds[j]!) > 1e-4)) {
          this.moveRect(have.rect, t.bounds);
          have.bounds = [...t.bounds];
          this.teethStats.moved++;
        }
        // A tooth reused for a line on the other side (right-aligned text, ADR-037): the text goes on its other side.
        if (have.textOnRight !== !!t.textOnRight) {
          have.rect.textWrapPreferences.textWrapSide = t.textOnRight ? id.TextWrapSideOptions.RIGHT_SIDE : id.TextWrapSideOptions.LEFT_SIDE;
          have.textOnRight = !!t.textOnRight;
        }
        have.label = label;
        used.add(have);
        continue;
      }
      none ??= noneSwatch(this.doc);
      const rect = this.doc.pages.item(t.page).rectangles.add({ geometricBounds: t.bounds, strokeWeight: 0, strokeColor: none, fillColor: none, itemLayer: this.layer, nonprinting: true });
      // The text goes on the tooth's left side (a line ending at it), or its right side for right-aligned text.
      rect.textWrapPreferences.properties = { textWrapMode: id.TextWrapModes.BOUNDING_BOX_TEXT_WRAP, textWrapSide: t.textOnRight ? id.TextWrapSideOptions.RIGHT_SIDE : id.TextWrapSideOptions.LEFT_SIDE, textWrapOffset: [0, 0, 0, 0] };
      rect.insertLabel(TOOTH_LABEL, this.storyKey());
      const entry = { rect, bounds: [...t.bounds], page: t.page, label, textOnRight: !!t.textOnRight };
      pool.push(entry);
      cache.push(entry);
      used.add(entry);
      this.teethStats.created++;
    }
    // Park surplus teeth on the pasteboard instead of deleting them: creating a tooth costs far more
    // than moving one, and the line count changes often while a slider moves (spike S4).
    cache.forEach((c, i) => {
      if (used.has(c)) return;
      const parked = this.parkingBounds(c.page, i);
      if (c.bounds.some((v, j) => Math.abs(v - parked[j]!) > 1e-4)) {
        this.moveRect(c.rect, parked);
        c.bounds = parked;
        this.teethStats.parked++;
      }
      c.label = 'parked';
    });
  }

  /** Writes collected during a steering pass (beginWrites … endWrites), or undefined when writing directly. */
  private batch: { moves: [Any, number[]][]; tracking: TrackingWrite[]; recount: Set<number> } | undefined;
  batchRuns = 0;
  batchMs = 0;
  /** Batches the script did not carry out (written directly instead). */
  batchFallbacks = 0;

  beginWrites(): void {
    this.batch = { moves: [], tracking: [], recount: new Set() };
  }

  private moveRect(rect: Any, bounds: readonly number[]): void {
    if (this.batch) this.batch.moves.push([rect, [...bounds]]);
    else rect.geometricBounds = bounds;
  }

  /** Carry out the collected writes: as one script InDesign runs to completion when there are many, else directly. */
  endWrites(): void {
    const b = this.batch;
    this.batch = undefined;
    if (!b) return;
    const count = b.moves.length + b.tracking.length;
    let done = false;
    if (count >= BATCH_MIN_WRITES) {
      const t0 = Date.now();
      try {
        const job = JSON.stringify({ doc: Number(this.doc.id), story: Number(this.story.id), moves: b.moves.map(([r, bd]) => [Number(r.id), ...bd]), tracking: b.tracking });
        const result = String(this.id.app.doScript(BATCH_SCRIPT, this.id.ScriptLanguage.UXPSCRIPT, [job], this.id.UndoModes.AUTO_UNDO, 'Flatter'));
        done = result === `done ${count}`;
      } catch {
        done = false;
      }
      this.batchRuns++;
      this.batchMs += Date.now() - t0;
    }
    if (!done && count >= BATCH_MIN_WRITES) this.batchFallbacks++;
    if (!done) {
      // Directly (few writes, or the script did not run). Writing twice is harmless: the values are absolute.
      for (const [rect, bounds] of b.moves) rect.geometricBounds = bounds;
      const chars = this.story.characters;
      for (const [f, t, v, prop] of b.tracking) {
        const r = f === t ? chars.item(f) : chars.itemByRange(f, t);
        if (prop === 's') r.horizontalScale = v;
        else r.tracking = v;
      }
    }
    for (const p of b.recount) {
      const w = this.written.get(p);
      if (w) w.ranges = Number(this.story.paragraphs.item(p).textStyleRanges.length);
    }
  }

  /**
   * Set whole story: every paragraph's tracking and the forced line breaks at the planned line ends, as story
   * positions in the text before any break goes in (bake-chunks.ts splits and moves them). Breaks are
   * paragraph-relative character positions where the next line starts.
   */
  bakeWrites(paragraphs: readonly { index: number; spans: readonly TrackingSpan[]; scale?: readonly TrackingSpan[]; breaks: readonly { at: number; hyphen: boolean }[] }[]): { tracking: TrackingWrite[]; breaks: BreakWrite[] } {
    if (!this.paraStarts.length) this.paragraphs();
    this.beginWrites();
    // Many paragraphs (Apply to whole story): the story's tracking ranges in two reads, instead of about six reads per
    // paragraph (ADR-061; 7,000 calls on a 1,248-paragraph story, seconds from the panel).
    if (paragraphs.length > 20) {
      try {
        const r = this.story.textStyleRanges.everyItem();
        this.storyRanges = { index: asArray(r.index).map(Number), tracking: asArray(r.tracking).map(Number), length: Number(this.story.length) };
      } catch {
        this.storyRanges = undefined;
      }
    }
    try {
      for (const p of paragraphs) this.setTracking(p.index, p.spans);
    } finally {
      this.storyRanges = undefined;
    }
    for (const p of paragraphs) if (p.scale) this.setScale(p.index, p.scale);
    const tracking = [...this.batch!.tracking];
    this.batch = undefined;
    const breaks: BreakWrite[] = [];
    for (const p of paragraphs) {
      const start = this.paraStarts[p.index]!;
      // The inserted characters take the formatting of the character before them: the trailing space or the line's
      // last glyph, which carry the paragraph's base tracking (no span covers them).
      for (const b of p.breaks) breaks.push([start + b.at, b.hyphen]);
    }
    // The next bake starts from text whose tracking and scale were reset (unbakeScope): nothing written is known.
    // (2026-12-03: the scale cache was kept, so a line asking for the same scale as the tick before was not scaled.)
    this.written.clear();
    this.lastSpans.clear();
    this.lastScale.clear();
    return { tracking, breaks };
  }

  /** The lines of paragraphs from..to as InDesign set them (one ExtendScript call, two reads per line). */
  setLines(from: number, to: number): SetLine[] {
    const app = this.id.app;
    app.insertLabel(LINES_LABEL, JSON.stringify({ doc: Number(this.doc.id), story: Number(this.story.id), from, to }));
    let result = '';
    try {
      result = String(app.doScript(LINES_SCRIPT, this.id.ScriptLanguage.JAVASCRIPT, [], this.id.UndoModes.AUTO_UNDO, 'Flatter'));
    } finally {
      app.insertLabel(LINES_LABEL, '');
    }
    if (!result) return [];
    return result.split(';').map((row) => {
      const [p, l, a, b] = row.split(',');
      return { paragraph: Number(p), line: Number(l), ...(a ? { start: Number(a) } : {}), ...(b ? { end: Number(b) } : {}) };
    });
  }

  /** Write one chunk of Set whole story (one ExtendScript call; it merges into the open undo step). */
  writeChunk(chunk: { breaks?: readonly BreakWrite[]; tracking?: readonly TrackingWrite[] }, condition: string): void {
    const app = this.id.app;
    const count = (chunk.breaks?.length ?? 0) + (chunk.tracking?.length ?? 0);
    app.insertLabel(BAKE_LABEL, JSON.stringify({ doc: Number(this.doc.id), story: Number(this.story.id), condition, ...chunk }));
    let result = '';
    try {
      result = String(app.doScript(BAKE_SCRIPT, this.id.ScriptLanguage.JAVASCRIPT, [], this.id.UndoModes.AUTO_UNDO, 'Flatter'));
    } finally {
      app.insertLabel(BAKE_LABEL, '');
    }
    if (result !== `done ${count}`) throw new Error(`Set whole story: InDesign did not finish writing (${result.slice(0, 120)})`);
  }

  private bandCache: { rect: Any; bounds: number[]; page: number; kind: BandSpec['kind'] }[] | undefined;

  /**
   * Show the Flatterzone and band as tinted strips behind the text (on their own layer, no text wrap,
   * partly transparent). Strips are reused and moved; an empty list removes this story's strips.
   */
  setBands(bands: readonly BandSpec[]): void {
    if (!bands.length) {
      if (this.bandCache?.length || this.bandCache === undefined) removeBands(this.doc, this.storyKey());
      this.bandCache = [];
      return;
    }
    const id = this.id;
    const layer = bandLayer(this.doc);
    if (!this.bandCache) {
      this.bandCache = asArray(layer.pageItems.everyItem().getElements())
        .filter((it: Any) => it.extractLabel(BAND_LABEL) === this.storyKey())
        .map((rect: Any) => ({ rect, bounds: rect.geometricBounds.map(Number), page: Number(rect.parentPage?.documentOffset ?? -1), kind: String(rect.extractLabel('flatter-band-kind')) as BandSpec['kind'] }));
    }
    const cache = this.bandCache;
    const colors: Record<string, Any> = {};
    const colorOf = (k: BandSpec['kind']) => (colors[k] ??= this.bandColor(k));
    const none = noneSwatch(this.doc);
    bands.forEach((b, i) => {
      const have = cache[i];
      if (have && have.page === b.page && have.kind === b.kind) {
        if (have.bounds.some((v, k) => Math.abs(v - b.bounds[k]!) > 1e-3)) {
          have.rect.geometricBounds = b.bounds;
          have.bounds = [...b.bounds];
        }
        return;
      }
      if (have) have.rect.remove();
      const rect = this.doc.pages.item(b.page).rectangles.add({ geometricBounds: b.bounds, itemLayer: layer, fillColor: colorOf(b.kind), strokeColor: none, strokeWeight: 0, nonprinting: true });
      rect.textWrapPreferences.textWrapMode = id.TextWrapModes.NONE;
      rect.transparencySettings.blendingSettings.properties = { opacity: BAND_OPACITY, blendMode: id.BlendMode.MULTIPLY };
      rect.insertLabel(BAND_LABEL, this.storyKey());
      rect.insertLabel('flatter-band-kind', b.kind);
      cache[i] = { rect, bounds: [...b.bounds], page: b.page, kind: b.kind };
    });
    for (const c of cache.splice(bands.length)) c.rect.remove();
    layer.locked = true;
  }

  private bandColor(kind: BandSpec['kind']): Any {
    const c = BAND_COLORS[kind];
    const sw = this.doc.colors.itemByName(c.name);
    if (sw.isValid) return sw;
    return this.doc.colors.add({ name: c.name, model: this.id.ColorModel.PROCESS, space: this.id.ColorSpace.RGB, colorValue: [...c.rgb] });
  }

  /** Remove parked teeth (end of a session). */
  dropParkedTeeth(): void {
    if (!this.teethCache) return;
    this.teethCache = this.teethCache.filter((c) => {
      if (c.label !== 'parked') return true;
      c.rect.remove();
      return false;
    });
  }

  private pageBounds = new Map<number, number[]>();

  private parkingBounds(page: number, i: number): number[] {
    let b = this.pageBounds.get(page);
    if (!b) {
      b = this.doc.pages.item(Math.max(0, page)).bounds.map(Number) as number[];
      this.pageBounds.set(page, b);
    }
    const x = b[3]! + 3000;
    const y = b[0]! + i * 0.5;
    return [y, x, y + 0.1, x + 1];
  }

  /** Base tracking per paragraph, recorded the first time Flatter touches its tracking. */
  baseTracking: Record<string, number> = {};
  /** Paragraphs Flatter has tracked in this session. */
  private trackedNow = new Set<number>();
  /** The spans last written per paragraph (see setTracking). */
  private lastSpans = new Map<number, string>();

  /** Read and write this paragraph's tracking again next time (its lines did not come back as planned). */
  forgetTracking(paragraph: number): void {
    this.lastSpans.delete(paragraph);
    this.written.delete(paragraph);
    this.lastScale.delete(paragraph);
  }

  /** Base horizontal scale per paragraph (percent), recorded the first time Flatter scales its glyphs. */
  baseScale: Record<string, number> = {};
  /** The scale spans last written per paragraph. */
  private lastScale = new Map<number, string>();

  /**
   * Glyph scaling (2026-12-02): set the scale of these spans to base × (1 + units / 100) and every other character of
   * the paragraph back to the base. Few lines need it, so this reads the paragraph's scale runs (two calls) whenever
   * its spans change instead of keeping a per-character cache like setTracking.
   */
  setScale(paragraph: number, spans: readonly TrackingSpan[]): void {
    const signature = spans.map((sp) => `${sp.from}:${sp.to}:${sp.units}`).join(',');
    const key = String(paragraph);
    if ((this.lastScale.get(paragraph) ?? '') === signature && (spans.length || !(key in this.baseScale))) return;
    const para = this.story.paragraphs.item(paragraph);
    if (!spans.length && !(key in this.baseScale)) {
      this.lastScale.set(paragraph, signature);
      return;
    }
    if (!(key in this.baseScale)) this.baseScale[key] = baseScaleOf(para);
    const base = this.baseScale[key]!;
    const n = Number(para.characters.length);
    const want = new Float64Array(n).fill(base);
    for (const s of spans) want.fill(Math.round(base * (1 + s.units / 100) * 100) / 100, Math.max(0, s.from), Math.min(n, s.to));
    const now = new Float64Array(n).fill(base);
    const ranges = para.textStyleRanges.everyItem();
    const idx = asArray(ranges.index).map(Number);
    const sc = asArray(ranges.horizontalScale).map(Number);
    const start = Number(para.index);
    for (let r = 0; r < idx.length; r++) now.fill(sc[r] ?? base, Math.max(0, idx[r]! - start), Math.min(n, r + 1 < idx.length ? idx[r + 1]! - start : n));
    const at = this.paraStarts[paragraph];
    const chars = at !== undefined ? this.story.characters : para.characters;
    const off = at ?? 0;
    let k = 0;
    while (k < n) {
      if (Math.abs(want[k]! - now[k]!) < 1e-6) {
        k++;
        continue;
      }
      let e = k + 1;
      while (e < n && want[e] === want[k] && Math.abs(want[e]! - now[e]!) >= 1e-6) e++;
      if (this.batch && at !== undefined) this.batch.tracking.push([off + k, off + e - 1, want[k]!, 's']);
      else (e - k === 1 ? chars.item(off + k) : chars.itemByRange(off + k, off + e - 1)).horizontalScale = want[k]!;
      k = e;
    }
    this.lastScale.set(paragraph, signature);
  }

  /** Reset paragraphs to their recorded base scale (before measuring, and on Remove). */
  resetScale(base: Record<string, number>): void {
    for (const [p, v] of Object.entries(base)) {
      const para = this.story.paragraphs.item(Number(p));
      if (para.isValid) para.texts.item(0).horizontalScale = v;
    }
    this.baseScale = { ...base };
    this.lastScale.clear();
  }
  /** Tracking writes made, and paragraphs skipped as unchanged (for timing reports). */
  trackingWrites = 0;
  trackingSkips = 0;
  /** Where setTracking spends its time (diagnosis). */
  trackingStats = { readMs: 0, writeMs: 0, countMs: 0 };

  /**
   * Set the paragraph's tracking to base + span units. Only characters whose tracking differs are
   * written, as runs of equal value: rewriting the whole paragraph on every slider tick made InDesign
   * recompose all of it (1.5 s per tick in a 12,000-character paragraph). The current tracking is
   * read from the document (three calls over its style ranges), so Undo cannot leave us out of step.
   */
  setTracking(paragraph: number, spans: readonly TrackingSpan[]): void {
    if (!spans.length && !this.trackedNow.has(paragraph)) return;
    // The same spans as last written in this session: nothing to do, not even a read (three reads per paragraph
    // and round took 18 s of a 150-paragraph Apply, 2026-10-30). verify() forgets a paragraph whose lines came
    // back wrong (Undo, edits), so it is read and written again.
    const signature = spans.map((sp) => `${sp.from}:${sp.to}:${sp.units}`).join(',');
    if (this.lastSpans.get(paragraph) === signature) {
      this.trackingSkips++;
      return;
    }
    const st = this.trackingStats;
    let t0 = Date.now();
    const para = this.story.paragraphs.item(paragraph);
    const key = String(paragraph);
    const snap = this.storyRanges && this.paraStarts[paragraph] !== undefined ? this.storyRanges : undefined;
    const start = this.paraStarts[paragraph] ?? 0;
    const n = snap ? (this.paraStarts[paragraph + 1] ?? snap.length) - start : Number(para.characters.length);
    if (!(key in this.baseTracking)) this.baseTracking[key] = snap ? this.baseFromRanges(snap, start, n, para) : baseTrackingOf(para);
    const base = this.baseTracking[key]!;
    const want = new Float64Array(n);
    for (const s of spans) want.fill(s.units, Math.max(0, s.from), Math.min(n, s.to));
    // What Flatter wrote last time, unless the paragraph changed since (Undo, edits): its count of style
    // ranges is a cheap check. Reading every range each tick slowed later writes (2026-10-17).
    const cached = snap ? undefined : this.written.get(paragraph);
    const from = snap
      ? this.trackingFromRanges(snap, start, n, base)
      : cached && cached.want.length === n && Number(para.textStyleRanges.length) === cached.ranges
        ? cached.want
        : this.currentTracking(para, n, base);
    st.readMs += Date.now() - t0;
    t0 = Date.now();
    // Story-relative characters when the paragraph's start is known: InDesign resolves "paragraph p, character k"
    // anew on every write, which cost about 3 ms per write in a long story (2026-11-18).
    const at = this.paraStarts[paragraph];
    const chars = at !== undefined ? this.story.characters : para.characters;
    const off = at ?? 0;
    const batch = at !== undefined ? this.batch : undefined;
    const write = (a: number, e: number, units: number) => {
      if (batch) batch.tracking.push([off + a, off + e - 1, base + units]);
      else (e - a === 1 ? chars.item(off + a) : chars.itemByRange(off + a, off + e - 1)).tracking = base + units;
      this.trackingWrites++;
    };
    // Paint the spans in order (a line, then its word spaces on top): a span is written when any of its
    // characters differs, or when an earlier span painted over it. One write per line plus one per
    // space, instead of a write per run between spaces.
    const covered = new Uint8Array(n);
    let painted: [number, number] | undefined;
    for (const s of spans) {
      const a = Math.max(0, s.from);
      const e = Math.min(n, s.to);
      if (e <= a) continue;
      covered.fill(1, a, e);
      let dirty = !!painted && a >= painted[0] && e <= painted[1];
      for (let k = a; !dirty && k < e; k++) dirty = want[k] !== from[k];
      if (!dirty) continue;
      write(a, e, s.units);
      if (!painted || a < painted[0] || e > painted[1]) painted = [a, e];
    }
    // Characters no span covers go back to the base where they still carry tracking.
    let k = 0;
    while (k < n) {
      if (covered[k] || from[k] === 0) { k++; continue; }
      let e = k + 1;
      while (e < n && !covered[e] && from[e] !== 0) e++;
      write(k, e, 0);
      k = e;
    }
    st.writeMs += Date.now() - t0;
    t0 = Date.now();
    this.lastSpans.set(paragraph, signature);
    if (spans.length) {
      this.trackedNow.add(paragraph);
      // Collected writes are not in the text yet: count the style ranges once they are (endWrites).
      this.written.set(paragraph, { want, ranges: batch ? -1 : Number(para.textStyleRanges.length) });
      if (batch) batch.recount.add(paragraph);
      st.countMs += Date.now() - t0;
    } else {
      this.trackedNow.delete(paragraph);
      this.written.delete(paragraph);
    }
  }

  /** The story's tracking ranges, read once for a write of many paragraphs (ADR-061). */
  private storyRanges: { index: number[]; tracking: number[]; length: number } | undefined;

  /** The first story range that covers character `at`. */
  private rangeAt(snap: { index: number[] }, at: number): number {
    let lo = 0;
    let hi = snap.index.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (snap.index[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** A paragraph's base tracking from the story's ranges: its letters' common value, else its style's (as baseTrackingOf). */
  private baseFromRanges(snap: { index: number[]; tracking: number[] }, start: number, n: number, para: Any): number {
    const values: number[] = [];
    for (let r = this.rangeAt(snap, start); r < snap.index.length && snap.index[r]! < start + n; r++) values.push(snap.tracking[r]!);
    if (values.length && values.every((v) => v === values[0])) return values[0] || 0;
    return Number(para.appliedParagraphStyle?.tracking) || 0;
  }

  /** A paragraph's tracking per character, as an offset from base, from the story's ranges (as currentTracking). */
  private trackingFromRanges(snap: { index: number[]; tracking: number[] }, start: number, n: number, base: number): Float64Array {
    const out = new Float64Array(n);
    for (let r = this.rangeAt(snap, start); r < snap.index.length && snap.index[r]! < start + n; r++) {
      const a = Math.max(0, snap.index[r]! - start);
      const e = r + 1 < snap.index.length ? snap.index[r + 1]! - start : n;
      out.fill((snap.tracking[r] ?? base) - base, a, Math.min(n, e));
    }
    return out;
  }

  /** Tracking per character as last written, with the paragraph's style-range count after writing. */
  private written = new Map<number, { want: Float64Array; ranges: number }>();

  /** The paragraph's tracking per character, as an offset from base, read from its style ranges. */
  private currentTracking(para: Any, n: number, base: number): Float64Array {
    const out = new Float64Array(n);
    const ranges = para.textStyleRanges.everyItem();
    const idx = asArray(ranges.index).map(Number);
    const tr = asArray(ranges.tracking).map(Number);
    const start = Number(para.index);
    for (let r = 0; r < idx.length; r++) {
      const a = Math.max(0, idx[r]! - start);
      const e = r + 1 < idx.length ? idx[r + 1]! - start : n;
      out.fill((tr[r] ?? base) - base, a, Math.min(n, e));
    }
    return out;
  }

  /** Reset paragraphs to their recorded base tracking (before measuring, and on Remove). */
  resetTracking(base: Record<string, number>): void {
    for (const [p, t] of Object.entries(base)) {
      const para = this.story.paragraphs.item(Number(p));
      if (para.isValid) para.texts.item(0).tracking = t;
    }
    this.baseTracking = { ...base };
    this.written.clear();
    this.lastSpans.clear();
  }

  /**
   * Paragraphs with mixed tracking and no record are reset to their base before measuring. A frame
   * duplicated from a Flatter story carries Flatter's tracking but not its record; measured as it is, the
   * lines no longer match the plan once Flatter writes its own tracking (2026-10-27). Returns the count.
   */
  resetLeftoverTracking(): number {
    const all = asArray(this.story.textStyleRanges.everyItem().tracking).map(Number);
    if (all.every((v) => v === all[0])) return 0;
    const paras = this.story.paragraphs;
    const n = Number(paras.length);
    // Only paragraphs Flatter sets now: a preview's, never a centred one (audit 2026-12-03: a Preview on five body
    // paragraphs flattened the hand-set tracking of a centred heading elsewhere in the story).
    const lo = this.only ? Math.max(0, this.only.from) : 0;
    const hi = this.only ? Math.min(n - 1, this.only.to) : n - 1;
    let reset = 0;
    for (let p = lo; p <= hi; p++) {
      const key = String(p);
      if (key in this.baseTracking) continue;
      const para = paras.item(p);
      if (keepsAlignment(String(para.justification))) continue;
      const values = asArray(para.textStyleRanges.everyItem().tracking).map(Number);
      if (values.every((v) => v === values[0])) continue;
      this.baseTracking[key] = baseTrackingOf(para);
      para.texts.item(0).tracking = this.baseTracking[key];
      reset++;
    }
    if (reset) {
      this.written.clear();
      this.lastSpans.clear();
    }
    return reset;
  }

  /** Remove the scratch frame used for probing and close the measuring bench (or keep it, see keepBench). */
  dispose(): void {
    this.disposed = true;
    if (this.scratch?.isValid) this.scratch.remove();
    this.scratch = undefined;
    // Kept only for the document it was built for: another document's (the self-check's) has other text preferences.
    const keep = keptBench.keep && !!this.bench?.isValid && sameDoc(keptBench.from, this.doc);
    if (this.bench) benchTrace(keep ? 'dispose-kept' : 'dispose-closed');
    try {
      if (this.bench) benchesInUse.delete(Number(this.bench.id));
    } catch {
      /* closed already */
    }
    if (keep) {
      keptBench.doc = this.bench;
      keptBench.text = this.benchText;
    } else closeBench(this.bench);
    this.bench = undefined;
  }

  private bench: Any | undefined;
  private benchText: Any | undefined;
  /** After dispose a bench this port opens again is nobody's: not protected from closeStrayBenches. */
  private disposed = false;

  /**
   * A frame in a hidden document for measuring whole paragraphs: 9000 pt wide lines, 15,000 pt tall.
   * Document text settings that change glyph sizes (super- and subscript, small caps) are copied over.
   */
  private benchFrame(): Any {
    if (this.bench?.isValid && this.benchText?.isValid) return this.benchText;
    // A bench kept from the last re-set while the designer types (keepBench): opening one costs a few hundred ms.
    if (keptBench.doc?.isValid && keptBench.text?.isValid && sameDoc(keptBench.from, this.doc)) {
      this.bench = keptBench.doc;
      this.benchText = keptBench.text;
      keptBench.doc = undefined;
      keptBench.text = undefined;
      if (!this.disposed) benchesInUse.add(Number(this.bench.id));
      benchTrace('reused');
      return this.benchText;
    }
    benchTrace(`new(kept ${!!keptBench.doc?.isValid}, text ${!!keptBench.text?.isValid}, same ${sameDoc(keptBench.from, this.doc)})`);
    closeKeptBench();
    const id = this.id;
    const bench = openHiddenDocument('measuring');
    // Kept at once, so dispose closes it even when a setting below throws (audit 2026-12-04).
    this.bench = bench;
    if (!this.disposed) benchesInUse.add(Number(bench.id));
    bench.insertLabel(BENCH_LABEL, benchOwner.name);
    bench.viewPreferences.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
    bench.viewPreferences.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
    bench.documentPreferences.properties = { facingPages: false, pageWidth: 9200, pageHeight: 15100 };
    const prefs: Record<string, unknown> = {};
    for (const a of ['superscriptSize', 'superscriptPosition', 'subscriptSize', 'subscriptPosition', 'smallCap']) {
      try {
        prefs[a] = this.doc.textPreferences[a];
      } catch {
        /* not available */
      }
    }
    try {
      bench.textPreferences.properties = prefs;
    } catch {
      /* keep the defaults */
    }
    this.benchText = bench.pages.item(0).textFrames.add({ geometricBounds: [0, 0, 15000, 9000], contents: 'x' });
    this.benchText.textFramePreferences.insetSpacing = [0, 0, 0, 0];
    return this.benchText;
  }

  existingTeeth(): Any[] {
    const all = this.layer.pageItems;
    if (!Number(all.length)) return [];
    const items = asArray(all.everyItem().getElements());
    const labels = asArray(all.everyItem().extractLabel(TOOTH_LABEL)).map(String);
    const key = this.storyKey();
    return items.filter((_: Any, i: number) => labels[i] === key);
  }

  // --- helpers -------------------------------------------------------------

  /** The story's frames, read once per port (a port lives for one Preview, re-set or whole-story job). */
  private framesCache: { id: number; ignoreWrap: boolean; page: number; rightHand: boolean; left: number; right: number; top: number; bottom: number; columns: { left: number; right: number; gutter: number }[] }[] | undefined;

  private frames(): { id: number; ignoreWrap: boolean; page: number; rightHand: boolean; left: number; right: number; top: number; bottom: number; columns: { left: number; right: number; gutter: number }[] }[] {
    const containers = asArray(this.story.textContainers);
    // Read again when frames were added or removed (a frame threaded on, overset text placed).
    if (this.framesCache && this.framesCache.length === containers.length) return this.framesCache;
    return (this.framesCache = containers.map((f: Any) => {
      const [top, left, bottom, right] = f.geometricBounds.map(Number);
      const prefs = f.textFramePreferences;
      const inset = asArray(prefs.insetSpacing).map(Number);
      const [it, il, ib, ir] = inset.length === 4 ? inset : [inset[0] ?? 0, inset[0] ?? 0, inset[0] ?? 0, inset[0] ?? 0];
      const count = Number(prefs.textColumnCount) || 1;
      const gutter = Number(prefs.textColumnGutter) || 0;
      const inner = right - ir! - (left + il!);
      const colW = (inner - gutter * (count - 1)) / count;
      const columns = Array.from({ length: count }, (_, k) => {
        const cl = left + il! + k * (colW + gutter);
        return { left: cl, right: cl + colW, gutter: k < count - 1 ? gutter : 4 };
      });
      // Left-hand pages of facing spreads; single-sided pages count as right-hand (spine on the left).
      let rightHand = true;
      try {
        rightHand = String(f.parentPage?.side ?? '') !== 'LEFT_HAND';
      } catch {
        /* on the pasteboard */
      }
      return { id: Number(f.id), ignoreWrap: !!prefs.ignoreWrap, page: Number(f.parentPage?.documentOffset ?? 0), rightHand, left, right, top: top + it!, bottom: bottom - ib!, columns };
    }));
  }

  private columnWidth(): number {
    const f = this.frames()[0];
    if (!f) throw new FlatterUserError('This story has no text frame.');
    return f.columns[0]!.right - f.columns[0]!.left;
  }

  /** Probe results depend on these; `language` replaces the paragraph's (whose name comes from its first letter). */
  private probeKey(para: Any, language?: string): string {
    const c = para.characters.item(0);
    return [PROBE_VERSION, c.appliedFont?.name, c.pointSize, language ?? para.appliedLanguage?.name, para.hyphenateAfterFirst, para.hyphenateBeforeLast, para.hyphenateWordsLongerThan, para.hyphenateCapitalizedWords, String(para.providerHyphenationStyle), c.tracking, c.horizontalScale, String(c.capitalization)].join('|');
  }

  private scratchFrame(para: Any, language?: string): Any {
    if (!this.scratch?.isValid) {
      // In the hidden measuring document, below its measuring frame (2026-12-03): the designer saw the probe frame appear
      // and vanish on the pasteboard of their own document, and its layer in the Layers panel.
      this.benchFrame();
      this.scratch = this.bench.pages.item(0).textFrames.add({ geometricBounds: [15010, 0, 15090, 2000], contents: 'x' });
      this.scratch.textFramePreferences.properties = { insetSpacing: [0, 0, 0, 0], ignoreWrap: true };
    }
    const all = this.scratch.parentStory.texts.item(0);
    const src = para.characters.item(0);
    const props: Record<string, unknown> = {};
    for (const a of PROBE_ATTRIBUTES) {
      try {
        props[a] = a === 'appliedLanguage' ? (language ?? String(src.appliedLanguage.name)) : a === 'appliedFont' ? String(src.appliedFont.name) : src[a];
      } catch {
        /* attribute not available: keep the default */
      }
    }
    for (const [a, v] of Object.entries(props)) {
      try {
        all[a] = v;
      } catch {
        /* not settable here */
      }
    }
    all.composer = localNames().singleLineComposer;
    all.justification = this.id.Justification.LEFT_ALIGN;
    // The probed word is always the last word of the probe text. Flatter's required settings turn
    // "Hyphenate Last Word" off (a paragraph rule the planner applies itself); copied here it made
    // InDesign refuse every point, so probing returned nothing and no line was ever hyphenated
    // (found 2026-10-17).
    all.hyphenateLastWord = true;
    return this.scratch;
  }

  /**
   * Advances of a paragraph's characters, set on 9000 pt lines in the probe frame with hyphenation
   * off. Long paragraphs take several such lines; a space that ends one of them has an unreliable
   * width (spike S2), so it gets the paragraph's normal space width.
   */
  /**
   * Advances of these paragraphs' characters, measured twice: as set, and with ligatures off, which is how
   * InDesign sets tracked text (it breaks ligatures up when tracking is applied, 2026-10-17). Measured in a hidden
   * bench document, closed in dispose(): reading the positions of thousands of characters in a frame of the user's
   * document made every later change to that frame slow (2026-10-17). One copy per chunk of paragraphs: copying
   * them one by one took half a second each in a long threaded story (2026-10-30).
   */
  measureParagraphs(jobs: readonly MeasureJob[], text: readonly string[]): Map<number, { advances: number[]; trackedAdvances: number[] }> {
    const out = new Map<number, { advances: number[]; trackedAdvances: number[] }>();
    let chunk: MeasureJob[] = [];
    for (const j of jobs) {
      const from = chunk[0]?.start ?? j.start;
      if (chunk.length && (j.start + j.length - from > MEASURE_CHUNK_CHARS || chunk.length >= MEASURE_CHUNK_PARAGRAPHS)) {
        this.measureChunk(chunk, text, out);
        chunk = [];
      }
      chunk.push(j);
    }
    if (chunk.length) this.measureChunk(chunk, text, out);
    return out;
  }

  private measureChunk(jobs: readonly MeasureJob[], text: readonly string[], out: Map<number, { advances: number[]; trackedAdvances: number[] }>): void {
    const id = this.id;
    const story = this.benchFrame().parentStory;
    story.texts.item(0).contents = '';
    const a = jobs[0]!.start;
    const last = jobs[jobs.length - 1]!;
    const b = last.start + last.length;
    const chars = text.slice(a, b);
    const tooLong = () => new FlatterUserError('A paragraph is too long to measure (more than about 7,000 lines of 9,000 pt).');
    const spaces = new Map<number, number>();
    // A space at the end of a bench line (a paragraph longer than 9,000 pt) has an unreliable width: use the
    // paragraph's own space width there.
    const finish = (raw: number[], j: MeasureJob): number[] =>
      raw.slice(j.start - a, j.start - a + j.length).map((w) => {
        if (w >= 0) return w;
        if (!spaces.has(j.index)) spaces.set(j.index, this.spaceWidth(j.para));
        return spaces.get(j.index)!;
      });
    this.story.insertionPoints.itemByRange(a, b).texts.item(0).duplicate(id.LocationOptions.AT_BEGINNING, story.insertionPoints.item(0));
    if (Number(story.characters.length) !== chars.length) throw new Error('paragraphs did not copy into the measuring frame');
    // Column, frame and page breaks read as paragraph returns but would push the rest out of the bench frame.
    chars.forEach((c, k) => {
      if (c !== '\r') return;
      const ch = story.characters.item(k);
      if (typeof ch.contents !== 'string') ch.contents = '\r';
    });
    const all = story.texts.item(0);
    all.properties = { hyphenation: false, composer: localNames().singleLineComposer, justification: id.Justification.LEFT_ALIGN, leftIndent: 0, rightIndent: 0, firstLineIndent: 0, spaceBefore: 0, spaceAfter: 0, leading: 2 };
    // Nothing that moves text to another column or frame, or indents the first letters (no effect on widths).
    for (const [k, v] of [['startParagraph', id.StartParagraph?.ANYWHERE], ['keepWithNext', 0], ['keepLinesTogether', false], ['dropCapCharacters', 0], ['dropCapLines', 0], ['alignToBaseline', false]] as const) {
      try {
        if (v !== undefined) all[k] = v;
      } catch {
        /* not available */
      }
    }
    if (story.overflows) throw tooLong();
    const read = (): number[] => {
      const xs = asArray(story.characters.everyItem().horizontalOffset).map(Number);
      const xe = asArray(story.characters.everyItem().endHorizontalOffset).map(Number);
      const lineEnds = new Set<number>();
      let at = -1;
      for (const len of asArray(story.lines.everyItem().contents).map((c: Any) => Array.from(String(c)).length)) {
        at += len;
        lineEnds.add(at);
      }
      return chars.map((c, k) => (lineEnds.has(k) && /^\s$/.test(c) ? -1 : xe[k]! - xs[k]!));
    };
    const plain = read();
    all.ligatures = false;
    if (story.overflows) throw tooLong();
    const tracked = read();
    for (const j of jobs) out.set(j.index, { advances: finish(plain, j), trackedAdvances: finish(tracked, j) });
  }

  /**
   * The tracking (1/1000 em, to 0.1) from which InDesign breaks the ligatures of the paragraph's font up. InDesign 2027
   * keeps them up to a limit that depends on the font (Minion Pro 18.5, Vavara 26) and never breaks them for negative
   * tracking (2026-12-02). Found in the scratch frame by comparing the sample's width with ligatures on and off.
   * Infinity when they hold up to 200; undefined when the font sets none of the sample's ligatures. The paragraph's
   * first letter stands for its font.
   */
  ligatureBreak(para: Any): number | undefined {
    const c = para.characters.item(0);
    let key: string;
    try {
      key = `${c.appliedFont.name}|${c.fontStyle}|${c.pointSize}|${c.horizontalScale}|${String(c.capitalization)}`;
    } catch {
      return undefined;
    }
    let limit = ligatureCache.get(key);
    if (limit === undefined) {
      limit = this.findLigatureBreak(para);
      ligatureCache.set(key, limit);
    }
    return Number.isNaN(limit) ? undefined : limit;
  }

  private findLigatureBreak(para: Any): number {
    const frame = this.scratchFrame(para);
    const story = frame.parentStory;
    story.texts.item(0).contents = LIGATURE_SAMPLE;
    frame.geometricBounds = [0, frame.geometricBounds[1], 100, Number(frame.geometricBounds[1]) + 2000];
    const width = (t: number, ligatures: boolean): number => {
      // A fresh reference each time: one taken before the contents changed may cover only the old text.
      const all = story.texts.item(0);
      all.tracking = t;
      all.ligatures = ligatures;
      const xs = asArray(story.characters.everyItem().horizontalOffset).map(Number);
      const xe = asArray(story.characters.everyItem().endHorizontalOffset).map(Number);
      return xe[xe.length - 1]! - xs[0]!;
    };
    const broken = (t: number): boolean => Math.abs(width(t, true) - width(t, false)) < 0.005;
    if (broken(0)) return NaN;
    if (!broken(200)) return Infinity;
    // Whole steps first, then tenths: broken(hi) holds, broken(lo) does not.
    let lo = 0;
    let hi = 200;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (broken(mid)) hi = mid;
      else lo = mid;
    }
    let tenths = 10;
    let low = 0;
    while (tenths - low > 1) {
      const mid = Math.floor((low + tenths) / 2);
      if (broken(lo + mid / 10)) tenths = mid;
      else low = mid;
    }
    return Math.round((lo + tenths / 10) * 10) / 10;
  }

  spaceWidth(para: Any): number {
    return this.measureSecond(para, 'x x');
  }

  hyphenWidth(para: Any): number {
    return this.measureSecond(para, 'x-');
  }

  /** Advance of the second character of a two-character sample, in the paragraph's formatting. */
  private measureSecond(para: Any, sample: string): number {
    const frame = this.scratchFrame(para);
    const story = frame.parentStory;
    story.texts.item(0).contents = sample;
    frame.geometricBounds = [0, frame.geometricBounds[1], 100, Number(frame.geometricBounds[1]) + 2000];
    const xs = asArray(story.characters.everyItem().horizontalOffset).map(Number);
    const xe = asArray(story.characters.everyItem().endHorizontalOffset).map(Number);
    return xe[1]! - xs[1]!;
  }

  /**
   * A compound with typed hyphens: for each hyphen, set the frame just wide enough for "x <part>-" and
   * see whether InDesign ends line 1 there. Returns the accepted positions (after the hyphen).
   */
  private probeCompound(frame: Any, word: string): number[] {
    this.probes++;
    const story = frame.parentStory;
    story.texts.item(0).contents = 'x ' + word;
    const left = Number(frame.geometricBounds[1]);
    frame.geometricBounds = [0, left, 100, left + 2000];
    const xs = asArray(story.characters.everyItem().horizontalOffset).map(Number);
    const xe = asArray(story.characters.everyItem().endHorizontalOffset).map(Number);
    const x0 = xs[0]!;
    const out: number[] = [];
    Array.from(word).forEach((ch, i) => {
      if (ch !== '-' || i === 0 || i === word.length - 1) return;
      frame.geometricBounds = [0, left, 100, left + (xe[i + 2]! - x0) + 1];
      const n = Array.from(String(story.lines.item(0).contents)).length - 2;
      if (n === i + 1) out.push(i + 1);
    });
    return out;
  }

  /** Spike S3: "x <word>" so line 1 always has a legal break; narrow until no point fits. */
  private probeWord(frame: Any, word: string): number[] {
    this.probes++;
    const story = frame.parentStory;
    story.texts.item(0).contents = 'x ' + word;
    const left = Number(frame.geometricBounds[1]);
    frame.geometricBounds = [0, left, 100, left + 2000];
    const xs = asArray(story.characters.everyItem().horizontalOffset).map(Number);
    const xe = asArray(story.characters.everyItem().endHorizontalOffset).map(Number);
    const x0 = xs[0]!;
    const lead = xs[2]! - x0;
    const points: number[] = [];
    let limit = xe[word.length + 1]! - x0 - TOLERANCE - 0.05;
    while (limit > lead) {
      frame.geometricBounds = [0, left, 100, left + limit];
      const n = Array.from(String(story.lines.item(0).contents)).length - 2;
      if (n <= 0 || n >= word.length) break;
      points.unshift(n);
      limit = xs[n + 2]! - x0 - TOLERANCE - 0.05;
    }
    return points;
  }
}

/**
 * The story's languages as runs of story character indices, read from its text style ranges (one call each for their
 * starts, lengths and languages; 6,000 ranges take about 0.1 s).
 */
export function readLanguageRuns(story: Any, text: Any = story): LanguageRun[] {
  const ranges = text.textStyleRanges.everyItem();
  const starts = asArray(ranges.index).map(Number);
  const lengths = asArray(ranges.length).map(Number);
  const languages = asArray(ranges.appliedLanguage);
  // Names by object specifier: a tracked story has thousands of ranges but only a few languages.
  const names = new Map<string, string>();
  const nameOf = (l: Any): string => {
    const spec = typeof l?.toSpecifier === 'function' ? String(l.toSpecifier()) : undefined;
    if (spec === undefined) return String(l?.name ?? l);
    if (!names.has(spec)) {
      const name = String(l.name);
      names.set(spec, name);
      try {
        rememberLocale(name, String(l.icuLocaleName));
      } catch {
        /* no locale code: the name alone decides */
      }
    }
    return names.get(spec)!;
  };
  const out: LanguageRun[] = [];
  starts.forEach((from, k) => {
    const language = nameOf(languages[k]);
    const prev = out[out.length - 1];
    if (prev && prev.language === language && prev.to === from) prev.to = from + lengths[k]!;
    else out.push({ from, to: from + lengths[k]!, language });
  });
  return out;
}

function parseJson<T>(s: string): T | undefined {
  if (!s) return undefined;
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
}
