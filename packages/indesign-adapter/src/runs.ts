/**
 * Runs of consecutive paragraphs that get the same value (ADR-060): one write per run instead of one per paragraph.
 * In a long story most paragraphs share their style's values, so Remove rag and the settings fix of Apply to whole
 * story write a few runs instead of thousands of single paragraphs (each a slow call from the panel).
 */
export function valueRuns<V>(entries: Iterable<readonly [number, V]>, same: (a: V, b: V) => boolean = (a, b) => a === b): [number, number, V][] {
  const sorted = [...entries].filter(([p]) => Number.isInteger(p) && p >= 0).sort((a, b) => a[0] - b[0]);
  const out: [number, number, V][] = [];
  for (const [p, v] of sorted) {
    const last = out[out.length - 1];
    if (last && last[1] === p - 1 && same(last[2], v)) last[1] = p;
    else if (!last || last[1] !== p) out.push([p, p, v]);
  }
  return out;
}
