import { describe, expect, it } from 'vitest';
import { buildParagraph, solveParagraph, type FlatterSettings, type Plan, type PlannedLine } from '../src/index.ts';
import { every3, GERMAN_SAMPLE, mono } from './helpers.ts';

// Glyph as a reserve (ADR-075): with glyph scaling allowed, precise Laufweite uses its levers in the typographer's
// tiers. Letters to ±3 and word spaces to ±5 % first, glyph scaling to ±1 % only when they would have to go further,
// then letters to ±5 and word spaces to ±10 %, glyph scaling to its limit, then the rest. The glyph slider at 0 is
// exactly the old behaviour (the snapshot tests pin that).
const sample = buildParagraph(GERMAN_SAMPLE, { measure: mono, hyphenate: every3() });
const EM = 10;
const SPACE = 2.5;
const settings = (glyphScaleMax: number, extra: Partial<FlatterSettings> = {}): FlatterSettings => ({
  measure: 300,
  flatterzone: 60,
  band: 20,
  tracking: { enabled: true, mode: 'precise', max: 5, emSize: EM, wordSpaceMax: 60, wordSpaceMin: 60, glyphScaleMax },
  ...extra,
});
const bandLines = (plan: Plan) => plan.lines.filter((l) => l.kind === 'band');
/** Word-space change as a share of the natural space. */
const spaceShare = (l: PlannedLine) => (l.wordSpace * EM) / 1000 / SPACE;
/**
 * How far a line's grey is from the unset text: letter and word-space tracking add width without ink, glyph scaling
 * scales ink and width together (the deciding fact of docs/research/typographic-grey-2026-12-08.md).
 */
const greyShift = (l: PlannedLine) => {
  const chars = [...l.text].length - (l.endsWithHyphen ? 2 : 1);
  const spaces = (l.text.match(/ /g) ?? []).length;
  const tracked = l.width / (1 + l.glyphScale / 100);
  const added = (l.tracking * EM * chars) / 1000 + (l.wordSpace * EM * spaces) / 1000;
  return Math.abs(added) / (tracked - added);
};
const meanGrey = (plan: Plan) => bandLines(plan).reduce((s, l) => s + greyShift(l), 0) / bandLines(plan).length;
const inLane = (plan: Plan) =>
  bandLines(plan).every((l) => {
    const lo = l.role === 'long' ? 0 : 60;
    return l.gap >= lo - 0.02 && l.gap <= lo + 20 + 0.02;
  });

describe('glyph scaling as a reserve', () => {
  it('scales glyphs only once letters and word spaces have used their gentle tier', () => {
    const plan = solveParagraph(sample, settings(2));
    expect(plan.feasible).toBe(true);
    expect(inLane(plan)).toBe(true);
    let scaled = 0;
    for (const l of bandLines(plan)) {
      expect(Math.abs(l.glyphScale)).toBeLessThanOrEqual(2 + 1e-9);
      if (l.glyphScale === 0) continue;
      scaled++;
      // Tier one is used up: letters at ±3 and word spaces at ±5 % of their width (0.01 for the rounding).
      expect(Math.abs(l.tracking)).toBeGreaterThanOrEqual(3 - 0.011);
      expect(Math.abs(spaceShare(l))).toBeGreaterThanOrEqual(0.05 - 0.011 * EM / 1000 / SPACE);
      expect(Math.sign(l.glyphScale)).toBe(Math.sign(l.tracking));
      // Past 1 % only once letters are at ±5 and word spaces at ±10 %.
      if (Math.abs(l.glyphScale) > 1 + 1e-9) {
        expect(Math.abs(l.tracking)).toBeGreaterThanOrEqual(5 - 0.011);
        expect(Math.abs(spaceShare(l))).toBeGreaterThanOrEqual(0.1 - 0.011 * EM / 1000 / SPACE);
      }
    }
    expect(scaled).toBeGreaterThan(0);
  });

  it('lands the lines on their edges that tracking alone misses', () => {
    const miss = (plan: Plan) => bandLines(plan).reduce((s, l) => s + Math.abs(l.available - l.targetWidth - l.gap), 0);
    expect(miss(solveParagraph(sample, settings(2)))).toBeLessThan(miss(solveParagraph(sample, settings(0))) / 4);
  });

  it('keeps the typographic grey closer to the unset text than tracking alone', () => {
    expect(meanGrey(solveParagraph(sample, settings(2)))).toBeLessThan(meanGrey(solveParagraph(sample, settings(0))) * 0.8);
  });

  it('holds the lanes with Calm spacing and a ligature limit too', () => {
    for (const exactEdges of [0, 0.5]) {
      const plan = solveParagraph(sample, settings(2, { exactEdges, tracking: { enabled: true, mode: 'precise', max: 5, emSize: EM, wordSpaceMax: 60, wordSpaceMin: 60, glyphScaleMax: 2, ligatureBreak: 3 } }));
      expect(plan.feasible).toBe(true);
      expect(inLane(plan)).toBe(true);
      for (const l of plan.lines) {
        expect(Math.abs(l.glyphScale)).toBeLessThanOrEqual(2 + 1e-9);
        expect(l.width).toBeLessThanOrEqual(l.available + 1e-6);
      }
    }
  });

  it('stays within the panel limits when they are below the tiers', () => {
    const plan = solveParagraph(sample, settings(0.5, { tracking: { enabled: true, mode: 'precise', max: 2, emSize: EM, wordSpaceMax: 10, wordSpaceMin: 5, glyphScaleMax: 0.5 } }));
    for (const l of plan.lines) {
      expect(Math.abs(l.tracking)).toBeLessThanOrEqual(2 + 1e-9);
      expect(l.wordSpace).toBeLessThanOrEqual(10 + 1e-9);
      expect(l.wordSpace).toBeGreaterThanOrEqual(-5 - 1e-9);
      expect(Math.abs(l.glyphScale)).toBeLessThanOrEqual(0.5 + 1e-9);
    }
  });
});
