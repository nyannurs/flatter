/**
 * The strict alternating rag solver (plan §4).
 *
 * Dynamic programming over lines. A state is one line (start break a, end
 * break b) plus its role, the current run of consecutive hyphenated lines and
 * the hyphen count so far. Keeping the whole line in the state makes
 * pairwise rules between neighbouring lines (contrast, same word) exact.
 */
import type { Item } from './items.ts';
import { ParagraphMetrics } from './metrics.ts';
import { lineMeasure, lineScale, opposite, resolveParams, type FlatterSettings, type ResolvedParams, type Role, type Weights } from './params.ts';
import type { Plan, PlannedLine } from './plan.ts';
import { unitHash } from './random.ts';
import { checkPlan, planStats } from './check.ts';

const TOL = 1e-6;

/** Cost tiers for Soft mode, ordered by the priority list in plan §7.4. */
export const SOFT_COST = {
  overfull: 1e9,
  band: 1e7,
  contrast: 1e7,
  consecutiveHyphens: 1e7,
  bandSlope: 1e6,
  lastLineRule: 1e6,
  /** A division under the emergency rule (ADR-080): taken only where it saves a broken rule, and as few as possible. */
  emergency: 1e6,
} as const;

interface Node {
  cost: number;
  prev: Node | null;
  a: number;
  b: number;
  role: Role;
  /** Last line, forced line or the virtual paragraph start: no band, no contrast. */
  exempt: boolean;
  virtual: boolean;
  gap: number;
  consec: number;
  hyphens: number;
  flagged: boolean;
  startWord: string | undefined;
  endWord: string | undefined;
  startRun: number;
  /** Tracking applied to this line, in 1/1000 em (0 = none). */
  tracking: number;
  /** Tracking added to each word space inside this line, in 1/1000 em (0 = none). */
  wordSpace: number;
  /** Horizontal glyph scale change in percent (0 = none). */
  glyph: number;
  /** Change of this line's word spaces from their natural width, as a fraction (0.1 = 110 %; NaN: no spaces or exempt). */
  spacing: number;
  /** Index of this line in the paragraph (−1 for the virtual start). Part of the state when widths vary. */
  line: number;
}

/**
 * Precise Laufweite with word spaces (ADR-015): how much letter tracking t and word-space tracking w
 * (both in 1/1000 em, steps of 0.01) widen a line by `need` points. trackUnit and spaceUnit are the
 * widths one unit of each adds to the line. The split minimises (t/max)² + (w/max)², the precise-mode
 * cost: each control is used, relative to its maximum, in proportion to its reach (unit × max), so the
 * maxima set the balance. When one hits its maximum the other takes the rest. Values are cut toward
 * zero, so the line never overshoots its target. `letterCost` (ADR-072) prices letter tracking above word
 * spaces in the split: at 8 the letters move only once the word spaces have nearly reached their limit.
 */
export function splitAdjustment(
  need: number,
  trackUnit: number,
  trackMax: number,
  spaceUnit: number,
  spaceMaxWider: number,
  spaceMaxNarrower = spaceMaxWider,
  letterCost = 1,
): { t: number; w: number } {
  // Word spaces may widen and narrow by different amounts (minimum and maximum word spacing, 2026-12-03).
  const spaceMax = need < 0 ? spaceMaxNarrower : spaceMaxWider;
  const A = (trackUnit * trackMax) ** 2 / letterCost;
  const B = (spaceUnit * spaceMax) ** 2;
  if (A + B === 0 || need === 0) return { t: 0, w: 0 };
  const clamp = (x: number, m: number) => Math.max(-m, Math.min(m, x));
  let t = A > 0 ? clamp((need * trackUnit * (trackMax ** 2 / letterCost)) / (A + B), trackMax) : 0;
  let w = B > 0 ? clamp((need * spaceUnit * spaceMax ** 2) / (A + B), spaceMax) : 0;
  const rest = need - t * trackUnit - w * spaceUnit;
  if (Math.abs(rest) > 1e-9) {
    if (A > 0 && Math.abs(t) < trackMax) t = clamp(t + rest / trackUnit, trackMax);
    else if (B > 0 && Math.abs(w) < spaceMax) w = clamp(w + rest / spaceUnit, spaceMax);
  }
  // Round down in both directions (as glyphFit does): widening a little less, narrowing a little more, so a line never
  // ends up wider than its target. Rounding toward zero left narrowed short lines 0.01 unit past their band edge, and
  // strict mode rejected them (audit 2026-12-03).
  const cut = (x: number, m: number) => Math.max(-m, Math.floor(x * 100 + 1e-9) / 100) || 0; // no -0
  return { t: cut(t, trackMax), w: cut(w, spaceMax) };
}

/**
 * Glyph scaling (2026-12-02): the scale change in percent that brings a line of tracked width `width` to `wantGap`
 * from the edge `avail`, within ±max, in steps of 0.01 %. InDesign scales the whole tracked line (i54-glyph-scale).
 * Rounded so the line never ends past its target: down when widening, up (more shrinking) when narrowing.
 */
export function glyphFit(width: number, avail: number, wantGap: number, max: number): number {
  if (!(max > 0) || !(width > 0)) return 0;
  const raw = ((avail - wantGap) / width - 1) * 100;
  const g = Math.max(-max, Math.min(max, raw));
  // Floor in both directions: less widening, or a little more narrowing (the 1e-7 keeps exact values exact).
  return Math.max(-max, Math.floor(g * 100 + 1e-7) / 100) || 0;
}

/**
 * Whether letter tracking t (1/1000 em) breaks the line's ligatures apart (TrackingRules.ligatureBreak). Without a
 * measured limit every non-zero tracking does (ADR-014).
 */
export function ligaturesBreak(P: ResolvedParams, t: number): boolean {
  const at = P.tracking.ligatureBreak;
  return at === undefined ? t !== 0 : t !== 0 && t >= at - 1e-9;
}

/** Below this miss in points a line is not scaled: the change would not be visible. */
const GLYPH_MIN_MISS = 0.05;

/** A precise line within this of its target counts as landed (points; rounding to 0.01 units). */
const EDGE_TOL = 0.02;

/** Pulls a band line may take towards its edge with Calm spacing (ADR-072): none to all of the way. */
const PULL_LEVELS: readonly number[] = [0, 0.25, 0.5, 0.75, 1];
const FULL_PULL: readonly number[] = [1];

/** What the precise fit of one band line needs to know (ADR-072, shared by the search and the smoothing pass). */
interface PreciseLine {
  avail: number;
  /** Gap of the untracked line. */
  gap0: number;
  trackUnit: number;
  spaceUnit: number;
  ligExtra: number;
  glyphMax: number;
  /** Letter tracking's price against word spaces in the split (1 = the limits set the balance, ADR-015). */
  letterCost: number;
  /** Natural width of one word space, 0 without spaces. */
  natural: number;
}

interface PreciseFit {
  t: number;
  w: number;
  glyph: number;
  gap: number;
  /** Word spaces against their natural width (NaN without spaces). */
  spacing: number;
}

/**
 * Precise Laufweite (ADR-013, ADR-015): the letter tracking (up to its maximum), word-space tracking and glyph scaling
 * that move the line end from its natural gap to `want`, never closer to the measure than the safety distance (unless
 * the untracked line already is). Tracking past the ligature limit breaks ligatures (the line grows by ligExtra); a
 * split that would just cross the limit stays below it. Without a measured limit every tracking breaks them (ADR-014).
 * With glyph scaling allowed the levers are used in the typographer's tiers, glyph scaling as a reserve (ADR-075);
 * without it (the glyph slider at 0) the split and its costs are exactly 1.0.3's.
 */
function fitPrecise(P: ResolvedParams, L: PreciseLine, want: number): PreciseFit {
  const T = L.trackUnit > 0 ? P.tracking.max : 0;
  const Wm = P.tracking.wordSpaceMax;
  const Wn = P.tracking.wordSpaceMin;
  const lig = (t: number) => (ligaturesBreak(P, t) ? L.ligExtra : 0);
  /** The split within the caps Tm (letters) and Wmax/Wmin (word spaces), with the ligature limit respected. */
  const splitLig = (need: number, Tm: number, Wmax: number, Wmin: number): { t: number; w: number } => {
    const split = (n: number, Tc: number) => splitAdjustment(n, L.trackUnit, Tc, L.spaceUnit, Wmax, Wmin, L.letterCost);
    if (P.tracking.ligatureBreak === undefined) {
      let { t, w } = split(need - L.ligExtra, Tm);
      if (t === 0) w = split(need, 0).w;
      return { t, w };
    }
    let r = split(need, Tm);
    if (L.ligExtra > 0 && ligaturesBreak(P, r.t)) {
      const broken = split(need - L.ligExtra, Tm);
      r = ligaturesBreak(P, broken.t) ? broken : split(need, Math.max(0, Math.min(Tm, P.tracking.ligatureBreak - 0.01)));
    }
    return r;
  };
  const after = (tt: number, ww: number) => L.gap0 - lig(tt) - tt * L.trackUnit - ww * L.spaceUnit;
  const floorGap = Math.min(Math.max(L.gap0, 0), P.tracking.safety);
  let t = 0;
  let w = 0;
  let glyph = 0;
  if (L.glyphMax > 0) {
    // Glyph as a reserve (ADR-075): the typographer's tiers. Each lever goes only as far as practitioners call invisible
    // before the next one is touched, and only when every tier is used up does any lever go to its panel limit:
    // letters to ±3 and word spaces to ±5 % of their natural width, glyph scaling to ±1 %, letters to ±5 and word
    // spaces to ±10 %, glyph scaling to its limit, then letters and word spaces to theirs. Every tier adds to what the
    // tiers before it set (a later tier never takes back or redistributes an earlier one's move); glyph scaling acts on
    // the tracked line (i54-glyph-scale).
    const em = P.tracking.emSize;
    const wsCap = (share: number, m: number) => Math.min(m, L.natural > 0 ? (share * L.natural * 1000) / em : 0);
    const tiers: readonly ({ g: number } | { T: number; Wmax: number; Wmin: number })[] = [
      { T: Math.min(3, T), Wmax: wsCap(0.05, Wm), Wmin: wsCap(0.05, Wn) },
      { g: Math.min(1, L.glyphMax) },
      { T: Math.min(5, T), Wmax: wsCap(0.1, Wm), Wmin: wsCap(0.1, Wn) },
      { g: L.glyphMax },
      { T, Wmax: Wm, Wmin: Wn },
    ];
    const gapWith = (tt: number, ww: number, gg: number) => (gg === 0 ? after(tt, ww) : L.avail - (L.avail - after(tt, ww)) * (1 + gg / 100));
    /**
     * Adds the letter and word-space tracking that closes `left` (tracked width still missing, positive = widen) within
     * the headroom the tier's caps leave in that direction, the ligature limit respected as in the plain split.
     */
    const addSplit = (left: number, Tcap: number, Wmax: number, Wmin: number) => {
      const Th = Math.max(0, left >= 0 ? Tcap - t : Tcap + t);
      const Wh = Math.max(0, left >= 0 ? Wmax - w : Wmin + w);
      const sp = (n: number, Tc: number) => splitAdjustment(n, L.trackUnit, Tc, L.spaceUnit, Wh, Wh, L.letterCost);
      let d = sp(left, Th);
      // Ligatures that break (or mend) with this move change the width by `broke`: the move must fit with that too.
      const broke = lig(t + d.t) - lig(t);
      if (broke !== 0) {
        const d2 = sp(left - broke, Th);
        if (lig(t + d2.t) - lig(t) === broke) d = d2;
        else {
          // Stay below the limit (without a measured limit: every tracking breaks them, so the letters stay).
          const limit = P.tracking.ligatureBreak === undefined ? 0 : P.tracking.ligatureBreak - 0.01;
          d = sp(left, Math.max(0, Math.min(Th, limit - t)));
        }
      }
      t += d.t;
      w += d.w;
    };
    for (const tier of tiers) {
      const miss = gapWith(t, w, glyph) - want;
      if (Math.abs(miss) <= EDGE_TOL) break;
      if ('g' in tier) {
        // A miss that small is not worth a visible change of the glyphs (GLYPH_MIN_MISS, as without the tiers).
        if (!(tier.g > 0) || Math.abs(miss) <= GLYPH_MIN_MISS) continue;
        glyph = glyphFit(L.avail - after(t, w), L.avail, Math.max(want, floorGap), tier.g);
      } else {
        // The tracked width that lands on `want` once the glyph scale is applied, against the tracked line so far.
        addSplit((L.avail - want) / (1 + glyph / 100) - (L.avail - after(t, w)), tier.T, tier.Wmax, tier.Wmin);
      }
    }
    // The levers round to 0.01: a move that could not land exactly may leave a hair; nothing is -0.
    t = t || 0;
    w = w || 0;
    // Rounding guard on the scaled line: take back word space first, then letter tracking.
    const scale = 1 + glyph / 100;
    if (gapWith(t, w, glyph) < floorGap - TOL && w > 0) w = Math.max(0, Math.floor((w - (floorGap - gapWith(t, w, glyph)) / (L.spaceUnit * scale)) * 100) / 100) || 0;
    if (gapWith(t, w, glyph) < floorGap - TOL && t > 0) t = Math.max(0, Math.floor((t - (floorGap - gapWith(t, w, glyph)) / (L.trackUnit * scale)) * 100) / 100);
  } else {
    ({ t, w } = splitLig(L.gap0 - want, T, Wm, Wn));
    // Rounding guard: take back word space first, then letter tracking.
    if (after(t, w) < floorGap - TOL && w > 0) w = Math.max(0, Math.floor((w - (floorGap - after(t, w)) / L.spaceUnit) * 100) / 100) || 0;
    if (after(t, w) < floorGap - TOL && t > 0) t = Math.max(0, Math.floor((t - (floorGap - after(t, w)) / L.trackUnit) * 100) / 100);
  }
  const gap = glyph === 0 ? after(t, w) : L.avail - (L.avail - after(t, w)) * (1 + glyph / 100);
  // Word spaces against their natural width: letter and word-space tracking both widen a space, glyph scaling scales
  // it (2026-12-03, spacing evenness).
  const spacing = L.natural > 0 ? (1 + ((t + w) * P.tracking.emSize) / 1000 / L.natural) * (1 + glyph / 100) - 1 : NaN;
  return { t, w, glyph, gap, spacing };
}

/** The visible limits of the levers (ADR-076): letters in 1/1000 em, word spaces as a share of their width, scale in %. */
const VISIBLE = { letters: 5, words: 0.1, glyph: 2 };

/**
 * What the levers of a precise line cost: the letter and word-space term, then the glyph term (added to a state's cost in
 * this order). Priced against the panel limits, as in 1.0.3, for the choice of a line's pull at Calm spacing (ADR-072,
 * `tiers` false) and whenever glyph scaling is off. In the break search with glyph scaling on (`tiers`, ADR-076) each
 * lever is priced against the limit practitioners call visible, whatever the panel allows, so the search prefers break
 * sets whose lines land with the gentle tiers and reserves scaling for paragraphs where no break set avoids it.
 */
function leverCosts(P: ResolvedParams, W: Weights, L: PreciseLine, t: number, w: number, glyph: number, tiers: boolean): [number, number] {
  if (tiers && L.glyphMax > 0) {
    const ws = L.natural > 0 ? (w * P.tracking.emSize) / 1000 / L.natural : 0;
    return [W.trackingPrecise * ((t / VISIBLE.letters) ** 2 + (ws / VISIBLE.words) ** 2), glyph !== 0 ? W.glyphScale * (glyph / VISIBLE.glyph) ** 2 : 0];
  }
  return [
    W.trackingPrecise * ((t / Math.max(1, P.tracking.max)) ** 2 + (w / Math.max(1, w < 0 ? P.tracking.wordSpaceMin : P.tracking.wordSpaceMax)) ** 2),
    glyph !== 0 ? W.glyphScale * (glyph / L.glyphMax) ** 2 : 0,
  ];
}

/**
 * What a precise fit costs the line on its own (ADR-072): the lever costs, the miss of its edge and the spacing, in the
 * search's own weights. Lines outside their lane are priced out. The same sum, term by term, goes into `evaluate`.
 */
function preciseCost(P: ResolvedParams, W: Weights, L: PreciseLine, f: PreciseFit, target: number, lo: number, hi: number): number {
  const [levers, scaling] = leverCosts(P, W, L, f.t, f.w, f.glyph, false);
  let cost = levers;
  if (f.glyph !== 0) cost += scaling;
  cost += W.edge * (Math.max(0, Math.abs(f.gap - target) - EDGE_TOL) / (0.4 * P.tracking.emSize));
  if (W.spacing > 0 && f.spacing === f.spacing) cost += W.spacing * (f.spacing / 0.1) ** 2;
  if (f.gap < lo - TOL || f.gap > hi + TOL) cost += 1e6;
  return cost;
}

/**
 * Where a pull of `k` (0…1) of the way from the natural gap to the target aims (ADR-072): a hair inside the lane, because
 * the levers round in 0.01 steps (glyph scale: 0.01 % of the line), which could leave a line aimed exactly at the lane's
 * edge a few hundredths of a point outside it. The full pull aims at the target itself, as before the slider existed.
 */
function pullWant(gap0: number, target: number, k: number, lo: number, hi: number, band: number, avail: number): number {
  if (k === 1) return target;
  const inset = Math.min(band / 4, 0.0002 * avail + 0.02);
  return Math.min(hi - inset, Math.max(lo + inset, gap0 - k * (gap0 - target)));
}

/** A line that starts with a dash (LineRules.dashStarts). */
const DASH_START = /^[–—]/;

/** One line from a start break to a candidate, for one role and line number: the part that does not depend on the state. */
interface LineEval {
  /** 'stop': no later candidate can fit; 'next': rejected whatever the state before it. */
  status: 'ok' | 'stop' | 'next';
  /** Soft mode: hopelessly short, skipped while skipping is allowed. */
  short: boolean;
  b: number;
  start: number;
  width: number;
  final: boolean;
  forced: boolean;
  exempt: boolean;
  gap: number;
  tracking: number;
  wordSpace: number;
  glyph: number;
  spacing: number;
  /** Cost terms added to the state's cost in this order, before the state-dependent rules. */
  pre: number[];
  /** Overfull cost added after the state-dependent band rules (0 = none). */
  post: number;
  singleWord: boolean;
  letters: number;
  startWord: string | undefined;
  /** Word key at the end, before checking for a hyphen at the break. */
  endWord: string | undefined;
  dashStart: boolean;
}

interface DPResult {
  node: Node;
  states: number;
}

function hyphenCost(P: ResolvedParams, quality: string): number {
  const w = P.weights;
  switch (quality) {
    case 'A':
      return w.hyphenA * P.widthFactor;
    case 'B':
      return w.hyphenB * P.widthFactor * P.widthFactor;
    case 'C':
      return w.hyphenC;
    default:
      return Infinity;
  }
}

/** Target gap (distance from the full measure) of a band line. */
export function targetGap(P: ResolvedParams, role: Role, startItem: number, scale = 1): number {
  // Precise Laufweite keeps long lines a safety distance from the measure (TrackingRules.safety).
  const lo = role === 'long' ? (P.tracking.enabled && P.tracking.mode === 'precise' ? P.tracking.safety : 0) : P.flatterzone * scale;
  if (P.variation === 0) return lo;
  // Variation never moves the target out of the line's band.
  return Math.min(lo + P.variation * P.band * scale * unitHash(P.variationSeed, startItem), Math.max(lo, P.band * scale - 1e-6));
}

/** Steps smaller than this do not count as a staircase (same as the checker). */
const STAIR_STEP = 0.5;

/** A reading pause before a break: the word before it ends with punctuation. */
function isPause(item: Item | undefined): boolean {
  return item?.type === 'box' && /[.,;:!?)\]»«"”“–—]$/.test(item.text ?? '');
}

/**
 * exact: every line ends at the next candidate (scores one given set of breaks, see scoreBreaks).
 * hyphenRule: Hyphens in a row is hard even when the rest is soft (ADR-077).
 * emergency: divisions under Forssman's emergency rule may be used (ADR-080).
 */
function runDP(M: ParagraphMetrics, P: ResolvedParams, startRole: Role, hard: boolean, allowTracking: boolean, exact = false, hyphenRule = false, emergency = true): DPResult | null {
  const precise = allowTracking && P.tracking.enabled && P.tracking.mode === 'precise';
  const functional = P.style === 'functional';
  // Functional style: Laufweite (letters and word spaces) rescues lines that would end outside the zone.
  const zoneTracking = functional && allowTracking && P.tracking.enabled;
  const { items, n, candidates } = M;
  const W = P.weights;
  const hyphenCap = W.hyphenBudget + 6;
  const pauseAt = new Int8Array(n + 1);
  const pauseBefore = (b: number): boolean => {
    if (pauseAt[b] === 0) pauseAt[b] = isPause(items[b - 1]) ? 1 : -1;
    return pauseAt[b] === 1;
  };
  // With per-line measures the line number decides a line's width, so it becomes part of the state.
  const byLine = P.lineMeasures !== undefined;
  // States by the index of the candidate they end at (2026-12-02: an array instead of a Map keyed by break).
  const nc = candidates.length;
  const buckets: (Map<number, Node> | undefined)[] = new Array(nc);
  let states = 0;
  // States are told apart by a number (about 40 % faster than a string key, 2026-11-19). A run of hyphenated lines
  // longer than the limit counts as limit + 1: every further hyphen costs the same, so merging those states is exact.
  const consecCap = P.maxConsecutiveHyphens + 1;
  const hyphenRadix = Math.ceil(hyphenCap) + 1;
  const consecRadix = consecCap + 1;
  // Functional style has no long and short lines: the role takes no part in the state (2026-12-06, ~40 % fewer states).
  const roleBit = (role: Role): number => (functional || role === 'long' ? 0 : 1);

  const add = (node: Node, ci: number): void => {
    const consec = Math.min(node.consec, consecCap);
    const hyphens = Math.min(node.hyphens, hyphenCap);
    const key = ((((byLine ? node.line + 1 : 0) * (n + 2) + node.a + 1) * 2 + roleBit(node.role)) * consecRadix + consec) * hyphenRadix + hyphens;
    let bucket = buckets[ci];
    if (!bucket) {
      bucket = new Map();
      buckets[ci] = bucket;
    }
    const old = bucket.get(key);
    if (!old || node.cost < old.cost) {
      if (!old) states++;
      bucket.set(key, node);
    }
  };

  /**
   * Line evaluations from the current start break, by role and line number, then by candidate: everything about a
   * line that does not depend on the state before it is worked out once and shared by every state at that break
   * (2026-12-02, about twice as fast with Laufweite). The cache is emptied when the search moves to the next break.
   */
  // Calm spacing ↔ Exact edges (ADR-072): below 1 every band line may take a part of the pull, and letter tracking
  // moves only once the word spaces are nearly used up (word spaces first, Hochuli's order).
  const calm = 1 - P.exactEdges;
  const pullLevels = calm > 0 && precise && !functional ? PULL_LEVELS : FULL_PULL;
  const letterCost = 1 + 7 * calm;
  let evalCache = new Map<number, LineEval[]>();

  /** Evaluate the line from break a to candidates[i] for a role and line number (no state-dependent rules). */
  const evaluate = (a: number, i: number, fromIdx: number, role: Role, lineNo: number): LineEval => {
    const b = candidates[i]!;
    const first = a < 0;
    const indent = first ? P.firstLineIndent : 0;
    const avail = lineMeasure(P, lineNo) - indent;
    const scale = lineScale(P, lineNo);
    const Z = P.flatterzone * scale;
    const band = P.band * scale;
    const g = M.geometry(a, b);
    const content = M.contentWidth(g.start, g.end);
    const final = b === n;
    const forced = !final && M.isForced(b);
    const exempt = final || forced;
    const e: LineEval = {
      status: 'ok',
      short: false,
      b,
      start: g.start,
      width: g.width,
      final,
      forced,
      exempt,
      gap: 0,
      tracking: 0,
      wordSpace: 0,
      glyph: 0,
      spacing: NaN,
      pre: [],
      post: 0,
      singleWord: false,
      letters: 0,
      startWord: undefined,
      endWord: undefined,
      dashStart: false,
    };
    // Width one unit of tracking adds to this line (1/1000 em per character).
    const trackUnit = allowTracking && !exempt ? (P.tracking.emSize / 1000) * M.trackedChars(g.start, g.end) : 0;
    // Width one unit of word-space tracking adds (precise mode only: 1/1000 em per space inside the line).
    const spaceUnit = (precise || zoneTracking) && !exempt && (P.tracking.wordSpaceMax > 0 || P.tracking.wordSpaceMin > 0) ? (P.tracking.emSize / 1000) * M.glueCount(g.start, g.end) : 0;
    const shrink = trackUnit * P.tracking.max + spaceUnit * P.tracking.wordSpaceMin;
    // Glyph scaling narrows the tracked line by up to this share (precise and functional Laufweite only).
    const glyphMax = (precise || zoneTracking) && !exempt ? P.tracking.glyphScaleMax : 0;
    const squeeze = glyphMax / 100;
    // Tracked, the line also takes on the width of its broken-up ligatures.
    const ligExtra = trackUnit > 0 ? M.trackedExtra(g.start, g.end) : 0;
    // Without a measured limit every tracking breaks ligatures (ADR-014); with one, only tracking from the limit up.
    const legacyLig = P.tracking.ligatureBreak === undefined;
    const lig = (t: number) => (ligaturesBreak(P, t) ? ligExtra : 0);
    /**
     * Letter tracking (up to T) and word-space tracking that move the line end from `gap` to `want`. Tracking past the
     * ligature limit breaks ligatures (the line grows by ligExtra); a split that would just cross the limit stays below it.
     */
    const fitSplit = (from: number, want: number, T: number): { t: number; w: number } => {
      const Wm = P.tracking.wordSpaceMax;
      const Wn = P.tracking.wordSpaceMin;
      if (legacyLig) {
        let { t, w } = splitAdjustment(from - ligExtra - want, trackUnit, T, spaceUnit, Wm, Wn);
        if (t === 0) w = splitAdjustment(from - want, 0, 0, spaceUnit, Wm, Wn).w;
        return { t, w };
      }
      let r = splitAdjustment(from - want, trackUnit, T, spaceUnit, Wm, Wn);
      if (ligExtra > 0 && ligaturesBreak(P, r.t)) {
        const broken = splitAdjustment(from - ligExtra - want, trackUnit, T, spaceUnit, Wm, Wn);
        r = ligaturesBreak(P, broken.t) ? broken : splitAdjustment(from - want, trackUnit, Math.max(0, Math.min(T, P.tracking.ligatureBreak! - 0.01)), spaceUnit, Wm, Wn);
      }
      return r;
    };
    let overfull = 0;
    // Too wide even with the most tracking. Tracking also breaks ligatures, which widens the line (ligExtra): a line
    // that only fits by tracking must fit with that too (2026-11-26: soft mode priced such lines as band misses).
    // Narrowing (negative tracking) keeps ligatures once their limit is known.
    const shrinkLig = shrink > 0 && (legacyLig || ligaturesBreak(P, -P.tracking.max)) ? ligExtra : 0;
    const tooWide = (w: number) => w > avail + TOL && (w + shrinkLig - shrink) * (1 - squeeze) > avail + TOL;
    if (tooWide(content) || tooWide(g.width)) {
      // Too wide. Soft mode may keep the shortest possible line when nothing fits.
      if (hard || i !== fromIdx) {
        e.status = tooWide(content) ? 'stop' : 'next';
        return e;
      }
      overfull = g.width - avail;
    }

    let gap = avail - g.width;
    // Cost terms, added to the state's cost in this order (the order keeps sums bit-identical to adding them inline).
    let pre: number[] = [];
    if (overfull > 0) pre.push(SOFT_COST.overfull * (1 + overfull));
    let tracking = 0;
    let wordSpace = 0;
    let glyph = 0;

    if (!exempt && functional) {
      // Functional Flattersatz: every line ends inside the Flatterzone, in no fixed order.
      const lo = 0;
      const hi = Z;
      let dist = gap < lo ? lo - gap : gap > hi ? gap - hi : 0;
      if (dist > TOL && (trackUnit > 0 || spaceUnit > 0)) {
        // The least letter tracking and word-space change that brings the line just inside the zone.
        const inset = Math.min(1, Z * 0.1);
        const want = gap > hi ? hi - inset : lo + Math.min(Z / 2, Math.max(inset, P.tracking.safety));
        const T = trackUnit > 0 ? P.tracking.max : 0;
        const { t, w } = fitSplit(gap, want, T);
        if (t !== 0 || w !== 0) {
          tracking = t;
          wordSpace = w;
          gap = gap - lig(t) - t * trackUnit - w * spaceUnit;
          dist = gap < lo ? lo - gap : gap > hi ? gap - hi : 0;
          if (overfull > 0 && gap >= -TOL) overfull = 0;
          pre = [
            W.trackingBase / 4,
            W.trackingPrecise * ((t / Math.max(1, P.tracking.max)) ** 2 + (w / Math.max(1, w < 0 ? P.tracking.wordSpaceMin : P.tracking.wordSpaceMax)) ** 2),
            overfull > 0 ? SOFT_COST.overfull * (1 + overfull) : 0,
          ];
        }
        // Still outside the zone: glyph scaling takes the rest.
        if (dist > GLYPH_MIN_MISS && glyphMax > 0) {
          const gs = glyphFit(avail - gap, avail, want, glyphMax);
          if (gs !== 0) {
            if (tracking === 0 && wordSpace === 0) pre.push(W.trackingBase / 4);
            glyph = gs;
            gap = avail - (avail - gap) * (1 + gs / 100);
            dist = gap < lo ? lo - gap : gap > hi ? gap - hi : 0;
            if (overfull > 0 && gap >= -TOL) {
              pre.push(-(SOFT_COST.overfull * (1 + overfull)));
              overfull = 0;
            }
            pre.push(W.glyphScale * (gs / glyphMax) ** 2);
          }
        }
      }
      if (dist > TOL) {
        if (hard) {
          e.status = 'next';
          return e;
        }
        if (gap > hi + Z) e.short = true;
        pre.push(SOFT_COST.band + SOFT_COST.bandSlope * (dist / Math.max(Z, 1e-6)) ** 2);
      }
      // Fuller lines read more evenly; a gentle pull towards the measure.
      pre.push(W.centring * (gap / Math.max(Z, 1e-6)) ** 2);
    } else if (!exempt) {
      const lo = role === 'long' ? 0 : Z;
      const hi = lo + band;
      let dist = gap < lo ? lo - gap : gap > hi ? gap - hi : 0;
      if (precise && (trackUnit > 0 || spaceUnit > 0)) {
        // Precise Laufweite: track letters and word spaces so the line end lands on its target, within
        // their maxima, never closer to the measure than the safety distance (unless the untracked line
        // already is). Letter tracking also breaks up ligatures (ligExtra). With Calm spacing (ADR-072) the
        // line may instead take a part of the pull, none to all of the way: the cheapest by its own miss,
        // spacing and lever costs. At Exact edges only the full pull is tried, so the result is 1.0.0's.
        const target = targetGap(P, role, g.start, scale);
        const spaces = M.glueCount(g.start, g.end);
        const L: PreciseLine = {
          avail,
          gap0: gap,
          trackUnit,
          spaceUnit,
          ligExtra,
          glyphMax,
          letterCost,
          natural: spaces > 0 ? M.glueWidth(g.start, g.end) / spaces : 0,
        };
        let f = fitPrecise(P, L, target);
        if (pullLevels.length > 1) {
          let bestCost = preciseCost(P, W, L, f, target, lo, hi);
          for (let k = 0; k < pullLevels.length - 1; k++) {
            const candidate = fitPrecise(P, L, pullWant(gap, target, pullLevels[k]!, lo, hi, band, avail));
            const cost = preciseCost(P, W, L, candidate, target, lo, hi);
            if (cost < bestCost) {
              bestCost = cost;
              f = candidate;
            }
          }
        }
        tracking = f.t;
        wordSpace = f.w;
        glyph = f.glyph;
        gap = f.gap;
        dist = gap < lo ? lo - gap : gap > hi ? gap - hi : 0;
        if (overfull > 0 && gap >= -TOL) overfull = 0;
        const [levers, scaling] = leverCosts(P, W, L, f.t, f.w, glyph, true);
        pre = [levers, scaling, overfull > 0 ? SOFT_COST.overfull * (1 + overfull) : 0];
      } else if (dist > TOL && trackUnit > 0 && !legacyLig) {
        // Tracking rescue with a known ligature limit: whole values below the limit keep the ligatures; from the limit
        // on they break (the line grows by ligExtra). Values that keep them are tried first.
        const range = (from: number, a: number, b: number): [number, number] => [
          Math.max(a, Math.ceil((from - hi) / trackUnit - 1e-9)),
          Math.min(b, Math.floor((from - lo) / trackUnit + 1e-9)),
        ];
        const pick = ([tMin, tMax]: [number, number]): number =>
          tMin > tMax ? 0 : tMin > 0 ? tMin : tMax < 0 ? tMax : tMin <= 1 && 1 <= tMax ? 1 : tMin <= -1 && -1 <= tMax ? -1 : 0;
        const limit = Math.ceil(P.tracking.ligatureBreak! - 1e-9);
        const keepMax = ligExtra > 0 && Number.isFinite(limit) ? Math.min(P.tracking.max, limit - 1) : P.tracking.max;
        let from = gap;
        let pickT = pick(range(gap, -P.tracking.max, keepMax));
        if (pickT === 0 && ligExtra > 0 && Number.isFinite(limit) && limit <= P.tracking.max) {
          from = gap - ligExtra;
          pickT = pick(range(from, Math.max(-P.tracking.max, limit), P.tracking.max));
        }
        if (pickT !== 0) {
          tracking = pickT;
          gap = from - tracking * trackUnit;
          dist = 0;
          overfull = 0;
          pre = [W.trackingBase, W.trackingSlope * (tracking / Math.max(1, P.tracking.max)) ** 2];
        }
      } else if (dist > TOL && trackUnit > 0) {
        // Tracking rescue: the smallest whole value that brings the line into its band.
        const gapT = gap - ligExtra;
        const tMin = Math.max(-P.tracking.max, Math.ceil((gapT - hi) / trackUnit - 1e-9));
        const tMax = Math.min(P.tracking.max, Math.floor((gapT - lo) / trackUnit + 1e-9));
        // 0 is in range when broken ligatures alone would bring the line into its band, but ligatures only break
        // under tracking: then the smallest non-zero value that still fits.
        const pickT = tMin > 0 ? tMin : tMax < 0 ? tMax : tMin <= 1 && 1 <= tMax ? 1 : tMin <= -1 && -1 <= tMax ? -1 : 0;
        if (tMin <= tMax && pickT !== 0) {
          tracking = pickT;
          gap = gapT - tracking * trackUnit;
          dist = 0;
          overfull = 0;
          pre = [W.trackingBase, W.trackingSlope * (tracking / Math.max(1, P.tracking.max)) ** 2];
        }
      }
      if (dist > TOL) {
        if (hard) {
          e.status = 'next';
          return e;
        }
        // A line far shorter than any band is only worth keeping when nothing longer fits.
        if (gap > hi + Z) e.short = true;
        pre.push(SOFT_COST.band + SOFT_COST.bandSlope * (dist / band) ** 2);
      }
      const target = targetGap(P, role, g.start, scale);
      // Precise: a line that cannot reach its edge costs by how far it stays off, per 0.4 em (ADR-043; 1 pt at 11 pt
      // costs about a B hyphen in German), so the search prefers breaks whose lines all land (2026-12-02: relative to
      // the band, a 12 pt miss in a 19 pt band cost less than one hyphen).
      pre.push(precise ? W.edge * (Math.max(0, Math.abs(gap - target) - EDGE_TOL) / (0.4 * P.tracking.emSize)) : W.centring * ((gap - target) / band) ** 2);
    }

    // Whatever the tracking did, a line that still ends past the measure is overfull: never in strict, the highest
    // soft cost otherwise (2026-11-26). Added after the state-dependent rules (contrast), as before.
    if (!exempt && gap < -TOL && overfull <= 0) {
      if (hard) {
        // Strict rejected it after the contrast rule before; the outcome ('next') is the same.
        e.status = 'next';
        return e;
      }
      e.post = SOFT_COST.overfull * (1 + -gap);
    }

    e.gap = gap;
    e.tracking = tracking;
    e.wordSpace = wordSpace;
    e.glyph = glyph;
    if (!exempt && (precise || zoneTracking)) {
      // Word spaces against their natural width: letter and word-space tracking both widen a space, glyph scaling
      // scales it (2026-12-03, spacing evenness).
      const spaces = M.glueCount(g.start, g.end);
      const natural = spaces > 0 ? M.glueWidth(g.start, g.end) / spaces : 0;
      if (natural > 0) {
        e.spacing = (1 + ((tracking + wordSpace) * P.tracking.emSize) / 1000 / natural) * (1 + glyph / 100) - 1;
        if (W.spacing > 0) pre.push(W.spacing * (e.spacing / 0.1) ** 2);
      }
    }
    e.pre = pre;
    if (final && !first) {
      e.singleWord = M.glueCount(g.start, g.end) === 0;
      e.letters = M.letters(g.start, g.end);
    }
    // Words at the start and end, for the same-word rules between neighbouring lines.
    const firstBox = items[g.start];
    const lastBox = items[g.end - 1];
    e.startWord = firstBox?.type === 'box' && firstBox.wordStart ? firstBox.wordKey : undefined;
    e.endWord = lastBox?.type === 'box' && lastBox.wordEnd ? lastBox.wordKey : undefined;
    // A dash at the start of a line belongs at the end of the line before.
    e.dashStart = !first && W.dashStart > 0 && firstBox?.type === 'box' && DASH_START.test(firstBox.text ?? '');
    return e;
  };

  const extend = (node: Node, fromIdx: number): void => {
    const a = node.b;
    const first = a < 0;
    const lineNo = node.line + 1;
    const scale = lineScale(P, lineNo);
    const Z = P.flatterzone * scale;
    const band = P.band * scale;
    const contrast = P.contrast * scale;
    const role = opposite(node.role);
    const cacheKey = (byLine ? lineNo * 2 : 0) + roleBit(role);
    let cache = evalCache.get(cacheKey);
    if (!cache) {
      cache = [];
      evalCache.set(cacheKey, cache);
    }
    const lines = cache;

    /**
     * Add the line from a to candidates[i] as a state after this node.
     * stop: no later candidate can fit. next: try the next candidate.
     * short: skipped as hopelessly short (Soft mode only); added: a state was added.
     */
    const consider = (i: number, allowSkip: boolean): 'stop' | 'next' | 'short' | 'added' => {
      let e = lines[i];
      if (!e) lines[i] = e = evaluate(a, i, fromIdx, role, lineNo);
      if (e.status !== 'ok') return e.status;
      if (allowSkip && e.short) return 'short';
      const { b, final, forced, exempt, gap } = e;
      let cost = node.cost;
      const pre = e.pre;
      for (let k = 0; k < pre.length; k++) cost += pre[k]!;
      // Neighbouring lines with word spaces of different width make an uneven texture (2026-12-03).
      if (W.spacingJump > 0 && !exempt && !node.exempt && e.spacing === e.spacing && node.spacing === node.spacing) cost += W.spacingJump * ((e.spacing - node.spacing) / 0.1) ** 2;
      // Neighbouring lines scaled by different amounts differ in their grey (ADR-075): 2 % of scale weighs like 10 % of spacing.
      if (W.spacingJump > 0 && !exempt && !node.exempt && e.glyph !== node.glyph) cost += W.spacingJump * ((e.glyph - node.glyph) / 2) ** 2;

      if (!exempt && functional) {
        if (!node.exempt) {
          // The edge should flutter: neighbours closer than the band cost a little.
          const diff = Math.abs(gap - node.gap);
          if (band > 0 && diff < band) cost += W.flutter * ((band - diff) / band) ** 2;
          // Three lines in a row getting longer or shorter make a staircase.
          const pp = node.prev;
          if (pp && !pp.exempt && !pp.virtual) {
            const d1 = node.gap - pp.gap;
            const d2 = gap - node.gap;
            if ((d1 > STAIR_STEP && d2 > STAIR_STEP) || (d1 < -STAIR_STEP && d2 < -STAIR_STEP)) cost += W.staircase;
          }
        }
      } else if (!exempt && !node.exempt) {
        // Short gap minus long gap: how much shorter the short neighbour is.
        const diff = role === 'short' ? gap - node.gap : node.gap - gap;
        if (diff < contrast - TOL) {
          if (hard) return 'next';
          cost += SOFT_COST.contrast + SOFT_COST.bandSlope * ((contrast - diff) / band) ** 2;
        }
      }
      if (e.post !== 0) cost += e.post;

      // Cost of the break itself.
      let consec = 0;
      let hyphens = node.hyphens;
      let flagged = false;
      if (!final && !forced) {
        const it = items[b]!;
        if (it.type === 'glue') {
          cost += (it.breakCost ?? 0) * W.sense;
          // Functional style: breaks belong at reading pauses, after punctuation (judged once per item).
          if (functional && !pauseBefore(b)) cost += W.pauseless;
        } else if (it.type === 'penalty') {
          if (it.emergency) {
            if (!emergency) return 'next';
            cost += SOFT_COST.emergency;
          }
          cost += it.cost ?? 0;
          if (it.flagged) {
            flagged = true;
            consec = node.consec + 1;
            if (consec > P.maxConsecutiveHyphens) {
              if (hard || hyphenRule) return 'next';
              cost += SOFT_COST.consecutiveHyphens;
            }
          }
          if (it.quality) {
            cost += hyphenCost(P, it.quality);
            hyphens = node.hyphens + 1;
            const over = hyphens - W.hyphenBudget;
            if (over > 0) cost += W.overBudget * (2 * over - 1);
          }
        }
      }

      if (final && !first) {
        if (node.flagged) cost += W.penultimateHyphen;
        const singleWord = e.singleWord;
        if (singleWord && P.lastLine.forbidStub && node.flagged) {
          if (hard) return 'next';
          cost += SOFT_COST.lastLineRule;
        }
        const letters = e.letters;
        // A last line right after a forced line break cannot be longer: the rule cannot apply there (2026-11-26: it
        // pushed the whole paragraph into soft mode).
        if (singleWord && letters > 0 && letters < P.lastLine.minLetters && !(a >= 0 && M.isForced(a))) {
          if (hard) return 'next';
          cost += SOFT_COST.lastLineRule;
        }
        if (!functional && P.lastLine.shortAfterLong && !node.exempt && node.role === 'long' && gap < Z - TOL) {
          cost += W.lastLineTooLong * (1 + ((Z - gap) / band) ** 2);
        }
        if (P.lastLine.minWidth > 0 && e.width < P.lastLine.minWidth) cost += W.lastLineTooShort;
      }

      // Same word at the start or end of neighbouring lines.
      const startWord = e.startWord;
      const endWord = flagged ? undefined : e.endWord;
      let startRun = 1;
      if (!node.virtual && startWord !== undefined && startWord === node.startWord) {
        startRun = node.startRun + 1;
        cost += W.sameStart * (startRun >= 3 ? 10 : 1);
      }
      if (!node.virtual && endWord !== undefined && endWord === node.endWord) cost += W.sameEnd;
      if (e.dashStart) cost += W.dashStart;

      add(
        {
          cost,
          prev: node,
          a,
          b,
          role,
          exempt,
          virtual: false,
          gap,
          consec,
          hyphens,
          flagged,
          startWord,
          endWord,
          startRun,
          tracking: e.tracking,
          wordSpace: e.wordSpace,
          glyph: e.glyph,
          spacing: e.spacing,
          line: lineNo,
        },
        i,
      );

      return forced ? 'stop' : 'added';
    };

    let pendingShort = -1;
    for (let i = fromIdx; i < nc; i++) {
      const r = consider(i, !hard && !exact);
      if (exact) break;
      const forcedHere = M.isForced(candidates[i]!);
      if (r === 'short') pendingShort = i;
      // A forced line that fails (too wide) keeps the pending short line: it may be the only way on (audit 2026-12-03).
      else if (r === 'added') pendingShort = -1;
      // Never run past a forced break: the line must end there.
      if (r === 'stop' || forcedHere) break;
    }
    // Nothing longer than the skipped short line could be set: keep it after all.
    if (pendingShort >= 0) consider(pendingShort, false);
  };

  const start: Node = {
    cost: 0,
    prev: null,
    a: -2,
    b: -1,
    role: opposite(startRole),
    exempt: true,
    virtual: true,
    gap: 0,
    consec: 0,
    hyphens: 0,
    flagged: false,
    startWord: undefined,
    endWord: undefined,
    startRun: 0,
    tracking: 0,
    wordSpace: 0,
    glyph: 0,
    spacing: NaN,
    line: -1,
  };
  extend(start, 0);
  for (let ci = 0; ci < nc - 1; ci++) {
    const bucket = buckets[ci];
    if (!bucket) continue;
    evalCache = new Map();
    let nodes = [...bucket.values()];
    if (!hard && nodes.length > P.softBeam) {
      // Soft mode explores far more lines; keep only the cheapest states per break.
      nodes.sort((x, y) => x.cost - y.cost);
      nodes = nodes.slice(0, P.softBeam);
    }
    for (const node of nodes) extend(node, ci + 1);
    buckets[ci] = undefined;
  }
  const finals = buckets[nc - 1];
  if (!finals || finals.size === 0) return null;
  let best: Node | null = null;
  for (const node of finals.values()) if (!best || node.cost < best.cost) best = node;
  return best ? { node: best, states } : null;
}

interface LineSpec {
  a: number;
  b: number;
  role: Role;
  /** Tracking in 1/1000 em (0 = none). */
  tracking: number;
  /** Tracking per word space inside the line, in 1/1000 em (0 = none). */
  wordSpace: number;
  /** Glyph scale change in percent (0 = none). */
  glyph: number;
}

function buildLines(M: ParagraphMetrics, P: ResolvedParams, specs: readonly LineSpec[]): PlannedLine[] {
  return specs.map((spec, index) => {
    const g0 = M.geometry(spec.a, spec.b);
    const trackWidth =
      (spec.tracking
        ? (spec.tracking * P.tracking.emSize * M.trackedChars(g0.start, g0.end)) / 1000 + (ligaturesBreak(P, spec.tracking) ? M.trackedExtra(g0.start, g0.end) : 0)
        : 0) + (spec.wordSpace ? (spec.wordSpace * P.tracking.emSize * M.glueCount(g0.start, g0.end)) / 1000 : 0);
    // Glyph scaling stretches the whole tracked line (i54-glyph-scale).
    const k = 1 + spec.glyph / 100;
    const g = { ...g0, width: (g0.width + trackWidth) * k, ink: (g0.ink + trackWidth) * k };
    const first = spec.a < 0;
    const indent = first ? P.firstLineIndent : 0;
    const available = lineMeasure(P, index) - indent;
    const scale = lineScale(P, index);
    const final = spec.b === M.n;
    const kind = final ? 'last' : M.isForced(spec.b) ? 'forced' : 'band';
    const pen = final ? undefined : M.penaltyAt(spec.b);
    const endsWithHyphen = pen?.flagged === true;
    // Functional style: the target is the zone itself, so a line inside it has no miss.
    const gap0 = available - g.width;
    const targetWidth =
      kind !== 'band'
        ? g.width
        : P.style === 'functional'
          ? available - Math.min(Math.max(gap0, 0), P.flatterzone * scale)
          : available - targetGap(P, spec.role, g.start, scale);
    const line: PlannedLine = {
      index,
      role: spec.role,
      kind,
      breakAt: spec.b,
      startItem: g.start,
      endItem: g.end,
      endsWithHyphen,
      indent,
      available,
      width: g.width,
      inkWidth: g.ink,
      gap: available - g.width,
      targetWidth,
      tracking: spec.tracking,
      wordSpace: spec.wordSpace,
      glyphScale: spec.glyph,
      text: M.text(g.start, g.end, spec.b),
    };
    if (pen?.quality) line.hyphenClass = pen.quality;
    return line;
  });
}

/**
 * Calm spacing ↔ Exact edges (ADR-072): the smoothing pass over the chosen lines. The search picks each band line's pull
 * by the line's own costs; this pass may move a line to another of the pull levels when that makes the whole sequence
 * cheaper with the jumps between neighbours counted (`Weights.spacingJump`, the search's own weight), always inside the
 * lane. The search's own fit is among the options, so a sequence is never made dearer than the search left it. Exempt
 * lines reset the neighbour link, as the search does. Not run at Exact edges (one level).
 */
function smoothPulls(M: ParagraphMetrics, P: ResolvedParams, specs: readonly LineSpec[]): LineSpec[] {
  const W = P.weights;
  const letterCost = 1 + 7 * (1 - P.exactEdges);
  interface Option { f: PreciseFit; cost: number }
  const options: (Option[] | null)[] = specs.map((spec, index) => {
    const final = spec.b === M.n;
    if (final || M.isForced(spec.b)) return null;
    const g = M.geometry(spec.a, spec.b);
    const first = spec.a < 0;
    const avail = lineMeasure(P, index) - (first ? P.firstLineIndent : 0);
    const scale = lineScale(P, index);
    const Z = P.flatterzone * scale;
    const band = P.band * scale;
    const lo = spec.role === 'long' ? 0 : Z;
    const hi = lo + band;
    const target = targetGap(P, spec.role, g.start, scale);
    const em = P.tracking.emSize;
    const trackUnit = (em / 1000) * M.trackedChars(g.start, g.end);
    const spaceUnit = P.tracking.wordSpaceMax > 0 || P.tracking.wordSpaceMin > 0 ? (em / 1000) * M.glueCount(g.start, g.end) : 0;
    const spaces = M.glueCount(g.start, g.end);
    // A line no lever can move keeps its fit, but stays in the chain: its neighbours must keep their contrast to it.
    if (trackUnit === 0 && spaceUnit === 0) {
      const width = g.width * (1 + spec.glyph / 100);
      return [{ f: { t: spec.tracking, w: spec.wordSpace, glyph: spec.glyph, gap: avail - width, spacing: NaN }, cost: 0 }];
    }
    const L: PreciseLine = {
      avail,
      gap0: avail - g.width,
      trackUnit,
      spaceUnit,
      ligExtra: trackUnit > 0 ? M.trackedExtra(g.start, g.end) : 0,
      glyphMax: P.tracking.glyphScaleMax,
      letterCost,
      natural: spaces > 0 ? M.glueWidth(g.start, g.end) / spaces : 0,
    };
    const opts = PULL_LEVELS.map((k) => {
      const f = fitPrecise(P, L, pullWant(L.gap0, target, k, lo, hi, band, avail));
      return { f, cost: preciseCost(P, W, L, f, target, lo, hi) };
    });
    // The search's own fit, recomputed the same way, so that it is among the options whichever level produced it.
    const own = opts.find((o) => o.f.t === spec.tracking && o.f.w === spec.wordSpace && o.f.glyph === spec.glyph);
    if (!own) {
      const width = (g.width + (spec.tracking ? spec.tracking * trackUnit + (ligaturesBreak(P, spec.tracking) ? L.ligExtra : 0) : 0) + spec.wordSpace * spaceUnit) * (1 + spec.glyph / 100);
      const f: PreciseFit = { t: spec.tracking, w: spec.wordSpace, glyph: spec.glyph, gap: avail - width, spacing: L.natural > 0 ? (1 + ((spec.tracking + spec.wordSpace) * em) / 1000 / L.natural) * (1 + spec.glyph / 100) - 1 : NaN };
      opts.push({ f, cost: preciseCost(P, W, L, f, target, lo, hi) });
    }
    return opts;
  });
  // Cheapest sequence (Viterbi) with the search's jump cost between neighbouring band lines.
  const n = specs.length;
  const contrasts = specs.map((_, index) => P.contrast * lineScale(P, index));
  const best: number[][] = [];
  const from: number[][] = [];
  let prevIdx = -1;
  for (let i = 0; i < n; i++) {
    const opts = options[i];
    best.push([]);
    from.push([]);
    if (!opts) {
      prevIdx = -1;
      continue;
    }
    const prev = prevIdx >= 0 ? options[prevIdx]! : null;
    for (let k = 0; k < opts.length; k++) {
      const o = opts[k]!;
      if (!prev) {
        best[i]![k] = o.cost;
        from[i]![k] = -1;
        continue;
      }
      let bk = 0;
      let bc = Infinity;
      for (let j = 0; j < prev.length; j++) {
        const a = o.f.spacing;
        const b = prev[j]!.f.spacing;
        let jump = W.spacingJump > 0 && a === a && b === b ? W.spacingJump * ((a - b) / 0.1) ** 2 : 0;
        if (W.spacingJump > 0 && o.f.glyph !== prev[j]!.f.glyph) jump += W.spacingJump * ((o.f.glyph - prev[j]!.f.glyph) / 2) ** 2;
        // The long/short contrast between neighbours holds as in the search (audit 2026-12-09): the search's own fits
        // keep it, so in Strict mode a sequence that breaks it is never the cheapest.
        const diff = specs[i]!.role === 'short' ? o.f.gap - prev[j]!.f.gap : prev[j]!.f.gap - o.f.gap;
        if (diff < contrasts[i]! - TOL) jump += SOFT_COST.contrast;
        const cost = best[prevIdx]![j]! + jump;
        if (cost < bc) {
          bc = cost;
          bk = j;
        }
      }
      best[i]![k] = bc + o.cost;
      from[i]![k] = bk;
    }
    prevIdx = i;
  }
  const pick: number[] = new Array(n).fill(-1);
  // Walk back through each chain of band lines (chains end at exempt lines).
  let i = n - 1;
  while (i >= 0) {
    if (!options[i]) {
      i--;
      continue;
    }
    let k = best[i]!.indexOf(Math.min(...best[i]!));
    while (i >= 0 && options[i]) {
      pick[i] = k;
      k = from[i]![k]!;
      i--;
    }
  }
  return specs.map((spec, idx) => {
    const opts = options[idx];
    if (!opts) return spec;
    const o = opts[pick[idx]!]!;
    return { ...spec, tracking: o.f.t, wordSpace: o.f.w, glyph: o.f.glyph };
  });
}

function specsFromNode(last: Node): LineSpec[] {
  const chain: LineSpec[] = [];
  for (let node: Node | null = last; node && !node.virtual; node = node.prev) {
    chain.push({ a: node.a, b: node.b, role: node.role, tracking: node.tracking, wordSpace: node.wordSpace, glyph: node.glyph });
  }
  return chain.reverse();
}

export interface Evaluation {
  lines: PlannedLine[];
  violations: ReturnType<typeof checkPlan>;
  feasible: boolean;
}

/**
 * Evaluate given break positions, for example the line ends InDesign actually
 * composed (plan §6.2 read back). `breaks` lists the break position of every
 * line except the last; the paragraph end is added automatically.
 */
export function evaluateBreaks(
  items: readonly Item[],
  settings: FlatterSettings,
  breaks: readonly number[],
  startRole: Role = 'long',
  /** Tracking per line in 1/1000 em, as applied in the document. */
  tracking: readonly number[] = [],
  /** Word-space tracking per line in 1/1000 em, as applied in the document. */
  wordSpace: readonly number[] = [],
  /** Glyph scale change per line in percent, as applied in the document. */
  glyph: readonly number[] = [],
): Evaluation {
  const P = resolveParams(settings, items);
  const M = new ParagraphMetrics(items, P);
  const ends = [...breaks.filter((b) => b >= 0 && b < M.n), M.n];
  const specs: LineSpec[] = [];
  let a = -1;
  let role = startRole;
  for (const b of ends) {
    if (b <= a) throw new RangeError(`breaks must be strictly ascending, got ${b} after ${a}`);
    specs.push({ a, b, role, tracking: tracking[specs.length] ?? 0, wordSpace: wordSpace[specs.length] ?? 0, glyph: glyph[specs.length] ?? 0 });
    a = b;
    role = opposite(role);
  }
  const lines = buildLines(M, P, specs);
  const violations = checkPlan(lines, items, P);
  return { lines, violations, feasible: !violations.some((v) => v.severity === 'error') };
}

export interface ScoredBreaks extends Evaluation {
  /** The solver's cost for these lines (soft costs: rule breaks are priced, not excluded). */
  cost: number;
}

/**
 * Score one given set of breaks with the solver's own costs: the dynamic program runs with only these breaks,
 * each line ending at the next one. Rank variants by rule breaks first, then cost, as the solver does (strict
 * before soft). Used by the playground to show the variants Flatter weighs. Returns null for no content.
 */
export function scoreBreaks(
  items: readonly Item[],
  settings: FlatterSettings,
  breaks: readonly number[],
  startRole: Role = 'long',
  /** Let lines take Laufweite (as the solver does in precise mode). */
  tracking = false,
): ScoredBreaks | null {
  const P = resolveParams(settings, items);
  const M = new ParagraphMetrics(items, P, breaks);
  const res = runDP(M, P, startRole, false, tracking && P.tracking.enabled, true);
  if (!res) return null;
  const lines = buildLines(M, P, specsFromNode(res.node));
  const violations = checkPlan(lines, items, P);
  return { lines, violations, feasible: !violations.some((v) => v.severity === 'error'), cost: res.node.cost };
}

/** Solve one paragraph. Never throws for difficult text: it reports violations instead. */
export function solveParagraph(items: readonly Item[], settings: FlatterSettings): Plan {
  const P = resolveParams(settings, items);
  const M = new ParagraphMetrics(items, P);
  if (!items.some((it) => it.type === 'box')) {
    const startRole = P.startRole ?? (P.phase === 'short' ? 'short' : 'long');
    return {
      lines: [],
      violations: [],
      cost: 0,
      feasible: true,
      solvedAs: P.mode,
      startRole,
      phaseFlipped: false,
      params: P,
      stats: { ...planStats([]), states: 0 },
    };
  }
  // The functional style has no roles: one start is enough.
  const requested: Role[] = P.style === 'functional'
    ? ['long']
    : P.startRole
      ? [P.startRole]
      : P.phase === 'auto'
        ? ['long', 'short']
        : [P.phase];

  // Forssman's emergency rule (ADR-080): divisions one letter short of the minimum wait until the strict rhythm cannot
  // be kept without them, in either phase.
  const hasEmergency = items.some((it) => it.type === 'penalty' && it.emergency === true);
  let emergency = !hasEmergency;
  const pick = (roles: Role[], hard: boolean, tracking: boolean, hyphenRule = false): { res: DPResult; role: Role } | null => {
    let best: { res: DPResult; role: Role } | null = null;
    for (const role of roles) {
      const res = runDP(M, P, role, hard, tracking, false, hyphenRule, emergency);
      if (res && (!best || res.node.cost < best.res.node.cost)) best = { res, role };
    }
    return best;
  };

  // Fallback order (plan §4.3, ADR-010): strict; strict with tracking; strict in the other
  // phase (then with tracking); soft. Tracking is a rescue, so it is never used when a
  // strict setting exists without it, and the designer's phase wins over an untracked flip.
  const track = P.tracking.enabled;
  // Precise Laufweite tracks every line from the start; the rescue only after strict fails without it.
  // Functional style: Laufweite only rescues lines outside the zone, so it may be offered from the start.
  const precise = track && (P.tracking.mode === 'precise' || P.style === 'functional');
  let solvedAs: 'strict' | 'soft' = 'strict';
  let phaseFlipped = false;
  let found: { res: DPResult; role: Role } | null = null;
  if (P.mode === 'strict') {
    const strict = (): void => {
      found = precise ? pick(requested, true, true) : (pick(requested, true, false) ?? (track ? pick(requested, true, true) : null));
      if (!found && requested.length === 1 && P.style !== 'functional') {
        // Plan §4.3 step 1: try the other phase.
        const other = [opposite(requested[0]!)];
        found = precise ? pick(other, true, true) : (pick(other, true, false) ?? (track ? pick(other, true, true) : null));
        phaseFlipped = found !== null;
      }
    };
    strict();
    if (!found && !emergency) {
      emergency = true;
      strict();
    }
  }
  if (!found) {
    solvedAs = 'soft';
    emergency = true;
    // Soft mode gives way on bands, contrast and the last line, but keeps Hyphens in a row (ADR-077); only a paragraph
    // that cannot be set without breaking it (a run of hyphenated words that do not fit) lets it go as a cost.
    found = pick(requested, false, track, true) ?? pick(requested, false, track);
  }
  if (!found) throw new Error('solver found no path; this is a bug (soft mode always has one)');

  let specs = specsFromNode(found.res.node);
  // Calm spacing ↔ Exact edges (ADR-072): aesthetic precise Laufweite only; at 1 the plan is the search's own.
  if (P.exactEdges < 1 && precise && P.style !== 'functional') specs = smoothPulls(M, P, specs);
  const lines = buildLines(M, P, specs);
  const violations = checkPlan(lines, items, P);
  if (phaseFlipped) {
    violations.unshift({
      kind: 'phase-flipped',
      severity: 'info',
      line: -1,
      message: `Starting ${requested[0]} is impossible here; the paragraph starts ${found.role} instead.`,
    });
  }
  return {
    lines,
    violations,
    cost: found.res.node.cost,
    feasible: !violations.some((v) => v.severity === 'error'),
    solvedAs,
    startRole: found.role,
    phaseFlipped,
    params: P,
    stats: { ...planStats(lines), states: found.res.states },
  };
}

export interface StorySettings extends FlatterSettings {
  /** Continue the long/short rhythm across paragraph breaks instead of applying `phase` to each paragraph. */
  continuous?: boolean;
}

/** Solve consecutive paragraphs. With `continuous`, each paragraph picks up the rhythm where the previous one ended. */
export function solveStory(paragraphs: readonly (readonly Item[])[], settings: StorySettings): Plan[] {
  const plans: Plan[] = [];
  let nextRole: Role | undefined;
  for (const items of paragraphs) {
    const s: FlatterSettings = settings.continuous && nextRole ? { ...settings, startRole: nextRole } : settings;
    const plan = solveParagraph(items, s);
    plans.push(plan);
    const lastLine = plan.lines[plan.lines.length - 1];
    nextRole = lastLine ? opposite(lastLine.role) : nextRole;
  }
  return plans;
}
