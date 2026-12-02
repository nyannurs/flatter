/**
 * The boundary between the apply loop and InDesign. The loop (apply.ts) only
 * talks to this interface: dom-port.ts implements it with the InDesign DOM, and
 * the tests implement it with a small greedy composer.
 */
import type { BandSpec, LineSlot, ToothSpec } from './geometry.ts';
import type { Narrow } from './flow.ts';
import type { LanguageRun } from './languages.ts';

export interface ParagraphData {
  /** Index of the paragraph in the story. */
  index: number;
  /** Characters without the final paragraph return. */
  chars: string[];
  /** Advance width of each character in points. */
  advances: number[];
  /** Advances with ligatures broken up, as InDesign sets tracked text (same length; optional). */
  trackedAdvances?: number[];
  /**
   * Tracking (1/1000 em) from which InDesign breaks this paragraph's ligatures up: below it they stay whole, so a
   * tracked line keeps the plain advances (Infinity: never; undefined: unknown, assume any tracking breaks them).
   */
  ligatureBreak?: number;
  /** InDesign language name, e.g. "German: 2006 Reform": the one most of the paragraph's letters carry. */
  language: string;
  /** Language runs (paragraph-relative), only when the paragraph uses more than one language. */
  languages?: LanguageRun[];
  hyphenWidth: number;
  size: number;
  leading: number;
  /** Available width for the lines: column width minus left and right indents. */
  measure: number;
  /** InDesign's Hyphenation switch for the paragraph (undefined when unknown). */
  hyphenation?: boolean;
  /** The column width `measure` is based on (the story's first column); other columns differ by their own width. */
  columnWidth?: number;
  firstLineIndent: number;
  /** Left indent, and space before and after the paragraph (points), for predicting where lines go. */
  leftIndent?: number;
  spaceBefore?: number;
  spaceAfter?: number;
  /** InDesign's "Hyphenate Across Column": when false (Flatter's setting) the last line of a column or frame never hyphenates. */
  hyphenateAcrossColumns?: boolean;
  /** Right indent (points). */
  rightIndent?: number;
  /** InDesign's justification name (LEFT_ALIGN, RIGHT_ALIGN, TO_BINDING_SIDE, …): right-aligned text is ragged on the left. */
  alignment?: string;
  /** The document honours text indents with text wrap (textPreferences.honourTextIndentsWithTextWrap). */
  indentsAtWrap?: boolean;
  /** Content the port found Flatter cannot plan around (shown in the report; no compatibility alarm). */
  unsupported?: string[];
  /**
   * A drop cap: its characters hang in an indent beside the first `lines` lines (2026-11-26). They take no room in
   * the line; those lines are as wide as the read-back shows (from where their text starts).
   */
  dropCap?: { lines: number; chars: number };
  /** The paragraph's letters do not all share one horizontal scale: Flatter leaves its glyph scale alone. */
  mixedScale?: boolean;
  /** The paragraph contains Indent to Here: lines after it start where its next character stands (read back). */
  indentHere?: boolean;
}

export interface ReadLine {
  paragraph: number;
  /** Line number within its paragraph. */
  line: number;
  /** Paragraph-relative index of the last visible character (trailing spaces ignored). */
  lastVisible: number;
  /** The line ends inside a word (InDesign hyphenated there). */
  hyphenated: boolean;
  slot: LineSlot;
}

export interface Port {
  paragraphs(): ParagraphData[];
  /**
   * InDesign's hyphenation points per word (S3 probing), or undefined when probing is unavailable. The words are
   * probed in `language` when given (words set in another language than the paragraph), else in the paragraph's.
   */
  probe(words: readonly string[], paragraph: ParagraphData, language?: string): Map<string, number[]> | undefined;
  /** Lines visible in the story's frames (overset lines have no position and are left out). */
  readLines(): ReadLine[];
  /** The story continues beyond its last frame. */
  overset(): boolean;
  /** Replace this story's teeth with these. */
  setTeeth(teeth: readonly ToothSpec[]): void;
  /**
   * Tracking rescue (ADR-010): set tracking on these character spans of a paragraph, relative to the
   * paragraph's base tracking, and reset every other character of the paragraph to the base.
   */
  setTracking(paragraph: number, spans: readonly TrackingSpan[]): void;
  /**
   * Optional: glyph scaling (2026-12-02). Set the horizontal scale of these spans to the paragraph's base scale changed
   * by `units` percent, and every other character back to the base.
   */
  setScale?(paragraph: number, spans: readonly TrackingSpan[]): void;
  /** Optional: a steering pass begins; the port may collect its writes and carry them out together in endWrites. */
  beginWrites?(): void;
  /** Optional: the steering pass's teeth and tracking are all given; carry out what was collected. */
  endWrites?(): void;
  /** Optional: the paragraph's lines came back wrong, so its tracking is read and written again next time. */
  forgetTracking?(paragraph: number): void;
  /** Optional: a column's [left, right] at a baseline after text wrap of other objects (for predicted slots). */
  narrow?: Narrow;
  /** Show the Flatterzone and band behind the text (an empty list removes them). Optional. */
  setBands?(bands: readonly BandSpec[]): void;
}

export interface TrackingSpan {
  /** Paragraph-relative character range [from, to). */
  from: number;
  to: number;
  /** Tracking in 1/1000 em added to the base. */
  units: number;
}
