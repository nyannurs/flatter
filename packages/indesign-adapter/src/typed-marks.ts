/**
 * Which characters carrying the "Flatter frozen" condition were typed by the designer, not written by Flatter (pure, no
 * InDesign calls). Text typed right after one of Flatter's fixed breaks takes its condition (i60-condition-inherit,
 * 2026-12-03); anything that removes Flatter's characters by condition must release these first, or it deletes a typed
 * hyphen or Shift+Return (audit 2026-12-05, ADR-063).
 *
 * The rule (unchanged from the re-set's own, 2026-12-03): every marked character that is not a break or a hyphen was
 * typed; Flatter's hyphen follows an unmarked character; so does its break, or the break follows Flatter's own hyphen
 * with only marked (typed) characters between them. Paragraphs are judged separately.
 */
export interface Mark {
  /** Story index of a marked line break or hyphen. */
  at: number;
  /** The character: '\n' or '-'. */
  ch: string;
}

/**
 * @param marks marked breaks and hyphens, any order
 * @param typed ranges [first, last] (story indices, inclusive) of marked characters that are neither break nor hyphen
 * @param paragraphStarts story index of every paragraph's first character, ascending
 * @returns ranges [first, last] whose condition must be taken off
 */
export function typedMarks(marks: readonly Mark[], typed: readonly (readonly [number, number])[], paragraphStarts: readonly number[]): [number, number][] {
  const release: [number, number][] = typed.map(([a, b]) => [a, b]);
  if (!marks.length) return release;
  const flagged = new Set<number>(marks.map((m) => m.at));
  for (const [a, b] of typed) for (let k = a; k <= b; k++) flagged.add(k);
  const paragraphOf = (k: number): number => {
    let lo = 0;
    let hi = paragraphStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (paragraphStarts[mid]! <= k) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const sorted = [...marks].sort((x, y) => x.at - y.at);
  let prev: number | undefined;
  let prevParagraph = -1;
  let prevOwnHyphen = false;
  for (const { at: k, ch } of sorted) {
    const paragraph = paragraphOf(k);
    if (paragraph !== prevParagraph) {
      prev = undefined;
      prevOwnHyphen = false;
      prevParagraph = paragraph;
    }
    let between = prev !== undefined;
    for (let j = (prev ?? k) + 1; between && j < k; j++) between = flagged.has(j);
    const mine: boolean = !flagged.has(k - 1) || (ch === '\n' && prevOwnHyphen && between);
    if (!mine) release.push([k, k]);
    prevOwnHyphen = mine && ch === '-';
    prev = k;
  }
  return release;
}
