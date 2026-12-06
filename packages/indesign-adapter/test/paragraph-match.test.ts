import { describe, expect, it } from 'vitest';
import { alignPrints, changedParagraphs, ownedScope, pairEdited, paragraphAt, paragraphPrint, remapByParagraph } from '../src/index.ts';

const P = Array.from({ length: 30 }, (_, k) => `Absatz ${k}: Ein guter Flattersatz entsteht nicht von selbst, Nummer ${k}.`);

describe('finding paragraphs again after edits', () => {
  it('ignores the line breaks and hyphens that freezing inserts', () => {
    const plain = 'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt';
    const frozen = 'Ein guter Flatter-\nsatz entsteht nicht \nvon selbst. Wer Texte links-\nbündig setzt';
    expect(paragraphPrint(frozen)).toBe(paragraphPrint(plain));
  });

  it('maps every paragraph to itself when nothing changed', () => {
    const prints = P.map(paragraphPrint);
    const map = alignPrints(prints, prints);
    expect([...map]).toEqual(prints.map((_, k) => [k, k]));
  });

  it('follows paragraphs added and deleted in several places', () => {
    const stored = P.map(paragraphPrint);
    // A new paragraph at the start, paragraph 10 deleted, two added after 20.
    const now = ['Neuer Anfang.', ...P.slice(0, 10), ...P.slice(11, 21), 'Neu A.', 'Neu B.', ...P.slice(21)].map(paragraphPrint);
    const map = alignPrints(stored, now);
    expect(map.get(0)).toBe(1);
    expect(map.get(9)).toBe(10);
    expect(map.has(10)).toBe(false);
    expect(map.get(11)).toBe(11);
    expect(map.get(20)).toBe(20);
    expect(map.get(21)).toBe(23);
    expect(map.get(29)).toBe(31);
  });

  it('leaves out a paragraph whose start was rewritten', () => {
    const stored = P.map(paragraphPrint);
    const now = P.map((t, k) => (k === 5 ? `Ganz anders: ${t}` : t)).map(paragraphPrint);
    const map = alignPrints(stored, now);
    expect(map.has(5)).toBe(false);
    expect(map.get(6)).toBe(6);
    const { record, lost } = remapByParagraph({ 4: 'a', 5: 'b', 6: 'c' }, map);
    expect(record).toEqual({ 4: 'a', 6: 'c' });
    expect(lost).toBe(1);
  });

  it('keeps identical paragraphs apart when one is added in front', () => {
    const same = Array.from({ length: 6 }, () => paragraphPrint('Immer derselbe Absatz.'));
    const stored = ['Kopf', ...same, 'Ende'].map(paragraphPrint);
    const now = ['Kopf', 'Eingefügt', ...same, 'Ende'].map(paragraphPrint);
    const map = alignPrints(stored, now);
    expect(map.get(1)).toBe(2);
    expect(map.get(6)).toBe(7);
    expect(map.get(7)).toBe(8);
  });
});

describe('paragraphAt', () => {
  it('finds the paragraph of every character', () => {
    const starts = [0, 5, 6, 20];
    const linear = (k: number) => {
      let p = 0;
      while (p + 1 < starts.length && starts[p + 1]! <= k) p++;
      return p;
    };
    for (let k = 0; k < 30; k++) expect(paragraphAt(starts, k)).toBe(linear(k));
  });
  it('copes with one paragraph and an empty list', () => {
    expect(paragraphAt([0], 12)).toBe(0);
    expect(paragraphAt([], 3)).toBe(0);
  });
});

describe('alignPrints with repeated fingerprints', () => {
  it('does not anchor on empty paragraphs', () => {
    // The first empty paragraph was deleted: "Text one" must keep its record.
    const map = alignPrints(['', 'Text one', '', 'Text two'], ['Text one', '', 'Text two']);
    expect(map.get(1)).toBe(0);
    expect(map.get(3)).toBe(2);
  });

  it('prefers an anchor confirmed by the next paragraph over a repeated line', () => {
    const map = alignPrints(['A', '* * *', 'B', '* * *', 'C'], ['* * *', 'B', '* * *', 'C']);
    expect([...map.entries()]).toEqual([[1, 0], [2, 1], [3, 2], [4, 3]]);
  });

  it('gives up quickly on a story whose paragraphs are all new (2026-12-06)', () => {
    // 1,000 stored and 1,000 current fingerprints with nothing in common: 127 ms when every pair of offsets was tried.
    const prints = (p: string) => Array.from({ length: 1000 }, (_, k) => paragraphPrint(`${p} paragraph number ${k} of the story`));
    const start = performance.now();
    const map = alignPrints(prints('Old'), prints('New'));
    expect(performance.now() - start).toBeLessThan(50);
    expect(map.size).toBe(0);
  });
});

describe('live typing (ADR-044)', () => {
  it('pairs an edited paragraph whose start changed by position, only inside the edited range', () => {
    const stored = ['Alpha one', 'Beta two', 'Gamma three', 'Delta four'];
    const now = ['Alpha one', 'NEW Beta two', 'NEW Gamma three', 'Delta four'];
    const map = alignPrints(stored, now);
    expect(map.has(1)).toBe(false);
    pairEdited(map, { from: 1, to: 1 }, stored.length);
    expect(map.get(1)).toBe(1);
    // Paragraph 2 changed too, but the panel did not see an edit there: left out (ADR-033).
    expect(map.has(2)).toBe(false);
  });

  it('does not pair a new paragraph with a stored one that was found again', () => {
    const stored = ['Alpha one', 'Beta two', 'Gamma three'];
    const now = ['Alpha one', 'Beta two', 'split off', 'Gamma three'];
    const map = alignPrints(stored, now);
    pairEdited(map, { from: 1, to: 2 }, stored.length);
    expect([...map.entries()].sort()).toEqual([[0, 0], [1, 1], [2, 3]]);
  });

  it('re-sets only paragraphs Flatter set; one split off by a Return inherits its neighbour', () => {
    const rec = { set: { 2: 1, 3: 1 } as Record<string, number>, originals: { 2: { hyphenation: true } } as Record<string, Record<string, unknown>>, tracking: { 2: 5 } as Record<string, number> };
    expect(ownedScope(rec, { from: 5, to: 5 }, 10)).toBeUndefined();
    // Typing in paragraph 4, next to a set one, without a Return: left alone.
    expect(ownedScope(rec, { from: 4, to: 4 }, 10)).toBeUndefined();
    expect(ownedScope(rec, { from: 3, to: 4 }, 10)).toEqual([{ from: 3, to: 3 }]);
    // A Return split paragraph 2: the new paragraph 3 (old 3 is now 4 and kept its record by fingerprint).
    const split = { set: { 2: 1, 4: 1 } as Record<string, number>, originals: { 2: { hyphenation: true } } as Record<string, Record<string, unknown>>, tracking: { 2: 5 } as Record<string, number> };
    expect(ownedScope(split, { from: 2, to: 3, added: 1 }, 10, new Set([0, 1, 2, 4, 5, 6, 7, 8, 9]))).toEqual([{ from: 2, to: 3 }]);
    expect(split.set['3']).toBe(1);
    expect(split.originals['3']).toEqual({ hyphenation: true });
    expect(split.tracking['3']).toBe(5);
  });

  it('never takes over a paragraph that existed before (audit 2026-12-03)', () => {
    const fresh = () => ({ set: { 2: 1, 3: 1, 4: 1, 5: 1 } as Record<string, number>, originals: {} as Record<string, Record<string, unknown>> });
    // Two unset paragraphs joined before a preview (a deletion): nothing changes hands.
    const joined = fresh();
    expect(ownedScope(joined, { from: 1, to: 1, added: -1 }, 19)).toBeUndefined();
    expect(joined.set['1']).toBeUndefined();
    // A Return at the end of unset paragraph 6 (next to the preview): 6 existed, 7 is new but sits next to 6 only.
    const after = fresh();
    expect(ownedScope(after, { from: 6, to: 7, added: 1 }, 20, new Set([0, 1, 2, 3, 4, 5, 6, 8]))).toBeUndefined();
    expect(Object.keys(after.set)).toEqual(['2', '3', '4', '5']);
    // Owned paragraphs on both sides of an unset one: two runs, the unset one stays out.
    expect(ownedScope({ set: { 2: 1, 4: 1 }, originals: {} }, { from: 2, to: 4 }, 10)).toEqual([{ from: 2, to: 2 }, { from: 4, to: 4 }]);
  });

  it('gives a new paragraph of a story frozen whole its neighbour\'s record (a Return after Apply to whole story)', () => {
    const rec = { frozen: { at: '' }, originals: { '3': { tracking: 0 }, '5': { tracking: 2 } }, tracking: { '3': 0, '5': 2 }, scale: { '3': 100, '5': 99 } };
    // Paragraph 3 split in two: 3 was found again (its start is unchanged), 4 is new, the old 4 is now 5.
    expect(ownedScope(rec, { from: 3, to: 4, added: 1 }, 9, new Set([0, 1, 2, 3, 5, 6, 7, 8]))).toEqual([{ from: 3, to: 4 }]);
    expect(rec.originals['4']).toEqual({ tracking: 0 });
    expect(rec.tracking['4']).toBe(0);
    expect(rec.scale['4']).toBe(100);
    expect('set' in rec).toBe(false);
    // Typing in a paragraph that existed before changes no record.
    const typed = { frozen: { at: '' }, originals: { '3': { tracking: 0 } }, tracking: { '3': 0 } };
    ownedScope(typed, { from: 4, to: 4, added: 0 }, 9);
    expect(typed.tracking).toEqual({ '3': 0 });
  });

  it('treats every paragraph of a story frozen whole as Flatter\'s', () => {
    expect(ownedScope({ frozen: { at: '' }, originals: {} }, { from: 7, to: 8 }, 8)).toEqual([{ from: 7, to: 7 }]);
  });

  it('writes no empty list into a record that has none (2026-12-06)', () => {
    // Neither frozen nor a list of set paragraphs (a record with originals only): a Return owns nothing and saves nothing.
    const rec: { originals: Record<string, Record<string, unknown>>; set?: Record<string, number> } = { originals: { '2': { hyphenation: true } } };
    expect(ownedScope(rec, { from: 2, to: 3, added: 1 }, 10, new Set([0, 1, 2, 4, 5, 6, 7, 8, 9]))).toBeUndefined();
    expect('set' in rec).toBe(false);
    // With a list, a new paragraph away from every set one leaves the list as it was.
    const far = { set: { '7': 1 } as Record<string, number>, originals: {} };
    expect(ownedScope(far, { from: 2, to: 3, added: 1 }, 10, new Set([0, 1, 2, 4, 5, 6, 7, 8, 9]))).toBeUndefined();
    expect(Object.keys(far.set)).toEqual(['7']);
  });
});

describe('paragraphs an edit changed (noticed late)', () => {
  it('finds a word typed into one paragraph, a Return and a deletion across paragraphs', () => {
    // Paragraphs of 10, 20 and 30 characters.
    expect(changedParagraphs([0, 10, 30], 60, [0, 10, 37], 67)).toEqual({ from: 1, to: 1 });
    expect(changedParagraphs([0, 10, 30], 60, [0, 10, 18, 31], 61)).toEqual({ from: 1, to: 2 });
    expect(changedParagraphs([0, 10, 30], 60, [0, 10], 45)).toEqual({ from: 1, to: 1 });
    expect(changedParagraphs([0, 10, 30], 60, [0, 10, 30], 60)).toBeUndefined();
  });

  it('places edits in the first and the last paragraph, a deleted last paragraph, a new empty one and two edits', () => {
    // Three letters typed into the first paragraph; five into the last.
    expect(changedParagraphs([0, 10, 30], 60, [0, 13, 33], 63)).toEqual({ from: 0, to: 0 });
    expect(changedParagraphs([0, 10, 30], 60, [0, 10, 30], 65)).toEqual({ from: 2, to: 2 });
    // The last paragraph deleted with the return before it: the one before is now the last and has changed.
    expect(changedParagraphs([0, 10, 30], 60, [0, 10], 30)).toEqual({ from: 1, to: 1 });
    // A Return at the end of the middle paragraph adds an empty paragraph (its return only).
    expect(changedParagraphs([0, 10, 30], 60, [0, 10, 30, 31], 61)).toEqual({ from: 2, to: 2 });
    // Edits in the first and the last paragraph at once: everything between counts as changed.
    expect(changedParagraphs([0, 10, 30], 60, [0, 12, 32], 65)).toEqual({ from: 0, to: 2 });
  });
});
