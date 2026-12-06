/**
 * Re-measure only what typing changed (2026-12-06). A paragraph's letter widths are measured in context (kerning with the
 * next letter, ligatures inside words), so after an edit only the changed stretch and its neighbours need measuring
 * again: the stretch is widened to whole words plus one word on each side, and the window ends one character after
 * that, a character measured only for context (its own width, kerned against a neighbour the window does not have,
 * is taken from the old measurement). Pure: no InDesign calls.
 */
export interface MeasureWindow {
  /** Characters of the new text to measure: [from, to). */
  from: number;
  to: number;
  /** Characters [from, use) of the window replace the old widths; the window's last character is context only. */
  use: number;
  /** In the old text, the characters [from, oldUse) are the ones replaced. */
  oldUse: number;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

/**
 * The window to measure after `before` became `after`, or undefined when there is no change or the change is too large
 * to be worth it (more than `maxShare` of the paragraph): then the whole paragraph is measured as before.
 */
export function measureWindow(before: readonly string[], after: readonly string[], maxShare = 0.5): MeasureWindow | undefined {
  const n = after.length;
  const m = before.length;
  let prefix = 0;
  while (prefix < n && prefix < m && before[prefix] === after[prefix]) prefix++;
  if (prefix === n && prefix === m) return undefined;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && before[m - 1 - suffix] === after[n - 1 - suffix]) suffix++;
  // The changed stretch in the new text, [a, b).
  let a = prefix;
  let b = n - suffix;
  // Whole words, then one more word on each side.
  for (let words = 0; words < 2 && a > 0; words++) {
    while (a > 0 && !isSpace(after[a - 1])) a--;
    if (words === 0) while (a > 0 && isSpace(after[a - 1])) a--;
  }
  for (let words = 0; words < 2 && b < n; words++) {
    while (b < n && !isSpace(after[b])) b++;
    if (words === 0) while (b < n && isSpace(after[b])) b++;
  }
  // The character after the window gives the last measured one its kerning; it is not used itself.
  const use = b;
  const to = Math.min(n, b + 1);
  if (use - a > maxShare * n) return undefined;
  // Everything after `use` is unchanged text: in the old text it starts that many characters before the old end.
  const oldUse = m - (n - use);
  if (oldUse < a) return undefined;
  return { from: a, to, use, oldUse };
}

/** The new widths: the old ones before the window and after it, the measured ones inside. */
export function spliceWidths(before: readonly number[], w: MeasureWindow, measured: readonly number[]): number[] {
  return [...before.slice(0, w.from), ...measured.slice(0, w.use - w.from), ...before.slice(w.oldUse)];
}
