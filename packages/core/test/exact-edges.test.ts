import { describe, expect, it } from 'vitest';
import { buildParagraph, resolveParams, solveParagraph, splitAdjustment, type FlatterSettings, type Plan, type PlannedLine } from '../src/index.ts';
import { every3, GERMAN_SAMPLE, mono } from './helpers.ts';

// Calm spacing ↔ Exact edges (ADR-072): at 1 the plan is the search's own, every line on its edge; towards 0 the
// literature's order: breaks first, hyphens as the lever, spacing last and least, always inside the lane.
const sample = buildParagraph(GERMAN_SAMPLE, { measure: mono, hyphenate: every3() });
const precise = (extra: Partial<FlatterSettings> = {}): FlatterSettings => ({
  measure: 300,
  flatterzone: 60,
  band: 20,
  tracking: { enabled: true, mode: 'precise', max: 5, emSize: 10, wordSpaceMax: 60, wordSpaceMin: 60 },
  ...extra,
});

const bandLines = (plan: Plan) => plan.lines.filter((l) => l.kind === 'band');
/** Word spaces against their natural width (2.5 pt in the test metrics), as the eye sees them. */
const spacing = (l: PlannedLine) => (1 + ((l.tracking + l.wordSpace) * 10) / 1000 / 2.5) * (1 + l.glyphScale / 100) - 1;
const meanSpacing = (plan: Plan) => {
  const b = bandLines(plan);
  return b.reduce((s, l) => s + Math.abs(spacing(l)), 0) / b.length;
};
const meanJump = (plan: Plan) => {
  const jumps: number[] = [];
  const b = bandLines(plan);
  for (let i = 1; i < b.length; i++) if (b[i]!.index === b[i - 1]!.index + 1) jumps.push(Math.abs(spacing(b[i]!) - spacing(b[i - 1]!)));
  return jumps.reduce((s, j) => s + j, 0) / jumps.length;
};
const inLane = (plan: Plan) =>
  bandLines(plan).every((l) => {
    const lo = l.role === 'long' ? 0 : 60;
    return l.gap >= lo - 0.01 && l.gap <= lo + 20 + 0.01;
  });

describe('Calm spacing ↔ Exact edges (ADR-072)', () => {
  it('is 1 when omitted (every line on its edge, as before the slider) and must stay within 0…1', () => {
    expect(resolveParams({ measure: 300 }).exactEdges).toBe(1);
    expect(() => resolveParams({ measure: 300, exactEdges: 1.5 })).toThrow(RangeError);
    expect(() => resolveParams({ measure: 300, exactEdges: -0.1 })).toThrow(RangeError);
    expect(() => resolveParams({ measure: 300, exactEdges: Number.NaN })).toThrow(RangeError);
  });

  it('at 1 the plan is the search\'s own, line for line', () => {
    expect(solveParagraph(sample, precise({ exactEdges: 1 }))).toEqual(solveParagraph(sample, precise()));
  });

  it('scales the weights towards calm: edge down, spacing and jumps up, A and B hyphens cheaper, C untouched', () => {
    const p1 = resolveParams(precise());
    const p0 = resolveParams(precise({ exactEdges: 0 }));
    expect(p0.weights.edge).toBeCloseTo(p1.weights.edge * 0.4);
    expect(p0.weights.spacing).toBeCloseTo(p1.weights.spacing * 10);
    expect(p0.weights.spacingJump).toBeCloseTo(p1.weights.spacingJump * 5);
    expect(p0.weights.hyphenA).toBeCloseTo(p1.weights.hyphenA * 0.6);
    expect(p0.weights.hyphenB).toBeCloseTo(p1.weights.hyphenB * 0.6);
    expect(p0.weights.overBudget).toBeCloseTo(p1.weights.overBudget * 0.5);
    expect(p0.weights.hyphenC).toBe(p1.weights.hyphenC);
  });

  it('word spaces move before letters: a letter cost above 1 shifts the split to the spaces', () => {
    const even = splitAdjustment(4, 0.1, 5, 0.2, 60, 60);
    const calm = splitAdjustment(4, 0.1, 5, 0.2, 60, 60, 8);
    expect(calm.t).toBeLessThan(even.t);
    expect(calm.w).toBeGreaterThan(even.w);
    // Both still close the same width.
    expect(calm.t * 0.1 + calm.w * 0.2).toBeCloseTo(4, 1);
    expect(splitAdjustment(4, 0.1, 5, 0.2, 60, 60, 1)).toEqual(even);
  });

  it('calmer spacing keeps every line in its lane and inside the limits', () => {
    const exact = solveParagraph(sample, precise());
    expect(exact.feasible).toBe(true);
    for (const exactEdges of [0.75, 0.5, 0.25, 0]) {
      const plan = solveParagraph(sample, precise({ exactEdges }));
      expect(plan.feasible, `exactEdges ${exactEdges}`).toBe(true);
      expect(inLane(plan), `exactEdges ${exactEdges}`).toBe(true);
      expect(plan.violations.filter((v) => v.kind === 'tracking-limit' || v.kind === 'overfull')).toEqual([]);
      for (const l of plan.lines) expect(l.width, `exactEdges ${exactEdges}: ${l.text}`).toBeLessThanOrEqual(l.available + 1e-6);
      // The rhythm itself stays strict: long and short alternate through the paragraph.
      const roles = bandLines(plan).map((l) => l.role);
      for (let i = 1; i < roles.length; i++) expect(roles[i], `exactEdges ${exactEdges}`).not.toBe(roles[i - 1]);
    }
  });

  it('at 0 the spacing is calmer than at 1 and letters are tracked less', () => {
    const exact = solveParagraph(sample, precise());
    const calm = solveParagraph(sample, precise({ exactEdges: 0 }));
    expect(meanSpacing(calm)).toBeLessThan(meanSpacing(exact));
    expect(meanJump(calm)).toBeLessThan(meanJump(exact));
    const letters = (p: Plan) => bandLines(p).reduce((s, l) => s + Math.abs(l.tracking), 0);
    expect(letters(calm)).toBeLessThanOrEqual(letters(exact));
    // Edges may be given up for it: never more lines land within 0.05 pt of their target than at 1.
    const landed = (p: Plan) => bandLines(p).filter((l) => Math.abs(l.available - l.targetWidth - l.gap) < 0.05).length;
    expect(landed(calm)).toBeLessThanOrEqual(landed(exact));
  });

  it('with a ligature limit and glyph scaling the lanes still hold', () => {
    const settings = precise({ exactEdges: 0, tracking: { enabled: true, mode: 'precise', max: 5, emSize: 10, wordSpaceMax: 60, wordSpaceMin: 60, glyphScaleMax: 2, ligatureBreak: 3 } });
    const plan = solveParagraph(sample, settings);
    expect(plan.feasible).toBe(true);
    expect(inLane(plan)).toBe(true);
    for (const l of plan.lines) {
      expect(Math.abs(l.glyphScale)).toBeLessThanOrEqual(2 + 1e-9);
      expect(l.width).toBeLessThanOrEqual(l.available + 1e-6);
    }
  });

  it('does nothing without precise Laufweite or in the functional style', () => {
    expect(solveParagraph(sample, { measure: 300, flatterzone: 60, band: 20, exactEdges: 0 }).lines).toEqual(solveParagraph(sample, { measure: 300, flatterzone: 60, band: 20 }).lines);
    const functional = (exactEdges?: number): FlatterSettings => ({ ...precise(), style: 'functional', ...(exactEdges !== undefined ? { exactEdges } : {}) });
    expect(solveParagraph(sample, functional(0)).lines).toEqual(solveParagraph(sample, functional()).lines);
  });
});

describe('Calm spacing keeps the long/short contrast (audit 2026-12-09)', () => {
  it('never turns a strict plan infeasible, with an explicit contrast or varying measures', () => {
    const twice = buildParagraph(`${GERMAN_SAMPLE} ${GERMAN_SAMPLE}`, { measure: mono, hyphenate: every3('A') });
    const base = { flatterzone: 60, band: 30, exactEdges: 0, tracking: { enabled: true, mode: 'precise' as const, max: 5, emSize: 10, wordSpaceMax: 25, wordSpaceMin: 25 } };
    let strict = 0;
    for (let measure = 180; measure <= 315; measure += 5) {
      for (const contrast of [undefined, 51]) {
        const plan = solveParagraph(twice, { ...base, measure, ...(contrast ? { contrast } : {}) });
        if (plan.solvedAs !== 'strict') continue;
        strict++;
        expect(plan.violations.filter((v) => v.severity === 'error'), `measure ${measure}, contrast ${contrast}`).toEqual([]);
      }
      const varying = solveParagraph(twice, { ...base, measure, lineMeasures: [measure, measure - 40, measure, measure - 20] });
      if (varying.solvedAs === 'strict') expect(varying.violations.filter((v) => v.severity === 'error'), `varying ${measure}`).toEqual([]);
    }
    expect(strict).toBeGreaterThan(10);
  });
});
