import { describe, expect, it } from 'vitest';
import { buildParagraph, evaluateBreaks, glyphFit, solveParagraph, type FlatterSettings } from '../src/index.ts';
import { every3, GERMAN_SAMPLE, mono, words } from './helpers.ts';

// Line-start rules and glyph scaling (2026-12-02).

const dashed = GERMAN_SAMPLE.split(' ')
  .map((w, i) => (i % 4 === 3 ? `– ${w}` : w))
  .join(' ');
const dashStarts = (settings: FlatterSettings) => {
  const plan = solveParagraph(buildParagraph(dashed, { measure: mono, hyphenate: every3() }), settings);
  return plan.lines.filter((l, i) => i > 0 && /^[–—]/.test(l.text.trimStart())).length;
};

describe('line-start rules', () => {
  it('moves dashes from the start of a line to the end of the one before', () => {
    expect(dashStarts({ measure: 250, lineRules: { dashStarts: false, repeatedStarts: false } })).toBe(2);
    expect(dashStarts({ measure: 250, lineRules: { dashStarts: true, repeatedStarts: false } })).toBe(0);
  });

  it('is on by default', () => {
    expect(dashStarts({ measure: 250 })).toBe(0);
  });

  it('reports a line starting with a dash, and two lines with the same first word when the rule is on', () => {
    const items = words('aaaa bbbb – cccc aaaa dddd aaaa eeee');
    // Lines: "aaaa bbbb", "– cccc", "aaaa dddd", "aaaa eeee".
    const breaks = [3, 7, 11];
    const on = evaluateBreaks(items, { measure: 60, flatterzone: 12, band: 4 }, breaks);
    expect(on.violations.some((v) => v.kind === 'dash-start' && v.line === 1)).toBe(true);
    expect(on.violations.some((v) => v.kind === 'same-start' && v.line === 3)).toBe(true);
    const off = evaluateBreaks(items, { measure: 60, flatterzone: 12, band: 4, lineRules: { dashStarts: false, repeatedStarts: false } }, breaks);
    expect(off.violations.some((v) => v.kind === 'dash-start' || v.kind === 'same-start')).toBe(false);
  });
});

describe('glyph scaling', () => {
  it('fits a line within its maximum, never past its target', () => {
    expect(glyphFit(95, 100, 0, 3)).toBeCloseTo(3); // would need 5.26 %
    expect(glyphFit(98, 100, 0, 3)).toBe(2.04); // 2.0408… down
    expect(glyphFit(100, 100, 1, 3)).toBe(-1); // exactly 1 % narrower
    expect(glyphFit(101, 100, 0, 3)).toBe(-1); // −0.990…: floored to a little more narrowing
    expect(98 * (1 + glyphFit(98, 100, 0, 3) / 100)).toBeLessThanOrEqual(100);
    expect(101 * (1 + glyphFit(101, 100, 0, 3) / 100)).toBeLessThanOrEqual(100);
    expect(glyphFit(98, 100, 0, 0)).toBe(0);
  });

  // Measure 100, zone 30, band 5. Letter tracking can only add 0.19 pt here and word spaces are off, so the first
  // line (92.5 pt) cannot reach its long band (95–100) without glyph scaling.
  const loose = words('aaaaaaaaa bbbbbbbbb ccccccccccccc dddd');
  const precise = (glyphScaleMax: number): FlatterSettings => ({
    measure: 100,
    flatterzone: 30,
    band: 5,
    tracking: { enabled: true, mode: 'precise', max: 1, emSize: 10, glyphScaleMax },
  });

  it('is off by default', () => {
    const plan = solveParagraph(loose, precise(0));
    expect(plan.lines.every((l) => l.glyphScale === 0)).toBe(true);
    expect(plan.feasible).toBe(false);
  });

  it('closes what tracking cannot, within its maximum', () => {
    const plan = solveParagraph(loose, precise(3));
    const first = plan.lines[0]!;
    expect(first.glyphScale).toBeGreaterThan(0);
    expect(first.glyphScale).toBeLessThanOrEqual(3);
    expect(first.width).toBeGreaterThanOrEqual(95 - 1e-9);
    expect(first.width).toBeLessThanOrEqual(100);
    expect(plan.stats.scaledLines).toBeGreaterThanOrEqual(1);
    expect(plan.violations.some((v) => v.kind === 'tracking-limit')).toBe(false);
  });

  it('uses letter tracking before glyph scaling', () => {
    const plan = solveParagraph(loose, precise(3));
    const first = plan.lines[0]!;
    expect(first.tracking).toBe(1);
  });
});

describe('Hyphens in a row in Soft mode (ADR-077)', () => {
  it('holds when the rest of the paragraph has to give way', () => {
    const p = buildParagraph(`${GERMAN_SAMPLE} ${GERMAN_SAMPLE}`, { measure: mono, hyphenate: every3('A') });
    let soft = 0;
    for (let measure = 120; measure <= 320; measure += 4) {
      for (const max of [1, 2]) {
        const plan = solveParagraph(p, { measure, flatterzone: 20, band: 10, mode: 'soft', maxConsecutiveHyphens: max });
        if (plan.solvedAs === 'soft') soft++;
        expect(plan.violations.filter((v) => v.kind === 'consecutive-hyphens'), `measure ${measure}, max ${max}`).toEqual([]);
      }
    }
    expect(soft).toBeGreaterThan(50);
  });
});

describe("Forssman's emergency rule (ADR-080)", () => {
  // Points with fewer than four letters before them are emergency divisions.
  const hyph = (word: string) => every3('A')(word).map((p) => (p.index < 4 ? { ...p, emergency: true } : p));
  const withEmergency = buildParagraph(`${GERMAN_SAMPLE} ${GERMAN_SAMPLE}`, { measure: mono, hyphenate: hyph });
  const without = buildParagraph(`${GERMAN_SAMPLE} ${GERMAN_SAMPLE}`, { measure: mono, hyphenate: (w) => hyph(w).filter((p) => !p.emergency) });
  it('uses an emergency division only when the strict rhythm needs it, and says so', () => {
    let used = 0;
    let rescued = 0;
    for (let measure = 150; measure <= 330; measure += 6) {
      const settings = { measure, flatterzone: measure / 6, band: 12 };
      const a = solveParagraph(withEmergency, settings);
      const b = solveParagraph(without, settings);
      const emergencies = a.lines.filter((l) => {
        const it = withEmergency[l.breakAt];
        return it?.type === 'penalty' && it.emergency;
      });
      expect(a.violations.filter((v) => v.kind === 'emergency-hyphen').length).toBe(emergencies.length);
      if (emergencies.length) {
        used++;
        // Only where the paragraph could not stay strict without them (in either phase).
        expect(b.solvedAs, `measure ${measure}`).toBe('soft');
        if (a.solvedAs === 'strict') rescued++;
      } else if (b.solvedAs === 'strict') {
        // Not needed: the plan is the one without emergency divisions.
        expect(a.lines.map((l) => l.breakAt)).toEqual(b.lines.map((l) => l.breakAt));
      }
    }
    expect(used).toBeGreaterThan(0);
    expect(rescued).toBeGreaterThan(0);
  });
});
