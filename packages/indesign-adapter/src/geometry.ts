/**
 * Where lines sit and how much room they have. Pure: works on numbers read from InDesign, tested in Node. Lines are
 * located on the page by their baseline and the edges of their column.
 */

export interface LineSlot {
  /** Page the line sits on (index into document pages). */
  page: number;
  /** Baseline y in page coordinates. */
  baseline: number;
  /** x where the line's text starts (column left + indents) in page coordinates. */
  startX: number;
  /** Right edge of the column the line sits in. */
  columnRight: number;
  /** Left edge of that column (frames of different widths give lines different measures). */
  columnLeft?: number;
  /** Space to the next column or object on the right. */
  gutter: number;
  /** Font size of the line. */
  size: number;
  /** Lowest baseline that still fits in this frame or column; lines are never extrapolated past it. */
  limit?: number;
  /** The column's place in the story's flow (frame by frame, column by column), for predicting where lines go. */
  column?: number;
  /** The column's [left, right] before text wrap narrowed it. */
  columnBounds?: [number, number];
  /** The line's page is a right-hand or single-sided page (decides where text aligned to the spine is ragged). */
  rightHand?: boolean;
}

/** A paragraph's indents and InDesign's "honour text indents with text wrap" (textPreferences). */
export interface Indents {
  left: number;
  right: number;
  first: number;
  /** honourTextIndentsWithTextWrap: the left indent also applies next to a wrap object on the left. */
  atWrap: boolean;
}

/**
 * Where a line's text may go, [left, right], in a column [left, right] narrowed by text wrap (`i49-indent-wrap`,
 * 2026-11-26): next to a wrap object on the left, InDesign adds the first-line indent, and the left indent only when it
 * honours indents with text wrap; next to one on the right it drops the right indent. Away from wrap objects both
 * indents apply.
 */
export function textArea(column: readonly [number, number], narrowed: readonly [number, number], ind: Indents, firstLine: boolean): [number, number] {
  const [cl, cr] = column;
  const [nl, nr] = narrowed;
  const left = (nl > cl + 0.01 ? nl + (ind.atWrap ? ind.left : 0) : cl + ind.left) + (firstLine ? ind.first : 0);
  const right = nr < cr - 0.01 ? nr : cr - ind.right;
  return [left, right];
}
