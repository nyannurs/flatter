/**
 * Planning (plan §3, §6.2): measure → hyphenation points → solve every paragraph against the lines read back (frame
 * widths, columns). What the plan writes into the text (fixed breaks, tracking, scale) comes from bakeList; dom.ts
 * writes it and reads the lines back.
 */
import { defaultFlatterzone, estimateCharsPerLine, NARROW_COLUMN_CHARS, opposite, solveParagraph, type FlatterSettings, type HyphenClass, type Item, type Plan, type Role } from '@flatter/core';
import { createHyphenator, createSenseRule, type Hyphenator, type HyphenLanguage } from '@flatter/hyphenation';
import { textArea, type LineSlot } from './geometry.ts';
import { itemsFromMeasured, mergePoints, type MeasuredParagraph } from './items.ts';
import { predictSlots, type FlowParagraph } from './flow.ts';
import { isNoLanguage, languageOf, localeOf, MIXED_LANGUAGES } from './languages.ts';
import type { ParagraphData, Port, ReadLine, TrackingSpan } from './port.ts';

export interface ApplySettings extends Omit<FlatterSettings, 'measure' | 'language' | 'firstLineIndent' | 'startRole'> {
  /**
   * Flatterzone in ems of each paragraph's type size (panel slider "Rag depth", 2026-12-06). Overrides zoneShare and
   * flatterzone. Never more than ZONE_MAX_SHARE of the measure.
   */
  zoneEm?: number;
  /**
   * Rag depth from each paragraph's column width (ADR-078, the panel's default since 2026-12-09): a sixth of the measure, a
   * seventh in a narrow column. Overrides zoneEm, zoneShare and flatterzone.
   */
  zoneAuto?: boolean;
  /** Band in ems of each paragraph's type size (panel slider "Line-end range"). Overrides bandShare and band. */
  bandEm?: number;
  /** Flatterzone as a share of each paragraph's measure (panel sliders before 2026-12-06; kept for stored settings). */
  zoneShare?: number;
  /** Band as a share of the Flatterzone (panel sliders before 2026-12-06; kept for stored settings). */
  bandShare?: number;
  /**
   * Letters that stay before a hyphen and go to the next line (panel: hyphenation settings, ADR-080). Defaults 2 and 3,
   * the hard floors, for records saved before 2026-12-09; the panel's defaults are 3 and 4.
   */
  minBefore?: number;
  minAfter?: number;
  /** Forssman's emergency rule: one letter fewer before the hyphen, only when the strict rhythm needs it (ADR-080). */
  emergencyHyphens?: boolean;
  /** Continue the long/short rhythm across paragraphs. */
  continuous?: boolean;
  /** Sinneinheiten penalties; default on for German, off for English. */
  sense?: boolean;
  /**
   * Precise tracking: largest change of a word space, as a share of the paragraph's space width
   * (panel slider, e.g. 0.3 = ±30 %). Converted per paragraph into tracking.wordSpaceMax (ADR-015).
   */
  wordSpaceShare?: number;
  /**
   * Precise tracking: largest narrowing of a word space, as a share of its width (2026-12-03: minimum word spacing,
   * e.g. 0.15 = down to 85 %). Undefined: the same as wordSpaceShare. Converted into tracking.wordSpaceMin.
   */
  wordSpaceMinShare?: number;
}

export interface ParagraphResult {
  index: number;
  plan: Plan;
  /** Every planned line was set by InDesign exactly as planned. */
  steered: boolean;
  unsupported: string[];
  /** Lines of the plan that are visible in a frame; the rest are overset. */
  visibleLines: number;
  /** Visible lines InDesign set as planned. */
  linesAsPlanned: number;
  /** The first line InDesign did not set as planned, for diagnosis. */
  mismatch?: {
    line: number;
    planned: { lastVisible: number; hyphen: boolean; width: number; text: string };
    got?: { lastVisible: number; hyphenated: boolean; width: number; text: string };
    slotGot?: LineSlot;
  };
}

export interface ApplyResult {
  paragraphs: ParagraphResult[];
  linesPlanned: number;
  linesAsPlanned: number;
  /** Lines given tracking (Laufweite) by the rescue. */
  trackedLines: number;
  /** Lines whose word spaces were tracked (ADR-015). */
  spacedLines: number;
  /** Lines whose glyphs are scaled (2026-12-02). */
  scaledLines: number;
  /** Planned lines that fall outside the frames (overset); they cannot be compared with the read-back. */
  oversetLines: number;
  /**
   * Long lower-case words with safe points of our own, and how many of them InDesign gave no point at
   * all. Almost all empty means probing broke (it did once: Hyphenate Last Word, 2026-10-17).
   */
  probeCheck: { checked: number; empty: number };
}

/**
 * Signs that InDesign behaved in a way Flatter does not expect, for the panel's compatibility alarm.
 * Normal results never trigger them: in every test so far all visible lines were set as planned and
 * InDesign found points in most long words.
 */
export function compatibilityAlarms(r: ApplyResult): string[] {
  const out: string[] = [];
  if (steeringFailed(r)) {
    const { planned, asPlanned } = supportedLines(r);
    out.push(`InDesign did not set the lines as planned: only ${asPlanned} of ${planned} visible lines were set as planned (normally all of them). If the text or its formatting was just edited, press Preview again and see whether this goes away.`);
  }
  const { checked, empty } = r.probeCheck;
  if (checked >= 10 && empty / checked >= 0.8) {
    out.push(`InDesign returned no hyphenation points for ${empty} of ${checked} long words that normally have them.`);
  }
  return out;
}

/**
 * Visible lines of the paragraphs without unsupported content (tabs, anchored objects…), and how many of them were set
 * as planned. One paragraph with a tab used to switch the check off for the whole story (2026-10-30).
 */
function supportedLines(r: ApplyResult): { planned: number; asPlanned: number } {
  const ok = r.paragraphs.filter((p) => !p.unsupported.length);
  return { planned: ok.reduce((s, p) => s + p.visibleLines, 0), asPlanned: ok.reduce((s, p) => s + Math.min(p.linesAsPlanned, p.visibleLines), 0) };
}

/**
 * Most visible lines not set as planned (at least 10, unsupported content left out): stale measurements or a broken
 * InDesign. The name dates from the teeth steering (removed in 0.9.5, ADR-064) and stays: the panel and tests use it.
 */
export function steeringFailed(r: ApplyResult): boolean {
  const { planned, asPlanned } = supportedLines(r);
  return planned >= 10 && asPlanned / planned < 0.7;
}

const LETTER = /\p{L}/u;

/** Map an InDesign language name to the hyphenation module's language (English: USA for any other). */
export function hyphenLanguage(name: string): HyphenLanguage {
  return knownHyphenLanguage(name) ?? 'en-US';
}

/** The hyphenation module's language for an InDesign language name, or undefined when our rules do not cover it. */
export function knownHyphenLanguage(name: string): HyphenLanguage | undefined {
  // By locale code where the DOM layer recorded one: names follow InDesign's own language (ADR-039).
  const locale = localeOf(name);
  if (isNoLanguage(name)) return undefined;
  if (locale) {
    if (/^de_CH/.test(locale)) return 'de-CH';
    if (/^de/.test(locale)) return 'de';
    if (/^en_GB/.test(locale)) return 'en-GB';
    if (/^en/.test(locale)) return 'en-US';
    return undefined;
  }
  if (/German|Deutsch/i.test(name)) return /Swiss|Schweiz/i.test(name) ? 'de-CH' : 'de';
  if (/\bUK\b|British|Großbritannien|Vereinigtes Königreich/i.test(name)) return 'en-GB';
  if (/English|Englisch/i.test(name)) return 'en-US';
  return undefined;
}

interface Working {
  data: ParagraphData;
  measured: MeasuredParagraph;
  items: Item[];
  plan: Plan;
  /** The paragraph's word-space width (spaceWidthOf), computed once: it never changes between solves (2026-12-06). */
  spaceWidth: number;
  /** Per-line measures the plan was made with (frames of different widths), or undefined. */
  widths?: number[] | undefined;
  /** Hyphenation points at lines that will end a column or frame (not hyphenated there), as item indices. */
  columnEnds?: Set<number>;
  /**
   * The inputs the plan was solved with in solveAll (2026-12-02): solveAll skips a paragraph whose inputs did not
   * change, since solving is deterministic. Undefined after a plan made elsewhere.
   */
  solvedWith?: { settings: ApplySettings; items: Item[]; key: string };
}

/**
 * A Flatter session on one story, as the panel uses it (plan §6.3): prepare() measures and probes once and reads the
 * lines back; plan() re-solves in milliseconds on every slider tick; bakeList() gives what to write; result() reports
 * the plans against the lines read back.
 */
export class FlatterSession {
  private readonly port: Port;
  /** Per language and letter limits (ADR-080): a handful of entries at most. */
  private readonly hyphenators = new Map<string, Hyphenator>();
  private work: Working[] = [];
  private current: ReadLine[] = [];
  /** The read-back lines per paragraph (one pass over `current`, instead of a filter per paragraph and call). */
  private byParagraph = new Map<number, ReadLine[]>();
  private probeCheck = { checked: 0, empty: 0 };
  private settings: ApplySettings = {};
  private overset = false;

  constructor(port: Port) {
    this.port = port;
  }

  /** Measure every paragraph and find its hyphenation points. The expensive part; done once. */
  prepare(settings: ApplySettings = {}): void {
    this.beginPrepare(settings);
    this.addParagraphs(this.port.paragraphs());
    this.readBack();
  }

  /** Prepare in steps (ADR-059): begin, add paragraphs as they are measured, then read the lines back once. */
  beginPrepare(settings: ApplySettings = {}): void {
    this.settings = settings;
    this.work = [];
    this.probeCheck = { checked: 0, empty: 0 };
  }

  finishPrepare(): void {
    this.readBack();
  }

  /** Probe and build the items of these measured paragraphs (in story order, after the ones added before). */
  addParagraphs(list: readonly ParagraphData[]): void {
    const settings = this.settings;
    const limits = hyphenLimits(settings);
    for (const data of list) {
      const text = data.chars.join('');
      // Only spaces or line breaks: nothing to rag (and no line to compare).
      if (!/\S/u.test(text)) continue;
      const lang = hyphenLanguage(data.language);
      const h = this.hyphenator(lang);
      // Words by their own language (2026-11-02): a word set in English inside a German paragraph is hyphenated by
      // the English rules and probed with InDesign's English dictionary; a word in [No Language] or in more than one
      // language is not hyphenated (InDesign does not hyphenate the former; the latter it hyphenates unpredictably).
      const wordsByLanguage = new Map<string, Set<string>>();
      const wordLanguage = (at: number, length: number) => languageOf(data.languages, data.language, at, at + length);
      for (let k = 0; k < data.chars.length; ) {
        if (!LETTER.test(data.chars[k]!)) {
          k++;
          continue;
        }
        let e = k;
        while (e < data.chars.length && LETTER.test(data.chars[e]!)) e++;
        if (e - k >= 5) {
          const language = wordLanguage(k, e - k);
          if (language !== MIXED_LANGUAGES && !isNoLanguage(language)) {
            if (!wordsByLanguage.has(language)) wordsByLanguage.set(language, new Set());
            wordsByLanguage.get(language)!.add(data.chars.slice(k, e).join(''));
          }
        }
        k = e;
      }
      const words = [...(wordsByLanguage.get(data.language) ?? [])];
      // Compounds with typed hyphens: InDesign decides per word whether it breaks after the hyphen.
      const compounds = [...new Set(text.match(/\p{L}+(?:-\p{L}+)+/gu) ?? [])];
      const probed = this.port.probe([...words, ...compounds], data);
      const probedIn = new Map<string, Map<string, number[]> | undefined>([[data.language, probed]]);
      for (const [language, set] of wordsByLanguage) if (language !== data.language) probedIn.set(language, this.port.probe([...set], data, language));
      if (probed && data.hyphenation !== false) {
        const sure = words.filter((w) => w.length >= 8 && w === w.toLowerCase() && h.points(w).some((p) => p.quality === 'A' || p.quality === 'B'));
        this.probeCheck.checked += sure.length;
        this.probeCheck.empty += sure.filter((w) => !(probed.get(w)?.length)).length;
      }
      const points = (w: string, at: number) => {
        const language = wordLanguage(at, Array.from(w).length);
        if (language === MIXED_LANGUAGES || isNoLanguage(language)) return [];
        // Languages our rules do not cover: InDesign's points only, as class C (Normal mode).
        const known = knownHyphenLanguage(language);
        const theirs = probedIn.get(language);
        const offered = theirs ? (theirs.get(w) ?? []) : undefined;
        // InDesign's own points go through our exception lists and hard rules too (a point only InDesign offers is C at
        // best, X when a rule forbids it).
        const ours = known ? this.hyphenator(known).points(w, offered) : [];
        // The designer's letters before and after (ADR-080), for InDesign's own points in other languages too; a
        // division one letter short before the hyphen waits for the emergency rule.
        const n = Array.from(w).length;
        if (n < limits.minWord) return [];
        return mergePoints(ours, offered)
          .filter((p) => p.index >= limits.floor && n - p.index >= limits.after)
          .map((p) => (p.index < limits.before ? { ...p, emergency: true } : p));
      };
      const sense = settings.sense ?? lang.startsWith('de');
      // A drop cap hangs beside the lines: its characters take no room in the first line.
      const caps = data.dropCap?.chars ?? 0;
      const capless = (a: readonly number[]) => (caps ? a.map((x, k) => (k < caps ? 0 : x)) : [...a]);
      const measured = itemsFromMeasured(data.chars, capless(data.advances), {
        hyphenWidth: data.hyphenWidth,
        ...(data.trackedAdvances?.length === data.advances.length ? { trackedAdvances: capless(data.trackedAdvances) } : {}),
        points,
        hardBreaks: (c) => probed?.get(c),
        ...(sense ? { breakCost: createSenseRule(lang) } : {}),
      });
      this.work.push({ data, measured, items: measured.items, plan: undefined as unknown as Plan, spaceWidth: spaceWidthOf(data) });
    }
  }

  private readBack(): void {
    this.current = this.port.readLines();
    // The written breaks can push the last lines out of the frame (or pull them back in): whether the story overflows
    // is read with every read-back, not only before the first write (2026-11-26).
    this.overset = this.port.overset();
    this.byParagraph = new Map();
    for (const l of this.current) {
      const list = this.byParagraph.get(l.paragraph);
      if (list) list.push(l);
      else this.byParagraph.set(l.paragraph, [l]);
    }
  }

  /** The lines read back for a paragraph, in order. */
  private linesOf(paragraph: number): readonly ReadLine[] {
    return this.byParagraph.get(paragraph) ?? [];
  }

  /** Solve every paragraph with these settings. Points InDesign refused earlier stay refused. */
  plan(settings: ApplySettings = this.settings): void {
    this.settings = settings;
    for (const w of this.work) {
      w.columnEnds = undefined;
      // Settings may have been changed in place: solve every paragraph afresh.
      w.solvedWith = undefined;
    }
    this.solveAll(settings);
    this.avoidColumnEndHyphens();
  }

  private solveAll(settings: ApplySettings): void {
    let nextRole: Role | undefined;
    for (const w of this.work) {
      const widths = lineMeasuresFor(w.data, this.linesOf(w.data.index).map((l) => l.slot));
      const startRole = settings.continuous ? nextRole : undefined;
      // The column-end passes solve again after each prediction; most paragraphs have nothing new (2026-12-02: plan
      // 99 → 183 ms for 200 paragraphs from re-solving them all).
      const key = `${startRole}|${w.columnEnds ? [...w.columnEnds].sort((x, y) => x - y).join(',') : ''}|${JSON.stringify(widths)}`;
      const was = w.solvedWith;
      if (!was || was.settings !== settings || was.items !== w.items || was.key !== key) {
        w.widths = widths;
        w.plan = solve(itemsFor(w), w, settings, startRole, widths);
        w.solvedWith = { settings, items: w.items, key };
      }
      if (settings.continuous) nextRole = w.plan.lines.length ? opposite(w.plan.lines[w.plan.lines.length - 1]!.role) : nextRole;
    }
  }

  /**
   * InDesign does not hyphenate the last line of a column or frame when "Hyphenate Across Column" is off (Flatter's
   * setting). Such a planned hyphen used to come back refused one round at a time, and the line it moved shifted every
   * later line (a 3-column story of 8 pages took 7 rounds, 2026-11-18). With the predicted line positions, plan those
   * lines without a hyphen before anything is written. A few passes, since a paragraph planned again may move later lines.
   */
  private avoidColumnEndHyphens(): void {
    const byIndex = new Map(this.work.map((w) => [w.data.index, w] as const));
    for (let pass = 0; pass < 4; pass++) {
      const predicted = predictSlots(this.current, this.flowParagraphs(), this.port.narrow?.bind(this.port));
      const order: { w: Working | undefined; i: number; column: number | undefined }[] = [];
      for (const p of [...predicted.keys()].sort((a, b) => a - b)) predicted.get(p)!.forEach((slot, i) => order.push({ w: byIndex.get(p), i, column: slot.column }));
      let found = false;
      order.forEach((e, k) => {
        const next = order[k + 1];
        if (!e.w || !next || next.column === e.column || e.w.data.hyphenateAcrossColumns !== false) return;
        const line = e.w.plan.lines[e.i];
        const pen = line?.endsWithHyphen ? e.w.items[line.breakAt] : undefined;
        if (pen?.type !== 'penalty' || pen.width <= 0) return;
        (e.w.columnEnds ??= new Set()).add(line!.breakAt);
        found = true;
      });
      if (!found) return;
      this.solveAll(this.settings);
    }
  }

  /**
   * What Set whole story writes: per paragraph, the tracking of every planned line (visible or not) and the places
   * where a forced line break goes (paragraph-relative position of the next line's first character), with a hyphen
   * where the line ends inside a word. Lines that already end at a forced break get none.
   */
  bakeList(): { index: number; spans: TrackingSpan[]; scale: TrackingSpan[]; breaks: { at: number; hyphen: boolean }[] }[] {
    return this.work.map((w) => {
      const lines = w.plan.lines;
      const breaks: { at: number; hyphen: boolean }[] = [];
      for (let i = 0; i + 1 < lines.length; i++) {
        const at = w.measured.charRange[lines[i + 1]!.startItem]?.[0];
        if (at === undefined || at <= 0) continue;
        // The line already ends at a forced break, also with spaces after it ("selbst.\n Wer": the next line starts
        // after the spaces; audit 2026-12-03: a second break went in and every later line moved down one).
        let before = at - 1;
        while (before > 0 && /[^\S\n\u2028\r]/.test(w.data.chars[before] ?? '')) before--;
        if (/[\n\u2028\r]/.test(w.data.chars[before] ?? '')) continue;
        const pen = w.items[lines[i]!.breakAt];
        breaks.push({ at, hyphen: !!lines[i]!.endsWithHyphen && pen?.type === 'penalty' && pen.width > 0 });
      }
      return { index: w.data.index, spans: trackingSpans(w), scale: scaleSpans(w), breaks };
    });
  }

  /** Every paragraph in the flow: planned ones with their planned line count, the others as read back. */
  private flowParagraphs(): FlowParagraph[] {
    const out = new Map<number, FlowParagraph>();
    for (const [index, lines] of this.byParagraph) out.set(index, { index, lines: lines.length });
    for (const w of this.work) {
      const d = w.data;
      out.set(d.index, {
        index: d.index, lines: w.plan.lines.length, leading: d.leading, size: d.size, firstLineIndent: d.firstLineIndent,
        ...(d.leftIndent !== undefined ? { leftIndent: d.leftIndent } : {}),
        ...(d.rightIndent !== undefined ? { rightIndent: d.rightIndent } : {}),
        ...(d.indentsAtWrap !== undefined ? { indentsAtWrap: d.indentsAtWrap } : {}),
        ...(d.spaceBefore !== undefined ? { spaceBefore: d.spaceBefore } : {}),
        ...(d.spaceAfter !== undefined ? { spaceAfter: d.spaceAfter } : {}),
      });
    }
    return [...out.values()];
  }

  result(): ApplyResult {
    const results: ParagraphResult[] = this.work.map((w) => {
      const got = this.linesOf(w.data.index);
      const bad = firstMismatch(w, got, this.overset);
      const visibleLines = this.overset ? Math.min(got.length, w.plan.lines.length) : w.plan.lines.length;
      const linesAsPlanned = w.plan.lines.filter((line, i) => matches(w, line, got[i])).length;
      const r: ParagraphResult = { index: w.data.index, plan: w.plan, steered: bad < 0, unsupported: [...new Set([...w.measured.unsupported, ...(w.data.unsupported ?? [])])], visibleLines, linesAsPlanned };
      // InDesign may set more lines than planned: the first extra line then has no plan to compare with.
      const planned = w.plan.lines[Math.min(bad, w.plan.lines.length - 1)];
      if (bad >= 0 && planned) {
        const line = planned;
        const g = got[bad];
        const textOf = (a: number, b: number) => w.data.chars.slice(Math.max(0, a), b + 1).join('');
        const lineStart = (k: number) => (k === 0 ? 0 : got[k - 1] ? got[k - 1]!.lastVisible + 1 : 0);
        const last = plannedLastVisible(w, line);
        r.mismatch = {
          line: bad,
          planned: { lastVisible: last, hyphen: line.endsWithHyphen, width: line.inkWidth, text: textOf(last - 20, last) },
          ...(g ? { got: { lastVisible: g.lastVisible, hyphenated: g.hyphenated, width: w.data.advances.slice(lineStart(bad), g.lastVisible + 1).reduce((s2, x) => s2 + x, 0), text: textOf(g.lastVisible - 20, g.lastVisible) } } : {}),
          ...(g ? { slotGot: g.slot } : {}),
        };
      }
      return r;
    });
    const linesPlanned = this.work.reduce((s, w) => s + w.plan.lines.length, 0);
    const linesAsPlanned = results.reduce((s, r) => s + r.linesAsPlanned, 0);
    const trackedLines = this.work.reduce((s, w) => s + w.plan.stats.trackedLines, 0);
    const spacedLines = this.work.reduce((s, w) => s + w.plan.stats.spacedLines, 0);
    const scaledLines = this.work.reduce((s, w) => s + w.plan.stats.scaledLines, 0);
    // Overset lines are the missing lines of the last paragraph with any visible line, and all lines of the paragraphs
    // after it; a paragraph further up that InDesign set with fewer lines is a miss, not overset (2026-11-26).
    const lastShown = this.current.reduce((m, l) => Math.max(m, l.paragraph), -1);
    const oversetLines = this.overset
      ? this.work.reduce((s, w) => s + (w.data.index > lastShown ? w.plan.lines.length : w.data.index === lastShown ? Math.max(0, w.plan.lines.length - this.linesOf(w.data.index).length) : 0), 0)
      : 0;
    return { paragraphs: results, linesPlanned: linesPlanned - oversetLines, linesAsPlanned, trackedLines, spacedLines, scaledLines, oversetLines, probeCheck: { ...this.probeCheck } };
  }

  private hyphenator(lang: HyphenLanguage): Hyphenator {
    const { floor, after, minWord } = hyphenLimits(this.settings);
    const key = `${lang}|${floor}|${after}|${minWord}`;
    let h = this.hyphenators.get(key);
    if (!h) this.hyphenators.set(key, (h = createHyphenator({ language: lang, minBefore: floor, minAfter: after, minWordLength: minWord })));
    return h;
  }
}

/**
 * Each line's measure from the column it sits in: the paragraph's measure plus the difference between
 * that column's width and the column the measure was taken from. Undefined when every line has the
 * paragraph's measure.
 */
/**
 * Lines whose start Flatter takes from the read-back instead of the column and indents: the lines beside a drop cap,
 * and every line of a paragraph with Indent to Here (2026-11-26).
 */
function startReadBack(data: ParagraphData, i: number): boolean {
  return (!!data.dropCap && i < data.dropCap.lines) || !!data.indentHere || (!!data.list && i === 0);
}

export function lineMeasuresFor(data: ParagraphData, slots: readonly LineSlot[]): number[] | undefined {
  if (data.columnWidth === undefined || !slots.length) return undefined;
  const indents = { left: data.leftIndent ?? 0, right: data.rightIndent ?? 0, first: 0, atWrap: data.indentsAtWrap !== false };
  // The measure without the first-line indent (the solver takes that off line 1 itself), by the indent rules next to
  // text wrap (textArea); without the column's own bounds, its width change only.
  const out = slots.map((s, i) => {
    if (s.columnLeft === undefined) return data.measure;
    // Lines beside a drop cap or after Indent to Here: from where their text starts (read back) to the right edge
    // (the solver takes the first-line indent off line 1 itself, so it is added back there).
    if (startReadBack(data, i) && s.columnBounds) return textArea(s.columnBounds, [s.columnLeft, s.columnRight], indents, false)[1] - s.startX + (i === 0 ? data.firstLineIndent : 0);
    if (!s.columnBounds || data.rightIndent === undefined) return data.measure + (s.columnRight - s.columnLeft - data.columnWidth!);
    const [l, r] = textArea(s.columnBounds, [s.columnLeft, s.columnRight], indents, false);
    return r - l;
  });
  // A line with no room left (indents, text wrap) is planned at the paragraph's own measure: InDesign then breaks it
  // as it can and the read-back reports it, instead of the solver refusing the whole preview (2026-12-04).
  for (let i = 0; i < out.length; i++) if (!(out[i]! > 1)) out[i] = data.measure;
  return out.every((m) => Math.abs(m - data.measure) < 0.01) ? undefined : out;
}

/** Letters before and after a hyphen (ADR-080): never below the hard floors 2 and 3 (plan §5.3). No upper limit: the
 * panel's sliders end at 5, Advanced settings can allow more (2026-12-19). */
export function hyphenLimits(settings: Pick<ApplySettings, 'minBefore' | 'minAfter' | 'emergencyHyphens'>): { before: number; after: number; floor: number; minWord: number } {
  const clamp = (v: number | undefined, lo: number, d: number) => Math.max(lo, Math.round(Number.isFinite(v) ? v! : d));
  const before = clamp(settings.minBefore, 2, 2);
  const after = clamp(settings.minAfter, 3, 3);
  // The emergency rule takes one letter off the front, never below the floor of 2.
  const floor = settings.emergencyHyphens && before > 2 ? before - 1 : before;
  return { before, after, floor, minWord: Math.max(6, floor + after) };
}

/**
 * The automatic rag depth (ADR-078): W/6, W/7 below NARROW_COLUMN_CHARS characters per line. Inside the 12–20 % of the
 * measure Wermuth found in good Flattersatz (plan §2A), and never Rauhsatz (below W/10).
 */
export function autoZone(measure: number, charsPerLine?: number): number {
  return measure / (charsPerLine !== undefined && charsPerLine < NARROW_COLUMN_CHARS ? 7 : 6);
}

/** Deepest rag zone as a share of the measure: an em setting made for a wide column stays usable in a narrow one. */
export const ZONE_MAX_SHARE = 0.4;
/** Widest band as a share of the zone: a band as wide as the zone leaves no rhythm. */
export const BAND_MAX_SHARE = 0.9;

/**
 * The Flatterzone and band in points for one paragraph: from ems of its type size (the panel since 2026-12-06), from
 * shares of its measure (stored settings before), or as given. Undefined: the solver's defaults. A band in ems with no
 * zone setting is clamped against the zone the solver will use by default (2026-12-06: a wide band alone made
 * solveParagraph throw); `charsPerLine` picks the narrow-column default (defaultFlatterzone) when given.
 */
export function zoneAndBand(settings: ApplySettings, measure: number, size: number, charsPerLine?: number): { flatterzone?: number; band?: number } {
  let flatterzone = settings.flatterzone;
  if (settings.zoneAuto) flatterzone = autoZone(measure, charsPerLine);
  else if (settings.zoneEm !== undefined && size > 0) flatterzone = Math.min(settings.zoneEm * size, ZONE_MAX_SHARE * measure);
  else if (settings.zoneShare !== undefined) flatterzone = settings.zoneShare * measure;
  let band = settings.band;
  if (settings.bandEm !== undefined && size > 0) band = settings.bandEm * size;
  else if (settings.bandShare !== undefined && flatterzone !== undefined) band = settings.bandShare * flatterzone;
  if (band !== undefined && (settings.zoneAuto || settings.zoneEm !== undefined || settings.bandEm !== undefined)) band = Math.min(band, BAND_MAX_SHARE * (flatterzone ?? defaultFlatterzone(measure, charsPerLine)));
  return { ...(flatterzone !== undefined ? { flatterzone } : {}), ...(band !== undefined ? { band } : {}) };
}

function solve(items: Item[], w: Pick<Working, 'data' | 'spaceWidth'>, settings: ApplySettings, startRole: Role | undefined, widths?: readonly number[]): Plan {
  const { data, spaceWidth } = w;
  const lang = hyphenLanguage(data.language);
  const { continuous: _c, sense: _s, zoneEm, zoneAuto, bandEm, zoneShare, bandShare, wordSpaceShare, wordSpaceMinShare, minBefore: _b, minAfter: _a, emergencyHyphens: _e, ...rest } = settings;
  // The solver's own default zone depends on the characters per line (W/7 in a narrow column), so the band is clamped
  // against the default this paragraph would get.
  const { flatterzone, band } = zoneAndBand(settings, data.measure, data.size, rest.charsPerLine ?? estimateCharsPerLine(items, data.measure));
  return solveParagraph(items, {
    ...rest,
    ...(flatterzone !== undefined ? { flatterzone } : {}),
    ...(band !== undefined ? { band } : {}),
    measure: data.measure,
    ...(widths ? { lineMeasures: widths } : {}),
    firstLineIndent: data.firstLineIndent,
    language: lang.startsWith('de') ? 'de' : 'en',
    ...(startRole ? { startRole } : {}),
    ...(rest.tracking?.enabled
      ? {
          tracking: {
            ...rest.tracking,
            emSize: rest.tracking.emSize ?? data.size,
            ...(wordSpaceShare !== undefined && rest.tracking.mode === 'precise'
              ? {
                  wordSpaceMax: (wordSpaceShare * spaceWidth * 1000) / data.size,
                  wordSpaceMin: ((wordSpaceMinShare ?? wordSpaceShare) * spaceWidth * 1000) / data.size,
                }
              : {}),
            // Glyph scaling waits while a slider moves, like word spaces; a paragraph whose scale the designer varied
            // on purpose is never scaled (its letters would lose their own scale).
            ...(data.mixedScale ? { glyphScaleMax: 0 } : {}),
            ...(data.ligatureBreak !== undefined ? { ligatureBreak: data.ligatureBreak } : {}),
          },
        }
      : {}),
  });
}

/** The paragraph's word-space width: the most common advance of its plain spaces (a quarter em if none). */
export function spaceWidthOf(data: ParagraphData): number {
  const counts = new Map<number, number>();
  data.chars.forEach((c, i) => {
    if (c !== ' ') return;
    const w = Math.round(data.advances[i]! * 1000) / 1000;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  });
  let best = 0.25 * data.size;
  let most = 0;
  for (const [w, n] of counts) if (n > most && w > 0) [best, most] = [w, n];
  return best;
}

/**
 * Character spans of the lines the plan tracks: every character but the line's last (see trackedChars),
 * then the first character of each word space inside the line with the line's word-space tracking on top
 * (ADR-015). Later spans override earlier ones.
 */
function trackingSpans(w: Working): TrackingSpan[] {
  const spans: TrackingSpan[] = [];
  for (const l of w.plan.lines) {
    if ((l.tracking === 0 && l.wordSpace === 0) || l.endItem <= l.startItem) continue;
    const from = w.measured.charRange[l.startItem]![0];
    const to = w.measured.charRange[l.endItem - 1]![1] - 1;
    if (l.tracking !== 0 && to > from) spans.push({ from, to, units: l.tracking });
    if (l.wordSpace === 0) continue;
    for (let k = l.startItem; k < l.endItem; k++) {
      if (w.items[k]!.type !== 'glue') continue;
      const c = w.measured.charRange[k]![0];
      spans.push({ from: c, to: c + 1, units: l.tracking + l.wordSpace });
    }
  }
  return spans;
}

/** Character spans of the lines the plan scales: the whole line, every glyph included (units: percent). */
function scaleSpans(w: Working): TrackingSpan[] {
  const spans: TrackingSpan[] = [];
  for (const l of w.plan.lines) {
    if (!l.glyphScale || l.endItem <= l.startItem) continue;
    const from = w.measured.charRange[l.startItem]![0];
    const to = w.measured.charRange[l.endItem - 1]![1];
    if (to > from) spans.push({ from, to, units: l.glyphScale });
  }
  return spans;
}

/** The paragraph's items with the points at column ends taken out (class X: never used). */
function itemsFor(w: Working): Item[] {
  const ends = w.columnEnds;
  if (!ends?.size) return w.items;
  return w.items.map((it, k) => (ends.has(k) && it.type === 'penalty' ? { ...it, quality: 'X' as HyphenClass } : it));
}

/**
 * The paragraph-relative index of a planned line's last visible character. A line without one (a forced line
 * break at the start of a paragraph or right after another) counts its first character, as the read-back does.
 */
function plannedLastVisible(w: Working, line: Plan['lines'][number]): number {
  const range = line.endItem > line.startItem ? w.measured.charRange[line.endItem - 1] : undefined;
  if (range) {
    // InDesign reports a line's last visible character: a fixed space at the line end does not count, nor a soft hyphen
    // the line breaks at (readLines skips it too; audit 2026-12-03: every soft-hyphen break looked refused).
    let k = range[1] - 1;
    while (k > 0 && /[\s\u00ad]/.test(w.data.chars[k] ?? '')) k--;
    return k;
  }
  // The empty last line after a forced line break at the paragraph end ("…Zufall.\n"): InDesign reports it at the
  // paragraph's end (2026-11-26: it fell back to 0 and the paragraph never counted as set as planned).
  if (line.startItem >= w.items.length) return w.data.chars.length;
  return w.measured.charRange[line.startItem]?.[0] ?? 0;
}

function matches(w: Working, line: Plan['lines'][number], got: ReadLine | undefined): boolean {
  return !!got && got.lastVisible === plannedLastVisible(w, line) && got.hyphenated === (line.endsWithHyphen && w.items[line.breakAt]?.type === 'penalty' && (w.items[line.breakAt] as { width: number }).width > 0);
}

function firstMismatch(w: Working, got: readonly ReadLine[], overset = false): number {
  // In an overset story the lines after the last visible one cannot be compared (they have no read-back).
  const n = overset ? Math.min(got.length, w.plan.lines.length) : w.plan.lines.length;
  if (overset) {
    for (let k = 0; k < n; k++) if (!matches(w, w.plan.lines[k]!, got[k])) return k;
    return -1;
  }
  if (got.length !== w.plan.lines.length) {
    const i = w.plan.lines.findIndex((line, k) => !matches(w, line, got[k]));
    return i < 0 ? Math.min(got.length, w.plan.lines.length) : i;
  }
  return w.plan.lines.findIndex((line, k) => !matches(w, line, got[k]));
}
