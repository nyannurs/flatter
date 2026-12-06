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
});
