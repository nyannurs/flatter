import { createHyphenator } from '@flatter/hyphenation';
import { describe, expect, it } from 'vitest';
import { hyphenLimits } from '../src/apply.ts';
import { bakeOnFake, FakeInDesign } from './fake-indesign.ts';

// Letters on each side of a hyphen (ADR-080): Detailtypografie's 4 and 4 in Flattersatz, 3 before as the emergency rule.
describe('letters before and after a hyphen', () => {
  it('never goes below the hard floors and takes one letter off the front for the emergency rule', () => {
    expect(hyphenLimits({})).toEqual({ before: 2, after: 3, floor: 2, minWord: 6 });
    expect(hyphenLimits({ minBefore: 3, minAfter: 4 })).toEqual({ before: 3, after: 4, floor: 3, minWord: 7 });
    expect(hyphenLimits({ minBefore: 3, minAfter: 4, emergencyHyphens: true })).toEqual({ before: 3, after: 4, floor: 2, minWord: 6 });
    expect(hyphenLimits({ minBefore: 4, minAfter: 4, emergencyHyphens: true })).toEqual({ before: 4, after: 4, floor: 3, minWord: 7 });
    expect(hyphenLimits({ minBefore: 2, emergencyHyphens: true }).floor).toBe(2);
    expect(hyphenLimits({ minBefore: 1, minAfter: 1 })).toEqual({ before: 2, after: 3, floor: 2, minWord: 6 });
    expect(hyphenLimits({ minBefore: Number.NaN, minAfter: 9 })).toEqual({ before: 2, after: 9, floor: 2, minWord: 11 });
  });

  const de = createHyphenator({ language: 'de' });
  const accepts = (w: string) => de.classify(w).filter((p) => p.quality !== 'X').map((p) => p.index);
  const text = [
    'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt. Die Setzerin beobachtet den Rhythmus der Zeilen, vermeidet ungünstige Trennungen und achtet darauf, dass keine Treppen entstehen.',
  ];
  /** Letters before and after every hyphen the plan sets (at a line end inside a word). */
  const sides = (settings: Record<string, unknown>) => {
    const r = bakeOnFake(new FakeInDesign(text, { measure: 200, accepts }), { zoneEm: 2, bandEm: 1.5, mode: 'soft', ...settings });
    const out: [number, number][] = [];
    for (const p of r.paragraphs) {
      p.plan.lines.forEach((l, i) => {
        if (!l.endsWithHyphen) return;
        const before = l.text.replace(/-$/, '').split(/\s+/).pop()!.replace(/[^\p{L}]/gu, '').length;
        const next = p.plan.lines[i + 1]!.text.trim().split(/\s+/)[0]!.replace(/[^\p{L}]/gu, '').length;
        out.push([before, next]);
      });
    }
    return { out, r };
  };
  it('keeps every division at the set letters on each side', () => {
    const { out } = sides({ minBefore: 4, minAfter: 4 });
    expect(out.length).toBeGreaterThan(0);
    for (const [b, a] of out) {
      expect(b).toBeGreaterThanOrEqual(4);
      expect(a).toBeGreaterThanOrEqual(4);
    }
    const old = sides({}).out;
    expect(old.some(([b, a]) => b < 4 || a < 4)).toBe(true);
  });
  it('uses one letter fewer before only as an emergency, and marks it', () => {
    const { out, r } = sides({ minBefore: 4, minAfter: 4, emergencyHyphens: true });
    for (const [b, a] of out) {
      expect(b).toBeGreaterThanOrEqual(3);
      expect(a).toBeGreaterThanOrEqual(4);
    }
    const short = out.filter(([b]) => b === 3).length;
    const marked = r.paragraphs.reduce((n, p) => n + p.plan.violations.filter((v) => v.kind === 'emergency-hyphen').length, 0);
    expect(marked).toBe(short);
  });
});
