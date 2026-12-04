import { describe, expect, it } from 'vitest';
import type { Plan, PlannedLine } from '@flatter/core';
import { bandsFor, mixedValueStarts, mergeBands, ragOnLeft, textArea, checkParagraph, checkStory, itemsFromMeasured, mergePoints, sameWordPoints, toothFor, type LineSlot } from '../src/index.ts';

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

describe('toothFor', () => {
  const slot: LineSlot = { page: 0, baseline: 100, startX: 20, columnRight: 320, gutter: 12, size: 10 };
  const line = (kind: PlannedLine['kind'], steerWidth: number) => ({ kind, steerWidth }) as PlannedLine;

  it('places a thin tooth from the steering width to just past the column edge', () => {
    const t = toothFor(line('band', 250), slot, 0, 3)!;
    expect(t.bounds[1]).toBe(270);
    expect(t.bounds[3]).toBe(322);
    expect(t.bounds[2] - t.bounds[0]).toBeCloseTo(0.1);
    expect((t.bounds[0] + t.bounds[2]) / 2).toBeCloseTo(100 - 2.25);
    expect(t).toMatchObject({ paragraph: 0, line: 3 });
  });

  it('never reaches more than half the gutter into the next column', () => {
    expect(toothFor(line('band', 250), { ...slot, gutter: 2 }, 0, 0)!.bounds[3]).toBeCloseTo(320.9);
  });

  it('skips last lines and forced lines', () => {
    expect(toothFor(line('last', 100), slot, 0, 0)).toBeUndefined();
    expect(toothFor(line('forced', 100), slot, 0, 0)).toBeUndefined();
  });

  it('parks the tooth of a line steered to the full measure just outside the column', () => {
    const t = toothFor(line('band', 300), slot, 0, 0)!;
    expect(t.bounds[1]).toBeGreaterThan(slot.columnRight);
    // Columns that touch leave no room outside: no tooth.
    expect(toothFor(line('band', 300), { ...slot, gutter: 0 }, 0, 0)).toBeUndefined();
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
    expect(checkStory({ opticalMarginAlignment: true, ignoresWrap: true, wrapOnlyBeneath: true, controlLayerNotOnTop: true, overset: false })).toHaveLength(3);
    expect(checkStory({ opticalMarginAlignment: false, ignoresWrap: false, wrapOnlyBeneath: true, controlLayerNotOnTop: false, overset: false })).toEqual([]);
  });
});

describe('bandsFor', () => {
  const slot = (page: number, baseline: number, startX = 40): LineSlot => ({ page, baseline, startX, columnRight: 240, gutter: 12, size: 10 });
  const plan = (available: number[]) =>
    // Measure 200: a line with less available width has that much first-line indent.
    ({ params: { band: 10, flatterzone: 30, measure: 200 }, lines: available.map((a) => ({ available: a, indent: 200 - a })) }) as unknown as Plan;

  it('draws a long and a short strip per stretch of lines in one column', () => {
    const bands = bandsFor(plan([200, 200, 200]), [slot(0, 100), slot(0, 112), slot(0, 124)], 12);
    expect(bands).toHaveLength(2);
    expect(bands[0]).toMatchObject({ kind: 'long', page: 0 });
    // Measure ends at 40 + 200: long band 230–240, short band 200–210.
    expect(bands[0]!.bounds[1]).toBeCloseTo(230);
    expect(bands[0]!.bounds[3]).toBeCloseTo(240);
    expect(bands[1]!.bounds[1]).toBeCloseTo(200);
    expect(bands[1]!.bounds[3]).toBeCloseTo(210);
    // From above the first line to below the last.
    expect(bands[0]!.bounds[0]).toBeLessThan(100 - 8);
    expect(bands[0]!.bounds[2]).toBeGreaterThan(124);
  });

  it('starts new strips in the next frame and leaves out overset lines', () => {
    const bands = bandsFor(plan([200, 200, 200, 200]), [slot(0, 100), slot(0, 112), slot(1, 50), undefined], 12);
    expect(bands.map((b) => `${b.kind}@${b.page}`)).toEqual(['long@0', 'short@0', 'long@1', 'short@1']);
  });

  it('scales the strips with a wider frame', () => {
    // Line 3 sits in a frame twice as wide: zone and band double.
    const wide = { params: { band: 10, flatterzone: 30, measure: 200 }, lines: [200, 200, 400].map((a) => ({ available: a, indent: 0 })) } as unknown as Plan;
    const bands = bandsFor(wide, [slot(0, 100), slot(0, 112), { ...slot(1, 50), columnRight: 440 }], 12);
    expect(bands[2]!.bounds[3]).toBeCloseTo(440);
    expect(bands[2]!.bounds[3] - bands[2]!.bounds[1]).toBeCloseTo(20);
    expect(bands[3]!.bounds[3]).toBeCloseTo(440 - 60);
  });

  it('draws nothing for a paragraph without rag lines (a one-line heading)', () => {
    const heading = { params: { band: 10, flatterzone: 30, measure: 200 }, lines: [{ available: 200, indent: 0, kind: 'last' }] } as unknown as Plan;
    expect(bandsFor(heading, [slot(0, 100)], 12)).toEqual([]);
  });

  it('uses each line\'s own start, so a first-line indent does not shift the measure', () => {
    // First line indented by 10: starts at 50 with 190 available; the measure still ends at 240.
    const bands = bandsFor(plan([190, 200]), [slot(0, 100, 50), slot(0, 112, 40)], 12);
    expect(bands[0]!.bounds[3]).toBeCloseTo(240);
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

  it('mirrors teeth and strips for right-aligned text', () => {
    const slot: LineSlot = { page: 0, baseline: 100, startX: 40, columnLeft: 40, columnRight: 240, gutter: 12, size: 10 };
    const line = { kind: 'band', available: 200, steerWidth: 150, indent: 0 } as never;
    const t = toothFor(line, slot, 0, 1, { ragLeft: true, indentAfterWrap: 5 })!;
    // The text may run from 240 - 150 = 90; with 5 pt of indent after the wrap the tooth ends at 85, outside the column on the left.
    expect(t.bounds[3]).toBeCloseTo(85);
    expect(t.bounds[1]).toBeLessThan(40);
    const plan = { params: { band: 10, flatterzone: 30, measure: 200 }, lines: [{ available: 200, indent: 0 }] } as unknown as Plan;
    const [long, short] = bandsFor(plan, [slot], 12, 'RIGHT_ALIGN');
    expect([long!.bounds[1], long!.bounds[3]]).toEqual([40, 50]);
    expect([short!.bounds[1], short!.bounds[3]]).toEqual([70, 80]);
  });
});

describe('mergeBands', () => {
  const band = (kind: 'long' | 'short', column: number | undefined, top: number, bottom: number, left = 200, right = 240, page = 0) => ({ page, kind, column, bounds: [top, left, bottom, right] as [number, number, number, number] });

  it('joins the strips of one column into one per kind', () => {
    const merged = mergeBands([band('long', 0, 90, 130), band('short', 0, 90, 130, 170, 180), band('long', 0, 140, 200), band('short', 0, 140, 200, 170, 180)]);
    expect(merged.map((b) => `${b.kind} ${b.bounds[0]}-${b.bounds[2]}`)).toEqual(['long 90-200', 'short 90-200']);
  });

  it('keeps other columns, pages, edges and unknown columns apart', () => {
    const merged = mergeBands([band('long', 0, 90, 130), band('long', 1, 90, 130), band('long', 0, 140, 200, 210), band('long', undefined, 90, 130), band('long', undefined, 140, 200), band('long', 0, 90, 130, 200, 240, 1)]);
    expect(merged).toHaveLength(6);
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
  it('finds the same point in every occurrence of a word', () => {
    const t = 'a master-builder, the master-builder and long-term';
    const m = itemsFromMeasured([...t], adv(t), { hyphenWidth: 3 });
    const pens = m.items.map((it, k) => (it.type === 'penalty' ? k : -1)).filter((k) => k >= 0);
    expect(sameWordPoints(m.items, pens[0]!)).toEqual([pens[0], pens[1]]);
    expect(sameWordPoints(m.items, pens[2]!)).toEqual([pens[2]]);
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
    const slot = (left: number, right: number) => ({ page: 0, baseline: 100, startX: left, columnLeft: left, columnRight: right, columnBounds: [0, 200] as [number, number], gutter: 0, size: 10 });
    // Line 2: a wrap box moved the start past the end (the artboard frame of a placed PDF over the whole column).
    const widths = lineMeasuresFor(data, [slot(0, 200), slot(797, 200), slot(50, 200)]);
    expect(widths).toEqual([200, 200, 150]);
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
