import { describe, expect, it } from 'vitest';
import { DiagnosticLog, formatDiagnostics } from '../src/diagnostics.ts';

describe('diagnostics (ADR-057)', () => {
  it('keeps the last entries and folds repeated statuses into one', () => {
    const log = new DiagnosticLog(3);
    log.add('action', 'Preview', undefined, 1000);
    log.add('status', 'Measuring…', undefined, 1100);
    log.add('status', 'Measuring…', 50, 1200);
    log.add('error', 'boom', undefined, 1300);
    log.add('note', 'rescued', undefined, 1400);
    const list = log.list();
    expect(list.map((e) => e.text)).toEqual(['Measuring…', 'boom', 'rescued']);
    expect(list[0]).toMatchObject({ at: 1200, ms: 50 });
  });

  it('writes facts, self-check and events as plain text, leaving out empty facts', () => {
    const log = new DiagnosticLog();
    log.add('action', 'Preview', 420, 10_000);
    const text = formatDiagnostics(
      { flatter: '0.9.2', indesign: '22.0.0.104', platform: 'darwin', locale: 'de_DE', facts: [['Story', '1013 ¶'], ['Busy', false], ['Empty', undefined]], selfCheck: ['ok  Scripting interface'] },
      log.list(),
      15_000,
    );
    expect(text).toContain('Flatter 0.9.2 · InDesign 22.0.0.104 · darwin · de_DE');
    expect(text).toContain('Story: 1013 ¶');
    expect(text).toContain('Busy: false');
    expect(text).not.toContain('Empty');
    expect(text).toContain('ok  Scripting interface');
    expect(text).toContain('-5s action Preview (420 ms)');
  });
});
