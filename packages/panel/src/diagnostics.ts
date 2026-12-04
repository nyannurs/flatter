/**
 * "Copy diagnostics" (ADR-057): what the panel did lately and the state it is in, as plain text a colleague can paste
 * into a message without having to describe anything. Never any text of the document: counts, names of settings,
 * timings and error messages only.
 */

export interface DiagnosticEntry {
  at: number;
  kind: 'action' | 'status' | 'error' | 'note';
  text: string;
  ms?: number;
}

/** The last entries, oldest first; older ones fall off. */
export class DiagnosticLog {
  private readonly entries: DiagnosticEntry[] = [];
  private readonly size: number;
  constructor(size = 60) {
    this.size = size;
  }

  add(kind: DiagnosticEntry['kind'], text: string, ms?: number, at = Date.now()): void {
    // A status repeated with nothing in between (slider ticks) is one entry: the latest time wins.
    const last = this.entries[this.entries.length - 1];
    if (last && last.kind === kind && last.text === text) {
      last.at = at;
      if (ms !== undefined) last.ms = ms;
      return;
    }
    this.entries.push({ at, kind, text: text.slice(0, 500), ...(ms !== undefined ? { ms } : {}) });
    if (this.entries.length > this.size) this.entries.shift();
  }

  list(): readonly DiagnosticEntry[] {
    return this.entries;
  }
}

export interface DiagnosticFacts {
  flatter: string;
  indesign: string;
  platform: string;
  locale?: string;
  uxp?: string;
  /** Free-form facts in a fixed order (label → value). */
  facts: [string, string | number | boolean | undefined][];
  selfCheck?: string[];
}

/** The report as plain text: facts, the self-check, then the log with times relative to now. */
export function formatDiagnostics(d: DiagnosticFacts, log: readonly DiagnosticEntry[], now = Date.now()): string {
  const lines = [
    'Flatter diagnostics',
    `Flatter ${d.flatter} · InDesign ${d.indesign} · ${d.platform}${d.locale ? ` · ${d.locale}` : ''}${d.uxp ? ` · UXP ${d.uxp}` : ''}`,
    `Copied ${new Date(now).toISOString()}`,
    '',
    ...d.facts.filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${v}`),
  ];
  if (d.selfCheck?.length) lines.push('', 'Self-check:', ...d.selfCheck.map((c) => `  ${c}`));
  lines.push('', `Last ${log.length} events (newest last):`);
  for (const e of log) {
    const ago = Math.max(0, Math.round((now - e.at) / 1000));
    lines.push(`  -${ago}s ${e.kind.padEnd(6)} ${e.text}${e.ms !== undefined ? ` (${e.ms} ms)` : ''}`);
  }
  return lines.join('\n');
}
