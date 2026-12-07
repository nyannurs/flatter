import { describe, expect, it } from 'vitest';
import { mixedValueStarts, ragOnLeft, textArea, checkParagraph, checkStory, itemsFromMeasured, mergePoints } from '../src/index.ts';

const adv = (s: string) => [...s].map((c) => (c === ' ' ? 2.5 : 5));

describe('itemsFromMeasured', () => {
  it('builds boxes and glue from character advances', () => {
    const chars = [...'Ein Satz'];
    const m = itemsFromMeasured(chars, adv('Ein Satz'), { hyphenWidth: 3 });
    expect(m.items.map((i) => i.type)).toEqual(['box', 'glue', 'box']);
    expect(m.items[0]).toMatchObject({ width: 15, text: 'Ein' });
    expect(m.charRange).toEqual([[0, 3], [3, 4], [4, 8]]);
  });

  it('lets spaces before the paragraph end or a forced break hang: no break, no width', () => {
    const chars = [...'Ein Satz \u2028Zwei '];
    const m = itemsFromMeasured(chars, adv('Ein Satz \u2028Zwei '), { hyphenWidth: 3 });
    expect(m.items.map((i) => i.type)).toEqual(['box', 'glue', 'box', 'glue', 'penalty', 'box', 'glue']);
    expect(m.items[3]).toEqual({ type: 'glue', width: 0, noBreak: true });
    expect(m.items[6]).toEqual({ type: 'glue', width: 0, noBreak: true });
    expect(m.charRange[6]).toEqual([14, 15]);
  });

  it('gives boxes the extra width their ligatures gain when tracked', () => {
    const chars = [...'The fox'];
    // "Th" set as a ligature is 1 pt narrower than the two letters InDesign sets in tracked text.
    const set = adv('The fox');
    set[0] = 4;
    const m = itemsFromMeasured(chars, set, { hyphenWidth: 3, trackedAdvances: adv('The fox') });
    expect(m.items[0]).toMatchObject({ text: 'The', width: 14, trackedExtra: 1 });
    expect(m.items[2]).not.toHaveProperty('trackedExtra');
  });

  it('keeps no-break spaces unbreakable and turns forced line breaks into forced penalties', () => {
    const chars = [...'10\u00a0kg Text\nNeu'];
    const m = itemsFromMeasured(chars, adv('10 kg Text Neu'), { hyphenWidth: 3 });
    expect(m.items[1]).toMatchObject({ type: 'glue', noBreak: true });
    expect(m.items.find((i) => i.type === 'penalty')).toMatchObject({ forced: true });
  });

  it('uses only discretionary hyphens when the word has them', () => {
    const word = 'Wach\u00adstube';
    const m = itemsFromMeasured([...word], [...word].map((c) => (c === '\u00ad' ? 0 : 5)), { hyphenWidth: 3, points: () => [{ index: 2, quality: 'B' }] });
    const pens = m.items.filter((i) => i.type === 'penalty');
    expect(pens).toHaveLength(1);
    expect(pens[0]).toMatchObject({ flagged: true, quality: 'A' });
  });

  it('breaks words with an existing hyphen after it, adding no glyph', () => {
    const m = itemsFromMeasured([...'E-Mail'], adv('E-Mail'), { hyphenWidth: 3 });
    expect(m.items.filter((i) => i.type === 'penalty')).toEqual([{ type: 'penalty', width: 0, flagged: true }]);
  });

  it('adds hyphenation points with the hyphen width and keeps total widths', () => {
    const m = itemsFromMeasured([...'Flattersatz'], adv('Flattersatz'), { hyphenWidth: 3, points: () => [{ index: 7, quality: 'A' }] });
    expect(m.items).toHaveLength(3);
    expect(m.items[1]).toMatchObject({ type: 'penalty', width: 3, quality: 'A' });
    expect(m.items.filter((i) => i.type === 'box').reduce((s, b) => s + b.width, 0)).toBe(55);
  });

  it('attaches Sinneinheiten costs to the space before the next word', () => {
    const m = itemsFromMeasured([...'der Hund'], adv('der Hund'), { hyphenWidth: 3, breakCost: (a) => (a === 'der' ? { cost: 30, reason: 'article' } : null) });
    expect(m.items[1]).toMatchObject({ type: 'glue', breakCost: 30 });
  });

  it('flags tabs as unsupported', () => {
    expect(itemsFromMeasured([...'a\tb'], [5, 10, 5], { hyphenWidth: 3 }).unsupported).toEqual(['tab']);
  });

  it('rejects mismatched input', () => {
    expect(() => itemsFromMeasured(['a'], [], { hyphenWidth: 3 })).toThrow(RangeError);
  });
});

describe('mergePoints (spike S3)', () => {
  const ours = [
    { index: 2, quality: 'A' as const },
    { index: 4, quality: 'B' as const },
    { index: 6, quality: 'C' as const },
    { index: 8, quality: 'X' as const },
  ];
  it('keeps agreed points, demotes InDesign-only points to C, keeps vetoes, drops refused points', () => {
    expect(mergePoints(ours, [2, 6, 8, 9])).toEqual([
      { index: 2, quality: 'A' },
      { index: 6, quality: 'C' },
      { index: 8, quality: 'X' },
      { index: 9, quality: 'C' },
    ]);
  });
  it('uses our classification when InDesign was not probed', () => {
    expect(mergePoints(ours, undefined)).toEqual(ours);
  });
});

describe('settings', () => {
  it('lists what a paragraph needs changed', () => {
    const issues = checkParagraph(0, { composer: 'Adobe Paragraph Composer', justification: 'LEFT_ALIGN', hyphenationZone: 36, providerHyphenationStyle: 'HYPH_ALL', hyphenateCapitalizedWords: false }, 'German: 2006 Reform');
    expect(issues.map((i) => i.attribute).sort()).toEqual(['composer', 'hyphenateCapitalizedWords', 'hyphenationZone', 'providerHyphenationStyle']);
    expect(issues.find((i) => i.attribute === 'composer')).toMatchObject({ required: true, fix: 'Adobe Single-line Composer' });
  });

  it('does not ask English paragraphs for a Duden style', () => {
    expect(checkParagraph(0, { providerHyphenationStyle: 'HYPH_ALL', hyphenateCapitalizedWords: false }, 'English: USA')).toEqual([]);
  });

  it('reports story conditions found in spike S6', () => {
    expect(checkStory({ opticalMarginAlignment: true, overset: true })).toHaveLength(2);
    expect(checkStory({ opticalMarginAlignment: false, overset: false })).toEqual([]);
  });
});

describe('indents next to text wrap (i49-indent-wrap)', () => {
  const ind = { left: 15, right: 20, first: 10, atWrap: true };
  it('applies both indents away from wrap objects', () => {
    expect(textArea([100, 400], [100, 400], ind, true)).toEqual([125, 380]);
    expect(textArea([100, 400], [100, 400], ind, false)).toEqual([115, 380]);
  });
  it('drops the right indent next to a wrap object on the right', () => {
    expect(textArea([100, 400], [100, 300], ind, false)).toEqual([115, 300]);
  });
  it('adds the first-line indent next to a wrap object on the left, the left indent only when honoured', () => {
    expect(textArea([100, 400], [200, 400], ind, true)).toEqual([225, 380]);
    expect(textArea([100, 400], [200, 400], { ...ind, atWrap: false }, true)).toEqual([210, 380]);
    expect(textArea([100, 400], [200, 400], { ...ind, atWrap: false }, false)).toEqual([200, 380]);
  });
});

describe('which side is ragged', () => {
  it('puts the rag on the left for right-aligned text and spine alignments on the matching page side', () => {
    expect(ragOnLeft('LEFT_ALIGN')).toBe(false);
    expect(ragOnLeft('RIGHT_ALIGN')).toBe(true);
    expect(ragOnLeft(undefined)).toBe(false);
    // Towards the spine: left-aligned on a right-hand page, right-aligned on a left-hand page; away from it the opposite.
    expect(ragOnLeft('TO_BINDING_SIDE', true)).toBe(false);
    expect(ragOnLeft('TO_BINDING_SIDE', false)).toBe(true);
    expect(ragOnLeft('AWAY_FROM_BINDING_SIDE', true)).toBe(true);
    expect(ragOnLeft('AWAY_FROM_BINDING_SIDE', false)).toBe(false);
  });

});

describe('typed hyphens in compounds', () => {
  const text = 'the master-builder and a long-term plan';
  it('keeps every hyphen break when InDesign was not asked', () => {
    const m = itemsFromMeasured([...text], adv(text), { hyphenWidth: 3 });
    expect(m.items.filter((i) => i.type === 'penalty')).toHaveLength(2);
  });
  it('keeps only the hyphen breaks InDesign accepts', () => {
    const m = itemsFromMeasured([...text], adv(text), { hyphenWidth: 3, hardBreaks: (c) => (c === 'master-builder' ? [] : [5]) });
    const boxes = m.items.filter((i) => i.type === 'box').map((b) => (b as { text?: string }).text);
    expect(boxes).toContain('master-builder');
    expect(boxes).toContain('long-');
  });

});

describe('mixedValueStarts (glyph scale left alone, 2026-12-02)', () => {
  it('finds paragraphs whose letters carry more than one scale', () => {
    // Paragraphs start at 0, 10, 20 (length 30). Ranges: 0–14 at 100, 14–16 at 90, 16–30 at 100.
    expect([...mixedValueStarts([0, 14, 16], [100, 90, 100], [0, 10, 20], 30)]).toEqual([10]);
    // One range over all paragraphs: none mixed.
    expect([...mixedValueStarts([0], [100], [0, 10, 20], 30)]).toEqual([]);
    // A change exactly at a paragraph start: neither paragraph mixed.
    expect([...mixedValueStarts([0, 10], [100, 95], [0, 10, 20], 30)]).toEqual([]);
  });
});

describe('itemsFromMeasured with characters outside the Basic Multilingual Plane', () => {
  it('places hyphenation points by character, not by UTF-16 unit', () => {
    // An emoji (two UTF-16 units, one InDesign character) before a word: the cut must still fall between "Haus" and "tür".
    const chars = Array.from('\u{1F600}Haustür');
    const r = itemsFromMeasured(chars, chars.map(() => 5), { hyphenWidth: 3, points: () => [{ index: 4, quality: 'A' }] });
    const boxes = r.items.filter((i) => i.type === 'box').map((i) => (i as { text?: string }).text);
    expect(boxes).toEqual(['\u{1F600}Haus', 'tür']);
  });
  it('drops a point that falls inside a character', () => {
    const chars = Array.from('a\u{1D4B6}bcdef'); // a mathematical letter (one character, two units)
    const r = itemsFromMeasured(chars, chars.map(() => 5), { hyphenWidth: 3, points: () => [{ index: 2, quality: 'A' }, { index: 4, quality: 'A' }] });
    const boxes = r.items.filter((i) => i.type === 'box').map((i) => (i as { text?: string }).text);
    expect(boxes).toEqual(['a\u{1D4B6}b', 'cdef']);
  });
});

describe('line measures beside text wrap (2026-12-04)', () => {
  it('plans a line with no room left at the paragraph measure instead of a negative width', async () => {
    const { lineMeasuresFor } = await import('../src/apply.ts');
    const data = { index: 0, chars: [], advances: [], language: 'English: USA', hyphenWidth: 3, size: 10, leading: 12, measure: 200, columnWidth: 200, firstLineIndent: 0, leftIndent: 0, rightIndent: 0 };
    const slot = (left: number, right: number) => ({ page: 0, baseline: 100, startX: left, columnLeft: left, columnRight: right, columnBounds: [0, 200] as [number, number], size: 10 });
    // Line 2: a wrap box moved the start past the end (the artboard frame of a placed PDF over the whole column).
    const widths = lineMeasuresFor(data, [slot(0, 200), slot(797, 200), slot(50, 200)]);
    expect(widths).toEqual([200, 200, 150]);
  });

  it('plans the first line of a numbered paragraph from where its text starts (ADR-074)', async () => {
    const { lineMeasuresFor } = await import('../src/apply.ts');
    // Hanging indent: left indent 20, first-line indent −20. The number stands in the indent, its text starts at 20.
    const base = { index: 0, chars: [], advances: [], language: 'English: USA', hyphenWidth: 3, size: 10, leading: 12, measure: 180, columnWidth: 200, firstLineIndent: -20, leftIndent: 20, rightIndent: 0 };
    const slot = (startX: number) => ({ page: 0, baseline: 100, startX, columnLeft: 0, columnRight: 200, columnBounds: [0, 200] as [number, number], size: 10 });
    // The solver takes the first-line indent off line 1 itself: 160 − (−20) = 180, from the text start to the edge.
    expect(lineMeasuresFor({ ...base, list: true }, [slot(20), slot(20)])).toEqual([160, 180]);
    // Without the list mark every line gets the paragraph measure (undefined), and the solver plans line 1 as
    // 180 − (−20) = 200 points in a line with 180 of room: the bug.
    expect(lineMeasuresFor(base, [slot(20), slot(20)])).toBeUndefined();
  });
});

describe('value runs (ADR-060)', () => {
  it('joins consecutive paragraphs with the same value, in paragraph order', async () => {
    const { valueRuns } = await import('../src/runs.ts');
    const runs = valueRuns<number>([[3, 0], [1, 0], [2, 0], [5, 10], [6, 10], [8, 10], [4, 0]]);
    expect(runs).toEqual([[1, 4, 0], [5, 6, 10], [8, 8, 10]]);
  });

  it('compares values with the given test and skips repeated or invalid paragraph numbers', async () => {
    const { valueRuns } = await import('../src/runs.ts');
    const same = (a: number, b: number) => Math.abs(a - b) < 0.01;
    expect(valueRuns<number>([[0, 1.001], [1, 1.004], [1, 9], [-1, 3], [2.5, 3]], same)).toEqual([[0, 1, 1.001]]);
  });
});
