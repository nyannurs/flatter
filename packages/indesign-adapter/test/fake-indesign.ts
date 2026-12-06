/**
 * A tiny stand-in for InDesign's Single-line Composer, enough to test planning in Node: greedy line breaking,
 * InDesign's squeeze tolerance (spike S2), a dictionary that may refuse points, and the fixed line breaks and tracking
 * Flatter writes into the text (bake, as Preview and Apply to whole story do).
 */
import { FlatterSession, paragraphLanguages, type ApplyResult, type ApplySettings, type LanguageRun, type LineSlot, type ParagraphData, type Port, type ReadLine, type TrackingSpan } from '../src/index.ts';

export interface FakeOptions {
  measure: number;
  size?: number;
  leading?: number;
  language?: string;
  /** Points the fake dictionary accepts in a word (break before word[index]), probed in this language. */
  accepts: (word: string, language: string) => number[];
  /** Language runs per paragraph (paragraph-relative); paragraphs without runs are in `language`. */
  runs?: (LanguageRun[] | undefined)[];
  /** Whether probing is available (spike S3). */
  probing?: boolean;
  /** Squeeze tolerance: a line may be this much wider than allowed. */
  tolerance?: number;
  /** Space before each paragraph in points. */
  spaceBefore?: number;
  /** Lines that fit in the frame; later lines are overset. */
  maxLines?: number;
  /** A second, threaded frame of another width: from this line of the story on, lines have this measure. */
  frameFrom?: { line: number; measure: number };
  /** Columns of this many lines side by side (a story through many columns); no space before at a column top. */
  columnLines?: number;
  /** Paragraph indents in points (2026-12-06): `measure` is the column width, the lines are narrower by the indents. */
  leftIndent?: number;
  rightIndent?: number;
  firstLineIndent?: number;
  /** InDesign's "Hyphenate Across Column": false = the last line of a column never hyphenates. */
  hyphenateAcrossColumns?: boolean;
  /** Compounds whose typed hyphen InDesign will not break after (like "master-builder" with hyphenation on). */
  refusesAfterHyphen?: (compound: string, at: number) => boolean;
  /** Justification per paragraph (default LEFT_ALIGN); RIGHT_ALIGN is ragged on the left. */
  alignments?: string[];
}

const HYPHEN = 3;
// A hyphen is as wide as the hyphen width Flatter measures, so a written hyphen takes the room the plan gave it.
const advance = (c: string) => (c === '-' ? HYPHEN : c === ' ' ? 2.5 : /[il.,:;'’!]/.test(c) ? 2.5 : /[mwMW]/.test(c) ? 7.5 : 5);

export class FakeInDesign implements Port {
  compositions = 0;
  /** Tracking units per paragraph and character (1/1000 em). */
  tracking = new Map<number, number[]>();
  private texts: string[];
  private readonly o: Required<Omit<FakeOptions, 'spaceBefore' | 'frameFrom' | 'runs' | 'columnLines' | 'hyphenateAcrossColumns' | 'alignments'>> & { alignments?: string[]; spaceBefore: number; frameFrom?: { line: number; measure: number }; runs?: (LanguageRun[] | undefined)[]; columnLines?: number; hyphenateAcrossColumns?: boolean };
  /** Every probe call: the language asked for (undefined = the paragraph's) and the words. */
  probes: { language: string | undefined; words: string[] }[] = [];

  constructor(texts: string[], o: FakeOptions) {
    // A copy: bake writes breaks into it, and the caller's texts are reused by other tests.
    this.texts = [...texts];
    this.o = { size: 10, leading: 13, language: 'German: 2006 Reform', probing: true, tolerance: 0.1, spaceBefore: 0, leftIndent: 0, rightIndent: 0, firstLineIndent: 0, ...o };
  }

  /** The room a line has: the column (or the second frame) minus the indents, the first line also minus its own. */
  private lineMeasure(storyLine: number, line: number): number {
    const column = this.o.frameFrom && storyLine >= this.o.frameFrom.line ? this.o.frameFrom.measure : this.o.measure;
    return column - this.o.leftIndent - this.o.rightIndent - (line === 0 ? this.o.firstLineIndent : 0);
  }

  paragraphs(): ParagraphData[] {
    return this.texts.map((t, index) => ({
      index,
      chars: [...t],
      advances: [...t].map(advance),
      ...(this.o.runs?.[index] ? (({ language, runs }) => ({ language, ...(runs ? { languages: runs } : {}) }))(paragraphLanguages(this.o.runs[index]!, [...t], 0)) : { language: this.o.language }),
      hyphenWidth: HYPHEN,
      size: this.o.size,
      leading: this.o.leading,
      measure: this.o.measure - this.o.leftIndent - this.o.rightIndent,
      columnWidth: this.o.measure,
      firstLineIndent: this.o.firstLineIndent,
      leftIndent: this.o.leftIndent,
      rightIndent: this.o.rightIndent,
      spaceBefore: index > 0 ? this.o.spaceBefore : 0,
      spaceAfter: 0,
      ...(this.o.hyphenateAcrossColumns !== undefined ? { hyphenateAcrossColumns: this.o.hyphenateAcrossColumns } : {}),
      ...(this.o.alignments?.[index] ? { alignment: this.o.alignments[index] } : {}),
    }));
  }

  overset(): boolean {
    return this.o.maxLines !== undefined && this.allLines().length > this.o.maxLines;
  }

  probe(words: readonly string[], paragraph: ParagraphData, language?: string): Map<string, number[]> | undefined {
    this.probes.push({ language, words: [...words] });
    if (!this.o.probing) return undefined;
    return new Map(words.map((w) => [w, w.includes('-') ? this.hyphenBreaks(w) : this.o.accepts(w, language ?? paragraph.language)]));
  }

  private hyphenBreaks(compound: string): number[] {
    const out: number[] = [];
    Array.from(compound).forEach((c, i) => {
      if (c === '-' && i > 0 && !this.o.refusesAfterHyphen?.(compound, i + 1)) out.push(i + 1);
    });
    return out;
  }

  /** A paragraph's text as it is now (with the breaks written by bake). */
  text(paragraph: number): string {
    return this.texts[paragraph]!;
  }

  /**
   * What Preview and Apply to whole story write (FlatterSession.bakeList): each paragraph's tracking, then a forced line
   * break (after a hyphen where the line ends inside a word) where every planned line ends.
   */
  bake(list: readonly { index: number; spans: readonly TrackingSpan[]; breaks: readonly { at: number; hyphen: boolean }[] }[]): void {
    for (const p of list) {
      const chars = [...this.texts[p.index]!];
      const track = new Array<number>(chars.length).fill(0);
      for (const s of p.spans) for (let k = s.from; k < s.to; k++) track[k] = s.units;
      for (const b of [...p.breaks].sort((x, y) => y.at - x.at)) {
        const inserted = b.hyphen ? ['-', '\n'] : ['\n'];
        chars.splice(b.at, 0, ...inserted);
        track.splice(b.at, 0, ...inserted.map(() => 0));
      }
      this.texts[p.index] = chars.join('');
      this.tracking.set(p.index, track);
    }
  }

  readLines(): ReadLine[] {
    this.compositions++;
    const all = this.allLines();
    return this.o.maxLines === undefined ? all : all.slice(0, this.o.maxLines);
  }

  private allLines(): ReadLine[] {
    const out: ReadLine[] = [];
    let y = 0;
    let storyLine = 0;
    // Columns: a line fits while its baseline plus 0.3 of the type size stays above the column's bottom.
    const columnLines = this.o.columnLines;
    const bottom = columnLines ? this.o.leading * columnLines + 0.3 * this.o.size : undefined;
    let column = 0;
    let atTop = true;
    this.texts.forEach((text, paragraph) => {
      const chars = [...text];
      let start = 0;
      let line = 0;
      // A forced line break at the paragraph end leaves an empty last line, as in InDesign (it holds only the return).
      const forcedEnd = /[\n\u2028]$/.test(text);
      while (start < chars.length || (forcedEnd && line > 0 && start === chars.length)) {
        let baseline = atTop ? this.o.leading : y + this.o.leading + (line === 0 && paragraph > 0 ? this.o.spaceBefore : 0);
        if (bottom !== undefined && !atTop && baseline + 0.3 * this.o.size > bottom) {
          column++;
          baseline = this.o.leading;
        }
        atTop = false;
        const measure = this.o.frameFrom && storyLine >= this.o.frameFrom.line ? this.o.frameFrom.measure : this.o.measure;
        const x0 = columnLines ? column * (this.o.measure + 10) : 0;
        const slot: LineSlot = {
          page: 0, baseline, startX: x0 + this.o.leftIndent + (line === 0 ? this.o.firstLineIndent : 0), columnLeft: x0, columnRight: x0 + measure, size: this.o.size,
          ...(this.o.maxLines !== undefined ? { limit: this.o.leading * this.o.maxLines } : bottom !== undefined ? { limit: bottom } : {}),
          ...(columnLines ? { column, columnBounds: [x0, x0 + measure] as [number, number] } : {}),
        };
        if (start >= chars.length) {
          out.push({ paragraph, line, lastVisible: chars.length, hyphenated: false, slot });
          storyLine++;
          y = baseline;
          break;
        }
        const max = this.lineMeasure(storyLine, line);
        const track = this.tracking.get(paragraph) ?? [];
        // The last line of a column: no line below it fits.
        const lastInColumn = bottom !== undefined && baseline + this.o.leading + 0.3 * this.o.size > bottom;
        const noHyphen = lastInColumn && this.o.hyphenateAcrossColumns === false;
        const { end, hyphenated } = this.breakLine(chars, start, max, (k) => advance(chars[k]!) + ((track[k] ?? 0) * this.o.size) / 1000, noHyphen);
        let last = end - 1;
        while (last > start && /\s/.test(chars[last]!)) last--;
        out.push({ paragraph, line, lastVisible: last, hyphenated, slot });
        start = end;
        while (start < chars.length && chars[start] === ' ') start++;
        line++;
        storyLine++;
        y = baseline;
      }
    });
    return out;
  }

  /** Greedy: the last break that fits within max (+ tolerance). Returns one past the line's last character. */
  private breakLine(chars: string[], start: number, max: number, adv: (k: number) => number, noHyphen = false): { end: number; hyphenated: boolean } {
    const limit = max + this.o.tolerance;
    let width = 0;
    let best: { end: number; hyphenated: boolean } | undefined;
    let wordStart = start;
    for (let k = start; k < chars.length; k++) {
      const c = chars[k]!;
      if (c === '\n' || c === '\u2028') return { end: k + 1, hyphenated: false };
      // After a discretionary line break (U+200B), no hyphen.
      if (k > start && chars[k - 1] === '\u200b' && width <= limit) best = { end: k, hyphenated: false };
      if (c === ' ') {
        if (width <= limit) best = { end: k, hyphenated: false };
        else break;
        wordStart = k + 1;
        // Spaces before a forced line break hang past the edge, as in InDesign: no width.
        let j = k;
        while (chars[j] === ' ') j++;
        if (chars[j] === '\n' || chars[j] === '\u2028') continue;
      } else if (k > wordStart && chars[k - 1] === '-' && /\p{L}/u.test(c) && /\p{L}/u.test(chars[k - 2] ?? '')) {
        // After a typed hyphen in a compound, unless this compound refuses it.
        let a = wordStart;
        let e = k;
        while (e < chars.length && /[\p{L}-]/u.test(chars[e]!)) e++;
        while (a < k && !/\p{L}/u.test(chars[a]!)) a++;
        const compound = chars.slice(a, e).join('');
        if (width <= limit && !this.o.refusesAfterHyphen?.(compound, k - a)) best = { end: k, hyphenated: false };
      } else if (k > wordStart) {
        // Hyphenation point before chars[k]?
        const wordEnd = (() => { let e = k; while (e < chars.length && /\p{L}/u.test(chars[e]!)) e++; return e; })();
        const word = chars.slice(wordStart, wordEnd).join('');
        if (!noHyphen && /^\p{L}+$/u.test(word) && this.o.accepts(word, this.o.language).includes(k - wordStart) && width + HYPHEN <= limit) best = { end: k, hyphenated: true };
      }
      width += adv(k);
      if (width > limit && best) return best;
    }
    if (width <= limit) return { end: chars.length, hyphenated: false };
    return best ?? { end: Math.max(start + 1, chars.length), hyphenated: false };
  }
}

/**
 * Plan a fake story and write the plan into it, as Preview and Apply to whole story do: a paragraph is set as planned
 * when the composer sets exactly the planned number of lines (each planned line ends at a written break).
 */
export function bakeOnFake(fake: FakeInDesign, settings: ApplySettings = {}): ApplyResult {
  const session = new FlatterSession(fake);
  session.prepare(settings);
  session.plan(settings);
  const planned = session.result();
  fake.bake(session.bakeList());
  const lines = fake.readLines();
  const overset = fake.overset();
  const paragraphs = planned.paragraphs.map((p) => {
    const got = lines.filter((l) => l.paragraph === p.index).length;
    const planned = p.plan.lines.length;
    // Overset: the visible lines of the last paragraph shown are what can be compared.
    const ok = got === planned || (overset && got < planned && p.index === lines[lines.length - 1]?.paragraph);
    return { ...p, steered: ok, visibleLines: got, linesAsPlanned: ok ? got : 0 };
  });
  const linesPlanned = paragraphs.reduce((n, p) => n + p.visibleLines, 0);
  return { ...planned, paragraphs, linesPlanned, linesAsPlanned: paragraphs.reduce((n, p) => n + p.linesAsPlanned, 0) };
}
