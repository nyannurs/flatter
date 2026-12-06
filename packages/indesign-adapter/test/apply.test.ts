import { createHyphenator } from '@flatter/hyphenation';
import { describe, expect, it } from 'vitest';
import { compatibilityAlarms, steeringFailed, type ApplyResult } from '../src/index.ts';
import { bakeOnFake, FakeInDesign } from './fake-indesign.ts';

const DE = [
  'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt.',
  'In der Wachstube des alten Rathauses lagen die Druckerzeugnisse der vergangenen Woche auf einem Stapel: Flugblätter, Programmhefte und ein dünnes Verzeichnis der Ausstellungen im Staubecken der ehemaligen Mühle.',
  'Die Rechtschreibreform von 2006 hat das Trennen in einigen Punkten vereinfacht. Das ck bleibt zusammen, das st darf getrennt werden, und bei Zusammensetzungen wie Schifffahrt bleiben alle drei Konsonanten erhalten.',
];
const de = createHyphenator({ language: 'de' });
const ourSafe = (w: string) => de.classify(w).filter((p) => p.quality === 'A' || p.quality === 'B').map((p) => p.index);

/** Hyphenation points the plan used: [word, letters before the hyphen], from a line ending in a hyphen and the next line. */
function plannedHyphens(r: ApplyResult): [string, number][] {
  const out: [string, number][] = [];
  for (const p of r.paragraphs) {
    p.plan.lines.forEach((l, i) => {
      const next = p.plan.lines[i + 1];
      if (!l.endsWithHyphen || !next) return;
      const prefix = (l.text.trimEnd().replace(/-$/, '').match(/\p{L}+$/u) ?? [''])[0];
      const suffix = (next.text.trimStart().match(/^\p{L}+/u) ?? [''])[0];
      if (prefix && suffix) out.push([prefix + suffix, prefix.length]);
    });
  }
  return out;
}

describe('a forced line break at the paragraph end', () => {
  it('counts the empty last line as set as planned', () => {
    const fake = new FakeInDesign([`${DE[0]}\n`, DE[1]!], { measure: 240, accepts: ourSafe });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
  });
});

describe('right-aligned text (ADR-037)', () => {
  it('sets right-aligned paragraphs as planned', () => {
    for (const measure of [220, 260]) {
      const fake = new FakeInDesign(DE, { measure, accepts: ourSafe, alignments: ['RIGHT_ALIGN', 'LEFT_ALIGN', 'RIGHT_ALIGN'] });
      const r = bakeOnFake(fake);
      expect(r.linesAsPlanned, `measure ${measure}`).toBe(r.linesPlanned);
    }
  });
});

describe('planning against a greedy composer', () => {
  it('sets every line as planned when the plan is written as fixed breaks', () => {
    for (const measure of [220, 260, 300]) {
      const fake = new FakeInDesign(DE, { measure, accepts: ourSafe });
      const r = bakeOnFake(fake);
      expect(r.linesAsPlanned, `measure ${measure}`).toBe(r.linesPlanned);
      expect(r.paragraphs.every((p) => p.steered)).toBe(true);
    }
  });

  it('plans from our own points alone when probing is unavailable (mergePoints without InDesign\'s list)', () => {
    const fake = new FakeInDesign(DE, { measure: 240, accepts: ourSafe, probing: false });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
    // The words were asked for, but InDesign had no answer: no probe check, no alarm.
    expect(fake.probes.length).toBeGreaterThan(0);
    expect(r.probeCheck).toEqual({ checked: 0, empty: 0 });
    expect(compatibilityAlarms(r)).toEqual([]);
    expect(plannedHyphens(r).length).toBeGreaterThan(0);
  });

  it('never plans a point InDesign refuses when probing is available', () => {
    // The fake dictionary refuses every second of our points.
    const accepts = (w: string) => ourSafe(w).filter((_, i) => i % 2 === 1);
    for (const measure of [220, 260, 300]) {
      const fake = new FakeInDesign(DE, { measure, accepts });
      const r = bakeOnFake(fake);
      expect(r.linesAsPlanned).toBe(r.linesPlanned);
      for (const [word, at] of plannedHyphens(r)) expect(accepts(word), `${word} at ${at}`).toContain(at);
    }
  });

  it('sets every line as planned with space before paragraphs', () => {
    const fake = new FakeInDesign(DE, { measure: 240, accepts: ourSafe, spaceBefore: 6 });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
  });

  it('continues the rhythm across paragraphs when asked', () => {
    const fake = new FakeInDesign(DE, { measure: 260, accepts: ourSafe });
    const r = bakeOnFake(fake, { continuous: true });
    for (let i = 1; i < r.paragraphs.length; i++) {
      const prev = r.paragraphs[i - 1]!.plan.lines.at(-1)!;
      expect(r.paragraphs[i]!.plan.lines[0]!.role).not.toBe(prev.role);
    }
  });
});

describe('tracking rescue', () => {
  it('writes the planned tracking so tracked lines also break as planned', () => {
    let tracked = 0;
    for (const measure of [200, 210, 220, 230, 240]) {
      const fake = new FakeInDesign(DE, { measure, accepts: ourSafe });
      const r = bakeOnFake(fake, { tracking: { enabled: true, max: 5 } });
      tracked += r.trackedLines;
      expect(r.linesAsPlanned, `measure ${measure}`).toBe(r.linesPlanned);
    }
    expect(tracked).toBeGreaterThan(0);
  });
});

describe('precise tracking with word spaces (ADR-015)', () => {
  it('tracks letters and word spaces, and every line still breaks as planned', () => {
    let spaced = 0;
    for (const measure of [200, 220, 240]) {
      const fake = new FakeInDesign(DE, { measure, accepts: ourSafe });
      const r = bakeOnFake(fake, { tracking: { enabled: true, mode: 'precise', max: 10 }, wordSpaceShare: 0.3 });
      spaced += r.spacedLines;
      expect(r.linesAsPlanned, `measure ${measure}`).toBe(r.linesPlanned);
      // Each spaced line's word spaces carry its letter tracking plus its word-space tracking.
      for (const p of r.paragraphs) {
        const track = fake.tracking.get(p.index) ?? [];
        const text = [...fake.text(p.index)];
        const spaceValues = new Set(track.filter((_, k) => text[k] === ' ').map((v) => v.toFixed(4)));
        for (const l of p.plan.lines.filter((x) => x.wordSpace !== 0)) expect(spaceValues.has((l.tracking + l.wordSpace).toFixed(4)), l.text).toBe(true);
      }
    }
    expect(spaced).toBeGreaterThan(0);
  });
});

describe('typed hyphens InDesign will not break after', () => {
  // Like "master-builder" with hyphenation on: the composer never breaks after "master-".
  // Long compounds: breaking at the typed hyphen is often the only good break.
  const text = Array.from({ length: 10 }, () => 'Der Schifffahrtsgesellschafts-Vorsitzende und die Donaudampfschiffahrts-Kapitäne trafen sich').join(' ');
  const refuses = (c: string) => c.startsWith('Schifffahrtsgesellschafts') || c.startsWith('Donaudampfschiffahrts');

  it('probes compounds and never plans the refused break', () => {
    const fake = new FakeInDesign([text], { measure: 260, accepts: ourSafe, probing: true, refusesAfterHyphen: refuses });
    const r = bakeOnFake(fake, {});
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
    expect(r.paragraphs[0]!.plan.lines.some((l) => /(gesellschafts|schiffahrts)-$/.test(l.text))).toBe(false);
  });
});

describe('paragraph indents', () => {
  it('plans the lines narrower by the indents, the first line also by its own, and every line is set as planned', () => {
    const fake = new FakeInDesign(DE, { measure: 260, accepts: ourSafe, leftIndent: 20, rightIndent: 10, firstLineIndent: 15 });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
    for (const p of r.paragraphs) {
      expect(p.plan.lines[0]!.indent).toBe(15);
      expect(p.plan.lines.every((l) => l.available + l.indent === 230)).toBe(true);
      expect(p.plan.lines.slice(1).every((l) => l.indent === 0)).toBe(true);
    }
  });
});

describe('threaded frames of different widths', () => {
  it('plans each line at the width of the frame it sits in', () => {
    for (const [line, wide] of [[4, 330], [6, 160], [9, 300]] as const) {
      const fake = new FakeInDesign(DE, { measure: 220, accepts: ourSafe, frameFrom: { line, measure: wide } });
      const r = bakeOnFake(fake, {});
      // Lines in the second frame were planned for its width.
      const lines = r.paragraphs.flatMap((p) => p.plan.lines);
      expect(lines.slice(0, Math.min(line, lines.length)).every((l) => l.available + l.indent === 220), `before line ${line}`).toBe(true);
      expect(lines.slice(line).some((l) => l.available + l.indent === wide), `after line ${line}`).toBe(true);
    }
  });
});

describe('compatibility alarms', () => {
  // Lower-case long words with safe points, as German text has plenty of.
  const text = ['die verschiedensten unterschiedlichen zusammenhänge entstehen nachträglich durch verantwortungsvolle überlegungen und gemeinsame entscheidungen über wirtschaftliche bedingungen, sowie durch regelmäßige veranstaltungen mit ausgezeichneten teilnehmern aus benachbarten gemeinden und landwirtschaftlichen betrieben, die gelegentlich erhebliche schwierigkeiten bereiten'];

  it('stay quiet when InDesign behaves as expected', () => {
    const r = bakeOnFake(new FakeInDesign(text, { measure: 220, accepts: ourSafe }), {});
    expect(r.probeCheck.checked).toBeGreaterThan(10);
    expect(compatibilityAlarms(r)).toEqual([]);
  });

  it('report InDesign giving no hyphenation points', () => {
    const r = bakeOnFake(new FakeInDesign(text, { measure: 220, accepts: () => [] }), {});
    expect(compatibilityAlarms(r).join(' ')).toMatch(/no hyphenation points/);
  });
});

describe('overset stories', () => {
  it('plans an overset story and reports its overset lines', () => {
    const fake = new FakeInDesign(DE, { measure: 260, accepts: ourSafe, maxLines: 10 });
    const r = bakeOnFake(fake);
    expect(r.oversetLines).toBeGreaterThan(0);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
  });
});

describe('paragraphs with unusual content', () => {
  // A big story with several paragraph styles crashed (designer's report, 2026-10-28): a paragraph that starts with a
  // forced line break plans an empty first line.
  const long = 'Ein guter Flattersatz entsteht nicht von selbst und braucht viel Pflege bei jedem einzelnen Wort';
  const cases: Record<string, string> = {
    'forced break first': '\u2028' + long,
    'forced break last': long + '\u2028',
    'two forced breaks': long + '\u2028\u2028' + long,
    'only forced breaks': '\u2028\u2028',
    'only spaces': '     ',
    'only no-break spaces': '\u00a0\u00a0',
    'only tabs': '\t\t',
    'spaces first': '   ' + long,
    'two characters': 'ab',
  };
  for (const [name, text] of Object.entries(cases)) {
    it(`does not fail on a paragraph with ${name}`, () => {
      const fake = new FakeInDesign([long + ' ' + long, text, long], { measure: 200, accepts: ourSafe });
      const r = bakeOnFake(fake, { tracking: { enabled: true, mode: 'precise', max: 5 }, wordSpaceShare: 0.25 });
      expect(r.paragraphs.length).toBeGreaterThan(0);
    });
  }

  it('sets the lines of a paragraph that starts with a forced line break as planned', () => {
    const fake = new FakeInDesign(['\u2028' + long + ' ' + long], { measure: 200, accepts: ourSafe });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
  });
});

describe('discretionary line breaks', () => {
  it('lets a URL break after a discretionary line break, without a hyphen', () => {
    const url = 'Mehr unter https://www.example.org/\u200bverzeichnis/\u200bausstellungen/\u200b2026/\u200bstaubecken-der-muehle im Netz und noch etwas mehr Text danach.';
    const fake = new FakeInDesign([url], { measure: 160, accepts: ourSafe });
    const r = bakeOnFake(fake);
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
    const ends = r.paragraphs[0]!.plan.lines.map((l) => l.text);
    expect(ends.some((t) => /\/\u200b$/.test(t.trimEnd()))).toBe(true);
    expect(r.paragraphs[0]!.plan.lines.every((l) => !l.endsWithHyphen || !/\u200b$/.test(l.text))).toBe(true);
  });
});

describe('the check for lines not set as planned', () => {
  it('still notices a failed story when one paragraph has a tab', () => {
    const para = (unsupported: string[], visibleLines: number, linesAsPlanned: number) => ({ unsupported, visibleLines, linesAsPlanned }) as unknown as ApplyResult['paragraphs'][number];
    const r = { paragraphs: [para(['tab'], 5, 5), para([], 20, 4)], linesPlanned: 25, linesAsPlanned: 9 } as unknown as ApplyResult;
    expect(steeringFailed(r)).toBe(true);
    expect(compatibilityAlarms({ ...r, probeCheck: { checked: 0, empty: 0 } })[0]).toContain('only 4 of 20');
    const fine = { paragraphs: [para(['tab'], 5, 0), para([], 20, 20)], linesPlanned: 25, linesAsPlanned: 20 } as unknown as ApplyResult;
    expect(steeringFailed(fine)).toBe(false);
  });
});
