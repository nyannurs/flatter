import { describe, expect, it } from 'vitest';
import { measureWindow, spliceWidths } from '../src/measure-window.ts';

const chars = (s: string) => Array.from(s);
/** A width per character that depends on the character and its right neighbour, like kerning. */
const widths = (s: string) => chars(s).map((c, i) => c.charCodeAt(0) % 7 + ((s[i + 1] ?? ' ').charCodeAt(0) % 3) / 10);

describe('measuring only what typing changed', () => {
  const before = 'Ein guter Flattersatz entsteht nicht von selbst und braucht viel Pflege bei jedem einzelnen Wort';

  it('measures the changed word with one word on each side, and splices the widths exactly', () => {
    const after = before.replace('nicht', 'niemals');
    const w = measureWindow(chars(before), chars(after))!;
    expect(after.slice(w.from, w.use)).toBe('entsteht niemals von');
    const measured = widths(after).slice(w.from, w.to);
    expect(spliceWidths(widths(before), w, measured)).toEqual(widths(after));
  });

  it('handles insertions, deletions and edits at the ends', () => {
    for (const after of [before + ' heute', 'Oft ' + before, before.replace(' viel', ''), before.replace('Wort', 'Wörter'), before.replace('Ein', 'Kein')]) {
      const w = measureWindow(chars(before), chars(after))!;
      expect(w, after).toBeDefined();
      expect(spliceWidths(widths(before), w, widths(after).slice(w.from, w.to)), after).toEqual(widths(after));
    }
  });

  it('measures everything again when nothing changed or most of it did', () => {
    expect(measureWindow(chars(before), chars(before))).toBeUndefined();
    expect(measureWindow(chars('kurz'), chars('ganz anders als vorher, ein neuer Absatz'))).toBeUndefined();
  });

  it('measures a window for an edit of spaces only: one added, one deleted from a run', () => {
    const doubled = before.replace('nicht von', 'nicht  von');
    for (const [a, b] of [[before, doubled], [doubled, before], [before + ' ' + before, before + '  ' + before]] as const) {
      const w = measureWindow(chars(a), chars(b))!;
      expect(w, b).toBeDefined();
      expect(b.slice(w.from, w.use), b).toMatch(/\S/);
      expect(spliceWidths(widths(a), w, widths(b).slice(w.from, w.to)), b).toEqual(widths(b));
    }
  });

  it('measures the whole paragraph again after edits in two places far apart', () => {
    // The changed stretch runs from the first edit to the second: more than half the paragraph.
    const after = before.replace('Ein', 'Kein').replace('Wort', 'Wörter');
    expect(measureWindow(chars(before), chars(after))).toBeUndefined();
    // Two edits close together still give one window.
    const close = before.replace('nicht von selbst', 'niemals von sich');
    const w = measureWindow(chars(before), chars(close))!;
    expect(close.slice(w.from, w.use)).toBe('entsteht niemals von sich und');
    expect(spliceWidths(widths(before), w, widths(close).slice(w.from, w.to))).toEqual(widths(close));
  });

  it('copes with a paragraph that shrank: a few words cut at the end, or down to a stub', () => {
    const cut = before.replace(' bei jedem einzelnen Wort', '');
    const w = measureWindow(chars(before), chars(cut))!;
    expect(w).toBeDefined();
    expect(w.to).toBe(chars(cut).length);
    expect(spliceWidths(widths(before), w, widths(cut).slice(w.from, w.to))).toEqual(widths(cut));
    // Shrunk to a stub shorter than the window: the whole (short) paragraph is measured.
    expect(measureWindow(chars(before), chars('Ein guter'))).toBeUndefined();
  });
});
