import { describe, expect, it } from 'vitest';
import { typedMarks, type Mark } from '../src/typed-marks.ts';

/**
 * A story as text with the marked characters written in brackets: "word[\n]E[-]..." means the bracketed characters
 * carry the "Flatter frozen" condition. Returns the marks, the typed ranges (marked, neither break nor hyphen) and the
 * paragraph starts, as InDesign's searches would report them.
 */
function parse(src: string): { marks: Mark[]; typed: [number, number][]; starts: number[]; text: string } {
  let text = '';
  const marked: number[] = [];
  let inside = false;
  for (const c of Array.from(src)) {
    if (c === '[') inside = true;
    else if (c === ']') inside = false;
    else {
      if (inside) marked.push(text.length);
      text += c;
    }
  }
  const marks: Mark[] = marked.filter((k) => text[k] === '\n' || text[k] === '-').map((k) => ({ at: k, ch: text[k]! }));
  const typed: [number, number][] = [];
  for (const k of marked.filter((k) => text[k] !== '\n' && text[k] !== '-')) {
    const last = typed[typed.length - 1];
    if (last && last[1] === k - 1) last[1] = k;
    else typed.push([k, k]);
  }
  const starts = [0];
  Array.from(text).forEach((c, k) => {
    if (c === '\r' && k + 1 < text.length) starts.push(k + 1);
  });
  return { marks, typed, starts, text };
}

const released = (src: string): string[] => {
  const { marks, typed, starts, text } = parse(src);
  return typedMarks(marks, typed, starts).map(([a, b]) => text.slice(a, b + 1));
};

describe('typed marks', () => {
  it('keeps Flatter\'s own break and its hyphen with break', () => {
    expect(released('a long line[\n]and the next one')).toEqual([]);
    expect(released('a hyphen-ated Satzspie[-\n]gel')).toEqual([]);
  });

  it('releases a hyphen typed right after a Flatter break', () => {
    // "E-Mail" typed at the start of a line took the mark from the break before it.
    expect(released('the line[\n][E-Mail] goes on')).toEqual(['E', 'Mail', '-']);
  });

  it('releases a Shift+Return typed right after a Flatter break', () => {
    expect(released('the line[\n\n]next')).toEqual(['\n']);
  });

  it('releases only the Shift+Return typed right after Flatter\'s hyphen and break', () => {
    const { marks, typed, starts, text } = parse('Satzspie[-\n\n]gel');
    const out = typedMarks(marks, typed, starts);
    expect(out).toEqual([[text.indexOf('\n') + 1, text.indexOf('\n') + 1]]);
  });

  it('releases a typed hyphen and the letter before it after a break, and keeps the break', () => {
    // "E-" typed at the start of a line (the rest of "Mail" was there before): the break stays Flatter's.
    expect(released('the line[\n][E-]Mail goes on')).toEqual(['E', '-']);
  });

  it('keeps Flatter\'s break after its hyphen when letters were typed between them', () => {
    expect(released('Ver[-ab\n]schiedung')).toEqual(['ab']);
  });

  it('judges each paragraph on its own', () => {
    // A typed Return took the mark after Flatter's hyphen; the next paragraph's break is still Flatter's own.
    expect(released('Satz[-\r]neu und so[\n]weiter')).toEqual(['\r']);
  });

  it('returns nothing without marks', () => {
    expect(typedMarks([], [], [0])).toEqual([]);
  });
});
