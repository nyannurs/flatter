/**
 * Solver settings, defaults and the derived helpers from plan §2 and §2A.
 */
import type { Item } from './items.ts';

export type Role = 'long' | 'short';
export type Phase = 'long' | 'short' | 'auto';
export type Mode = 'strict' | 'soft';
/**
 * aesthetic: the strict long, short, long, short rhythm (the plugin's original algorithm).
 * functional: a reading-first Flattersatz (ADR-021): no alternation; every line ends inside the Flatterzone;
 * neighbouring lines should differ by at least the band so the edge flutters; staircases are avoided; breaks
 * prefer Sinneinheiten and reading pauses.
 */
export type RagStyle = 'aesthetic' | 'functional';
export type HyphenationMode = 'safe' | 'normal';
export type Language = 'de' | 'en';

export interface Weights {
  /** Quadratic cost of a line's distance from its target, per band width. */
  centring: number;
  /** Base cost of a hyphenated line end per quality class. */
  hyphenA: number;
  hyphenB: number;
  hyphenC: number;
  /** Hyphens per paragraph before the budget penalty starts. */
  hyphenBudget: number;
  /** Cost growth for each hyphen beyond the budget (quadratic in the excess). */
  overBudget: number;
  /** Hyphen on the line before the Ausgangszeile. */
  penultimateHyphen: number;
  /** Multiplier on break costs carried by items (Sinneinheiten). */
  sense: number;
  /** Two consecutive lines starting with the same word (×10 from the third). Strong when LineRules.repeatedStarts is on. */
  sameStart: number;
  /** A line starting with a dash (en or em dash): it belongs at the end of the line before (LineRules.dashStarts). */
  dashStart: number;
  /** Precise mode: cost of glyph scaling, per (scale / max)², on top of letter and word-space tracking. */
  glyphScale: number;
  /** Two consecutive lines ending with the same word. */
  sameEnd: number;
  /** Ausgangszeile reads as long after a long line. */
  lastLineTooLong: number;
  /** Ausgangszeile shorter than lastLine.minWidth. */
  lastLineTooShort: number;
  /** Fixed cost of tracking a line (only used when tracking is enabled). */
  trackingBase: number;
  /** Extra cost growing with the square of the tracking, at the maximum. */
  trackingSlope: number;
  /**
   * Precise mode: cost of a line end missing its target, linear per 0.4 em of miss beyond 0.02 pt (ADR-043):
   * a 1 pt miss at 10 pt costs 100, about one German B hyphen, so edge precision ranks above the hyphen budget
   * and Sinneinheiten, below correct hyphenation, alternation and the last-line rules. Shape ↔ Sense scales it.
   */
  edge: number;
  /** Precise mode: cost of tracking, per (tracking / max)²: prefer the least tracking that hits the edge. */
  trackingPrecise: number;
  /**
   * Precise mode: cost of a line's word spaces differing from their natural width, per (difference / 10 %)² (2026-12-03):
   * of two ways to land the edges, the one with spaces nearer 100 % wins.
   */
  spacing: number;
  /** Precise mode: cost of neighbouring lines' word spaces differing, per (difference / 10 %)²: even texture. */
  spacingJump: number;
  /** Functional style: neighbouring lines closer than the band, per ((band − difference) / band)². */
  flutter: number;
  /** Functional style: three lines in a row getting longer or shorter (a staircase). */
  staircase: number;
  /** Functional style: a line break at a space that is not a reading pause (no punctuation before it). */
  pauseless: number;
}

/**
 * Tracking (Laufweite). Off by default (ADR-002).
 * - rescue (ADR-010): whole units, only for lines that miss their band, only when the paragraph
 *   cannot be set strictly without it.
 * - precise (ADR-013, the designer's intent): every long and short line gets the tracking that puts
 *   its end on its target (long: the full measure, short: the Flatterzone), within ±max, in steps of
 *   0.01 unit. The solver chooses breaks knowing tracking will close the remaining gap.
 */
export interface TrackingRules {
  enabled: boolean;
  mode: 'rescue' | 'precise';
  /** Largest tracking on one line, in 1/1000 em, tighter or looser. */
  max: number;
  /** The em in points (the font size). Needed to turn units into width. */
  emSize: number;
  /**
   * Precise mode: no line is tracked closer than this to the measure, in points (default 0.1 em).
   * InDesign sets some tracked lines up to about 1 pt wider than measured (kerning next to tracking,
   * user's text 2026-10-17); a line planned exactly at the measure then loses its last word.
   */
  safety: number;
  /**
   * Precise mode: largest tracking added to the word spaces inside a line, in 1/1000 em per space,
   * wider or narrower (ADR-015). 0 = word spaces stay as set.
   */
  wordSpaceMax: number;
  /**
   * Precise mode: largest tracking taken off the word spaces inside a line, in 1/1000 em per space (2026-12-03: like
   * InDesign's minimum word spacing, apart from the maximum). Defaults to wordSpaceMax.
   */
  wordSpaceMin: number;
  /**
   * Glyph scaling (2026-12-02): the largest horizontal scale change of one line, in percent, narrower or wider.
   * Used only for the part of a line's miss that letter and word-space tracking cannot close. 0 = off.
   * InDesign scales the whole tracked line (i54-glyph-scale), so a line's width is its tracked width × scale.
   */
  glyphScaleMax: number;
  /**
   * Tracking (1/1000 em) from which InDesign breaks this paragraph's ligatures apart (2026-12-02: Minion Pro 18.5,
   * Vavara 26; never for negative tracking). Below it a tracked ligature keeps its width, so Box.trackedExtra only
   * counts from here. Undefined: every non-zero tracking breaks them (ADR-014, measured at tracking 30).
   */
  ligatureBreak?: number;
}

/** Optional line-start rules (2026-12-02). Off, two lines starting with the same word still cost a little. */
export interface LineRules {
  /** Avoid neighbouring lines that start with the same word. */
  repeatedStarts: boolean;
  /** Avoid lines that start with a dash. */
  dashStarts: boolean;
}

export const DEFAULT_LINE_RULES: LineRules = { repeatedStarts: true, dashStarts: true };

/** Suggested maximum when tracking is enabled (ADR-010). */
export const DEFAULT_TRACKING_MAX = 3;

export interface LastLineRules {
  /** Never a single word with fewer letters than this (Bringhurst §2.4.2). */
  minLetters: number;
  /** Never only the remainder of a hyphenated word. */
  forbidStub: boolean;
  /** After a long line, the last line must not reach past the short target. */
  shortAfterLong: boolean;
  /** Minimum width in points. 0 disables. */
  minWidth: number;
}

export interface FlatterSettings {
  /** W: full line width in points, after left and right indents. */
  measure: number;
  /** Z: distance of the short-line target from W. Default from defaultFlatterzone(). */
  flatterzone?: number;
  /** b: how far a line may fall short of its target. Default Z / 2 (see ADR-006). */
  band?: number;
  /** c: minimum width difference between neighbouring long and short lines. Default Z − b. */
  contrast?: number;
  /** Extra left indent of the first line. Its bands are measured from the indent. */
  firstLineIndent?: number;
  /**
   * The measure of each line when it differs from line to line, for example in threaded frames of
   * different widths: lineMeasures[i] is line i's measure, lines beyond the list take the last entry.
   * Flatterzone, band and contrast scale with each line's measure (they are set relative to `measure`),
   * so a percentage setting means the same in a wide frame as in a narrow one.
   */
  lineMeasures?: readonly number[];
  /** aesthetic (default) or functional (ADR-021). */
  style?: RagStyle;
  /**
   * Shape ↔ Sense (ADR-025), 0 to 1, default 0.5: how much Sinneinheiten may cost the shape. 0 ignores them,
   * 0.5 is the standard weight, up to 16 times that just below 1. At 1 (Sense first) a unit of meaning is never
   * broken, even if the rhythm or the zone gives way.
   */
  senseBalance?: number;
  phase?: Phase;
  /** Overrides phase. Used when the rhythm continues across paragraphs. */
  startRole?: Role;
  mode?: Mode;
  hyphenation?: HyphenationMode;
  maxConsecutiveHyphens?: number;
  /** false = hanging hyphens: the hyphen does not count towards line length. */
  hyphenCountsTowardWidth?: boolean;
  /** 0…1: share of the band used for seeded per-line target variation. */
  variation?: number;
  variationSeed?: number;
  language?: Language;
  /** Average characters per line. Estimated from the items when omitted. */
  charsPerLine?: number;
  lastLine?: Partial<LastLineRules>;
  /** Line-start rules (default: both on). */
  lineRules?: Partial<LineRules>;
  weights?: Partial<Weights>;
  /** Advanced: states kept per break in Soft mode (default 48). Strict mode is always exact. */
  softBeam?: number;
  /** Tracking assist (Laufweite). Off unless enabled. */
  tracking?: Partial<TrackingRules>;
  /**
   * Calm spacing ↔ Exact edges (ADR-072), 0 to 1. Precise Laufweite only. Omitted means 1: every line is pulled onto its
   * edge (1.0.0's result, line for line). Towards 0 the solver follows the order the typographic literature gives for
   * ragged setting: breaks first (lines may stay where they fall inside their lane), hyphenation as the lever for a
   * tighter edge (hyphens cost less), spacing last and least (each line takes the least pull, none to all of the way,
   * that misses, spacing and the jump to its neighbours make cheapest; word spaces move before letters). The panel's
   * default is 0.
   */
  exactEdges?: number;
}

export interface ResolvedParams {
  measure: number;
  flatterzone: number;
  band: number;
  contrast: number;
  firstLineIndent: number;
  style: RagStyle;
  /** Sense first (senseBalance 1): breaks inside Sinneinheiten are not candidates. */
  senseFirst: boolean;
  /** Per-line measures (see FlatterSettings.lineMeasures); undefined when every line has `measure`. */
  lineMeasures: readonly number[] | undefined;
  phase: Phase;
  startRole: Role | undefined;
  mode: Mode;
  hyphenation: HyphenationMode;
  maxConsecutiveHyphens: number;
  hyphenCountsTowardWidth: boolean;
  variation: number;
  variationSeed: number;
  language: Language;
  charsPerLine: number;
  /** Multiplier on hyphen costs: wider measures hyphenate less (plan §2A.5). */
  widthFactor: number;
  lastLine: LastLineRules;
  lineRules: LineRules;
  weights: Weights;
  softBeam: number;
  tracking: TrackingRules;
  /** Calm spacing ↔ Exact edges (ADR-072), 0…1; 1 = full pull. */
  exactEdges: number;
}

/** Spacing evenness weights (2026-12-03, tuned on the spacing bench; see ADR-045). */
const SPACING_WEIGHT = 10;
const SPACING_JUMP_WEIGHT = 8;

const LANGUAGE_WEIGHTS: Record<Language, Weights> = {
  de: {
    centring: 1,
    hyphenA: 40,
    hyphenB: 120,
    hyphenC: 1500,
    hyphenBudget: 3,
    overBudget: 150,
    penultimateHyphen: 400,
    sense: 1,
    sameStart: 15,
    sameEnd: 15,
    dashStart: 0,
    glyphScale: 60,
    lastLineTooLong: 1e5,
    lastLineTooShort: 1e4,
    trackingBase: 400,
    trackingSlope: 600,
    edge: 400,
    flutter: 40,
    staircase: 60,
    pauseless: 3,
    trackingPrecise: 20,
    spacing: SPACING_WEIGHT,
    spacingJump: SPACING_JUMP_WEIGHT,
  },
  // English hyphenates less (Hochuli, plan §2A.5).
  en: {
    centring: 1,
    hyphenA: 80,
    hyphenB: 240,
    hyphenC: 3000,
    hyphenBudget: 1,
    overBudget: 300,
    penultimateHyphen: 600,
    sense: 1,
    sameStart: 15,
    sameEnd: 15,
    dashStart: 0,
    glyphScale: 60,
    lastLineTooLong: 1e5,
    lastLineTooShort: 1e4,
    trackingBase: 400,
    trackingSlope: 600,
    edge: 400,
    flutter: 40,
    staircase: 60,
    pauseless: 3,
    trackingPrecise: 20,
    spacing: SPACING_WEIGHT,
    spacingJump: SPACING_JUMP_WEIGHT,
  },
};

export const DEFAULT_LAST_LINE: LastLineRules = {
  minLetters: 4,
  forbidStub: true,
  shortAfterLong: true,
  minWidth: 0,
};

/** Cost of breaking an active line-start rule (LineRules). */
export const LINE_RULE_COST = 300;

/**
 * A line starting with an en or em dash: a plain error, so it outweighs a few points of edge precision in precise mode
 * (ADR-043; at 300 the edge cost won and dash starts came back, `i55-glyph-rules`).
 */
export const DASH_START_COST = 1000;

/** Below this many characters per line a column counts as narrow. */
export const NARROW_COLUMN_CHARS = 45;

/** Default Flatterzone: W/5 for wide columns, W/7 for narrow ones (ZHdK, plan §2). */
export function defaultFlatterzone(measure: number, charsPerLine?: number): number {
  const narrow = charsPerLine !== undefined && charsPerLine < NARROW_COLUMN_CHARS;
  return measure / (narrow ? 7 : 5);
}

/** Below W/10 the result belongs to the Rauhsatz tradition, not Flattersatz (plan §2A.2). */
export function modeLabel(flatterzone: number, measure: number): 'Flattersatz' | 'Rauhsatz' {
  return flatterzone < measure / 10 ? 'Rauhsatz' : 'Flattersatz';
}

/** Estimate characters per line from the text carried by the items. */
export function estimateCharsPerLine(items: readonly Item[], measure: number): number | undefined {
  let chars = 0;
  let width = 0;
  for (const it of items) {
    if (it.type === 'box' && it.text) {
      chars += [...it.text].length;
      width += it.width;
    } else if (it.type === 'glue') {
      chars += 1;
      width += it.width;
    }
  }
  if (chars === 0 || width <= 0) return undefined;
  return measure / (width / chars);
}

export function resolveParams(settings: FlatterSettings, items: readonly Item[] = []): ResolvedParams {
  const { measure } = settings;
  if (!(measure > 0)) throw new RangeError(`measure must be positive, got ${measure}`);
  const language = settings.language ?? 'de';
  const charsPerLine = settings.charsPerLine ?? estimateCharsPerLine(items, measure) ?? 60;
  const flatterzone = settings.flatterzone ?? defaultFlatterzone(measure, charsPerLine);
  const band = settings.band ?? flatterzone / 2;
  if (!(band > 0)) throw new RangeError(`band must be positive, got ${band}`);
  if (!(flatterzone > band)) {
    throw new RangeError(`flatterzone (${flatterzone}) must be larger than band (${band}) so the bands do not overlap`);
  }
  if (flatterzone + band > measure) {
    throw new RangeError(`flatterzone + band (${flatterzone + band}) exceeds the measure (${measure})`);
  }
  const contrast = settings.contrast ?? flatterzone - band;
  if (!Number.isFinite(contrast)) throw new RangeError(`contrast must be a number, got ${contrast}`);
  // A non-number from the host (an unread indent) would pass every width comparison and plan nonsense as perfect.
  const firstLineIndent = settings.firstLineIndent ?? 0;
  if (!Number.isFinite(firstLineIndent)) throw new RangeError(`firstLineIndent must be a number, got ${firstLineIndent}`);
  const maxConsecutiveHyphens = settings.maxConsecutiveHyphens ?? 2;
  if (!(Number.isInteger(maxConsecutiveHyphens) && maxConsecutiveHyphens >= 0)) throw new RangeError(`maxConsecutiveHyphens must be a whole number, got ${maxConsecutiveHyphens}`);
  const variation = settings.variation ?? 0;
  if (variation < 0 || variation > 1) throw new RangeError(`variation must be within 0…1, got ${variation}`);
  const widthFactor = Math.min(2, Math.max(0.6, charsPerLine / 60));
  const exactEdges = settings.exactEdges ?? 1;
  if (!(exactEdges >= 0 && exactEdges <= 1)) throw new RangeError(`exactEdges must be within 0…1, got ${exactEdges}`);
  // How much of the literature's order applies (ADR-072): 0 at Exact edges, 1 at Calm spacing.
  const calm = 1 - exactEdges;
  const tracking: TrackingRules = {
    enabled: settings.tracking?.enabled ?? false,
    mode: settings.tracking?.mode ?? 'rescue',
    max: settings.tracking?.max ?? DEFAULT_TRACKING_MAX,
    emSize: settings.tracking?.emSize ?? 0,
    safety: settings.tracking?.safety ?? 0.1 * (settings.tracking?.emSize ?? 0),
    wordSpaceMax: settings.tracking?.wordSpaceMax ?? 0,
    wordSpaceMin: settings.tracking?.wordSpaceMin ?? settings.tracking?.wordSpaceMax ?? 0,
    glyphScaleMax: settings.tracking?.glyphScaleMax ?? 0,
    // A negative or NaN limit would let narrowing break ligatures apart: ignored (InDesign never does that, ADR-042).
    ...(settings.tracking?.ligatureBreak !== undefined && settings.tracking.ligatureBreak >= 0 ? { ligatureBreak: settings.tracking.ligatureBreak } : {}),
  };
  const lineRules: LineRules = { ...DEFAULT_LINE_RULES, ...settings.lineRules };
  if (tracking.enabled && !(tracking.emSize > 0)) throw new RangeError('tracking.emSize (the font size in points) is required when tracking is enabled');
  if (!(tracking.wordSpaceMax >= 0)) throw new RangeError(`tracking.wordSpaceMax must be zero or more, got ${tracking.wordSpaceMax}`);
  if (!(tracking.wordSpaceMin >= 0)) throw new RangeError(`tracking.wordSpaceMin must be zero or more, got ${tracking.wordSpaceMin}`);
  if (!(tracking.max >= 0)) throw new RangeError(`tracking.max must be zero or more, got ${tracking.max}`);
  if (!(tracking.glyphScaleMax >= 0 && tracking.glyphScaleMax < 50)) throw new RangeError(`tracking.glyphScaleMax must be within 0…50, got ${tracking.glyphScaleMax}`);
  return {
    measure,
    flatterzone,
    band,
    contrast,
    firstLineIndent,
    lineMeasures: lineMeasuresOf(settings.lineMeasures, measure),
    style: settings.style ?? 'aesthetic',
    senseFirst: (settings.senseBalance ?? 0.5) >= 1,
    phase: settings.phase ?? 'long',
    startRole: settings.startRole,
    mode: settings.mode ?? 'strict',
    hyphenation: settings.hyphenation ?? 'safe',
    maxConsecutiveHyphens,
    hyphenCountsTowardWidth: settings.hyphenCountsTowardWidth ?? true,
    variation,
    variationSeed: settings.variationSeed ?? 1,
    language,
    charsPerLine,
    widthFactor,
    lastLine: { ...DEFAULT_LAST_LINE, ...settings.lastLine },
    lineRules,
    // Functional style: Sinneinheiten weigh four times as much (they are the point of it).
    weights: {
      ...LANGUAGE_WEIGHTS[language],
      sense: LANGUAGE_WEIGHTS[language].sense * (settings.style === 'functional' ? 4 : 1) * senseMultiplier(settings.senseBalance ?? 0.5),
      // Shape ↔ Sense also sets how much a precise line's miss of its edge weighs (2026-12-02). Calm spacing (ADR-072)
      // lowers it to 40 %, makes spacing ten times and jumps between neighbours five times as dear, and takes 40 % off
      // the A and B hyphen costs and half off the over-budget cost: a hyphen, not a stretched line, is the lever that
      // brings a line to its edge (Rauhsatz). Class C and X keep their price: correctness is never traded.
      edge: LANGUAGE_WEIGHTS[language].edge * shapeMultiplier(settings.senseBalance ?? 0.5) * (1 - 0.6 * calm),
      spacing: LANGUAGE_WEIGHTS[language].spacing * (1 + 9 * calm),
      spacingJump: LANGUAGE_WEIGHTS[language].spacingJump * (1 + 4 * calm),
      hyphenA: LANGUAGE_WEIGHTS[language].hyphenA * (1 - 0.4 * calm),
      hyphenB: LANGUAGE_WEIGHTS[language].hyphenB * (1 - 0.4 * calm),
      overBudget: LANGUAGE_WEIGHTS[language].overBudget * (1 - 0.5 * calm),
      // Line-start rules: on, a repeated first word or a dash at the start costs about as much as a hyphen before the
      // last line; off, a repeated first word keeps its old small cost and a dash costs nothing.
      sameStart: lineRules.repeatedStarts ? LINE_RULE_COST : LANGUAGE_WEIGHTS[language].sameStart,
      dashStart: lineRules.dashStarts ? DASH_START_COST : 0,
      ...settings.weights,
    },
    softBeam: Math.max(1, Math.round(settings.softBeam ?? 48) || 48),
    tracking,
    exactEdges,
  };
}

/** Shape ↔ Sense: 0 → ×0, 0.5 → ×1 (quadratic below), then ×16 towards 1 (exponential). */
export function senseMultiplier(balance: number): number {
  const b = Math.min(1, Math.max(0, balance));
  return b <= 0.5 ? (b / 0.5) ** 2 : 16 ** ((b - 0.5) / 0.5);
}

/**
 * Weight of the rag's precision for a Shape ↔ Sense balance, the mirror of senseMultiplier: 16 at Shape (0), 1 in the
 * middle, 1/16 at Sense (1).
 */
export function shapeMultiplier(balance: number): number {
  const b = Math.min(1, Math.max(0, balance));
  return 16 ** ((0.5 - b) / 0.5);
}

export const opposite = (r: Role): Role => (r === 'long' ? 'short' : 'long');

function lineMeasuresOf(list: readonly number[] | undefined, measure: number): readonly number[] | undefined {
  if (!list?.length) return undefined;
  for (const m of list) if (!(m > 0)) throw new RangeError(`lineMeasures must be positive, got ${m}`);
  return list.every((m) => Math.abs(m - measure) < 1e-6) ? undefined : [...list];
}

/** The measure of line i (before its indent). */
export function lineMeasure(P: ResolvedParams, line: number): number {
  const list = P.lineMeasures;
  if (!list) return P.measure;
  return list[Math.min(Math.max(0, line), list.length - 1)]!;
}

/** How Flatterzone, band and contrast scale on line i: its measure over the paragraph's measure. */
export function lineScale(P: ResolvedParams, line: number): number {
  return P.lineMeasures ? lineMeasure(P, line) / P.measure : 1;
}
