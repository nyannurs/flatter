/**
 * Finding paragraphs again after the story was edited (2026-11-19). Flatter keeps each paragraph's original settings
 * and base tracking for Remove under the paragraph's number. A paragraph added or deleted after Apply shifted every
 * later number, and Remove gave paragraphs their neighbours' originals. Now Flatter also keeps a fingerprint of every
 * paragraph (the start of its text) and maps the stored numbers to today's by lining up the two lists of
 * fingerprints. A paragraph whose start was rewritten is not found: its originals are left out rather than guessed.
 * Pure: no InDesign APIs, tested in Node.
 */

/** Characters of a paragraph's start kept in its fingerprint. */
const PRINT_LENGTH = 48;
/** How far ahead the lists are searched for the next match (paragraphs added or deleted in one place). */
const RESYNC_WINDOW = 200;

/**
 * A paragraph's fingerprint: the start of its text without line breaks, hyphens and soft hyphens (Freeze and Set
 * whole story insert those) and with runs of spaces as one.
 */
export function paragraphPrint(text: string): string {
  return text
    .replace(/[\n\u2028\r\u00ad-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PRINT_LENGTH);
}

/**
 * Stored paragraph number → current paragraph number, for every stored paragraph found again. Walks both lists in
 * order; where they differ it resumes at the nearest pair of equal fingerprints (fewest paragraphs skipped).
 */
export function alignPrints(stored: readonly string[], current: readonly string[]): Map<number, number> {
  const out = new Map<number, number>();
  // Where each fingerprint occurs in the current list, ascending (2026-12-06): the resync looks candidates up here
  // instead of trying every pair of offsets (1,000 unrelated paragraphs took 127 ms that way, since every paragraph
  // tried 2 × 20,000 pairs; now a paragraph without a partner costs one lookup per stored offset).
  const where = new Map<string, number[]>();
  current.forEach((print, k) => {
    if (print === '') return;
    const list = where.get(print);
    if (list) list.push(k);
    else where.set(print, [k]);
  });
  let i = 0;
  let j = 0;
  while (i < stored.length && j < current.length) {
    if (stored[i] === current[j]) {
      out.set(i++, j++);
      continue;
    }
    // Resume at the nearest pair that is a real anchor: not an empty paragraph, and (when there is one) followed by a
    // matching pair too. Empty paragraphs and repeated lines ("* * *") matched by accident and gave a paragraph's
    // record to another one (2026-11-26). Without a confirmed pair, the nearest unconfirmed one is taken.
    const confirms = (a: number, b: number) => {
      const nx = stored[i + a + 1];
      const ny = current[j + b + 1];
      return nx === undefined || ny === undefined || nx === ny;
    };
    // Nearest = fewest paragraphs skipped (a + b), ties to the smaller a (the order the pairs were tried in before).
    const nearest = (confirmed: boolean): [number, number] | undefined => {
      let best: [number, number] | undefined;
      let bestD = Infinity;
      for (let a = 0; a <= RESYNC_WINDOW && i + a < stored.length && a < bestD; a++) {
        const list = where.get(stored[i + a]!);
        if (!list) continue;
        for (let k = firstAtLeast(list, j); k < list.length; k++) {
          const b = list[k]! - j;
          const d = a + b;
          if (d > RESYNC_WINDOW || d >= bestD) break;
          if (confirmed && !confirms(a, b)) continue;
          bestD = d;
          best = [a, b];
          break;
        }
      }
      return best;
    };
    const found = nearest(true) ?? nearest(false);
    if (found) {
      i += found[0];
      j += found[1];
    } else {
      i++;
      j++;
    }
  }
  return out;
}

/** Index of the first value >= x in an ascending list (its length when there is none). */
function firstAtLeast(list: readonly number[], x: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Re-key a per-paragraph record by the mapping; entries of paragraphs not found are dropped and counted. */
export function remapByParagraph<T>(record: Record<string, T> | undefined, map: ReadonlyMap<number, number>): { record: Record<string, T>; lost: number } {
  const out: Record<string, T> = {};
  let lost = 0;
  for (const [k, v] of Object.entries(record ?? {})) {
    const to = map.get(Number(k));
    if (to === undefined) lost++;
    else out[String(to)] = v;
  }
  return { record: out, lost };
}

/** The paragraph a story character belongs to, given every paragraph's start index in ascending order (binary search). */
export function paragraphAt(starts: readonly number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** The parts of Flatter's story record that say which paragraphs it set (StoryState in dom.ts). */
export interface OwnedRecord {
  frozen?: unknown;
  set?: Record<string, number>;
  originals: Record<string, Record<string, unknown>>;
  tracking?: Record<string, number>;
  scale?: Record<string, number>;
}

/**
 * Live typing (ADR-044): the panel saw the designer type in these paragraphs, so one whose start was edited is the
 * stored paragraph at the same distance from the last paragraph found again before it, if that one was not found
 * either. Edits Flatter did not see stay with ADR-033 (left out, not guessed).
 */
export function pairEdited(map: Map<number, number>, edited: { from: number; to: number }, stored: number): void {
  const taken = new Set(map.keys());
  const found = new Set(map.values());
  const pairs = [...map.entries()].sort((a, b) => a[1] - b[1]);
  for (let j = edited.from; j <= edited.to; j++) {
    if (found.has(j)) continue;
    let before: [number, number] = [-1, -1];
    for (const pair of pairs) if (pair[1] < j) before = pair;
    const i = before[0] + (j - before[1]);
    if (i < 0 || i >= stored || taken.has(i)) continue;
    map.set(i, j);
    taken.add(i);
    found.add(j);
  }
}

/**
 * The edited paragraphs Flatter set, as runs of neighbouring paragraphs (undefined: none). A frozen story is Flatter's
 * throughout. When paragraphs were added (a Return), a new one (in `matched`'s absence or not in it: found again in
 * neither the record nor by pairEdited) next to one with a record was split off it: it is Flatter's too and inherits the
 * neighbour's original settings, so Remove restores it as well. A paragraph that existed before never changes hands
 * (audit 2026-12-03: a Return after an unset paragraph next to a preview took the unset one over).
 */
export function ownedScope(
  state: OwnedRecord,
  edited: { from: number; to: number; added?: number },
  paragraphs: number,
  matched?: ReadonlySet<number>,
): { from: number; to: number }[] | undefined {
  const from = Math.max(0, edited.from);
  const to = Math.min(paragraphs - 1, edited.to);
  if (to < from) return undefined;
  const owned: number[] = [];
  for (let p = from; p <= to; p++) {
    // Only for new paragraphs (a Return): typing or deleting in an unset paragraph next to a set one leaves it alone.
    const added = (edited.added ?? 0) > 0 && !matched?.has(p);
    // A frozen story is Flatter's throughout (it has no per-paragraph list); otherwise the list decides.
    if (state.frozen || state.set?.[String(p)]) {
      owned.push(p);
      // A new paragraph of a story frozen whole needs its neighbour's record too (2026-12-03, the designer's test: a
      // Return after Apply to whole story left the second half with the old lines' tracking, measured wrong).
      if (added) inherit(state, p, hasRecord(state, p - 1) ? p - 1 : hasRecord(state, p + 1) ? p + 1 : undefined);
      continue;
    }
    // Only a record with a list can have a set neighbour; the list is written to only when one is found (2026-12-06:
    // a record without one used to get an empty list saved for nothing).
    const set = state.set;
    const neighbour = !added || !set ? undefined : set[String(p - 1)] ? p - 1 : set[String(p + 1)] ? p + 1 : undefined;
    if (neighbour === undefined || !set) continue;
    owned.push(p);
    set[String(p)] = 1;
    inherit(state, p, neighbour);
  }
  // Runs of neighbouring owned paragraphs: an unowned one between two owned ones is left alone.
  const runs: { from: number; to: number }[] = [];
  for (const p of owned) {
    const last = runs[runs.length - 1];
    if (last && last.to === p - 1) last.to = p;
    else runs.push({ from: p, to: p });
  }
  return runs.length ? runs : undefined;
}

function hasRecord(state: OwnedRecord, p: number): boolean {
  const k = String(p);
  return !!state.originals[k] || state.tracking?.[k] !== undefined || state.scale?.[k] !== undefined;
}

/** A new paragraph takes its neighbour's original settings, base tracking and base scale (what it has stays). */
function inherit(state: OwnedRecord, p: number, neighbour: number | undefined): void {
  if (neighbour === undefined) return;
  const o = state.originals[String(neighbour)];
  if (o && !state.originals[String(p)]) state.originals[String(p)] = { ...o };
  const t = state.tracking?.[String(neighbour)];
  if (t !== undefined && state.tracking && state.tracking[String(p)] === undefined) state.tracking[String(p)] = t;
  const v = state.scale?.[String(neighbour)];
  if (v !== undefined && state.scale && state.scale[String(p)] === undefined) state.scale[String(p)] = v;
}

/**
 * The paragraphs an edit changed, from the paragraph starts and story lengths before and after it (2026-12-06): an edit
 * noticed only after the cursor left the story still has a place. Paragraphs equal in length from the start and from
 * the end are unchanged; the rest, in the new numbering, are returned as [from, to] (undefined when nothing changed).
 */
export function changedParagraphs(beforeStarts: readonly number[], beforeLength: number, afterStarts: readonly number[], afterLength: number): { from: number; to: number } | undefined {
  const lengths = (starts: readonly number[], total: number) => starts.map((s, i) => (i + 1 < starts.length ? starts[i + 1]! : total) - s);
  const a = lengths(beforeStarts, beforeLength);
  const b = lengths(afterStarts, afterLength);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  if (head === a.length && head === b.length) return undefined;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.min(head, b.length - 1);
  return { from, to: Math.max(from, b.length - 1 - tail) };
}
