/**
 * Industrial stress run (dev build only, 2026-12-04): builds a heavy document and uses the panel on it the way the
 * designer does — Preview, a fast slider drag, checkbox changes, Apply to whole story, typing, Undo, Remove — timing
 * every step and recording every stretch the panel could not react (a 20 ms heartbeat that came late). Run with the
 * dev command `soak` ({ paragraphs, visible, stories }).
 */
import type { DevHooks } from './dev.ts';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
declare const require: (m: string) => Any;

export const SOAK_DE = [
  'Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt. Die Zeilen sollen sich in einem erkennbaren Rhythmus abwechseln, ohne dass Treppen, Löcher oder Bäuche entstehen.',
  'In der Wachstube des alten Rathauses lagen die Druckerzeugnisse der vergangenen Woche auf einem Stapel: Flugblätter, Programmhefte und ein dünnes Verzeichnis der Ausstellungen im Staubecken der ehemaligen Mühle. Niemand hatte sie gelesen, und der Pförtner wartete auf den Feierabend.',
  'Die Rechtschreibreform von 2006 hat das Trennen in einigen Punkten vereinfacht. Das ck bleibt zusammen, das st darf getrennt werden, und bei Zusammensetzungen wie Schifffahrt bleiben alle drei Konsonanten erhalten; Wörter wie Abend oder Ofen stehen am Zeilenende vollständig.',
  'Siehe S.\u00a0123 und Abb.\u00a04, dazu 10\u2009km Fußweg – ein Gedanke — und noch einer … Sie sagte: „Das ist ein ‚Zitat‘ im Zitat“, und die Donau\u00addampf\u00adschiff\u00adfahrts\u00adgesellschaft fuhr weiter nach https://www.example.org/\u200bverzeichnis/\u200b2026.',
];
export const SOAK_EN = [
  'A good ragged right margin does not happen by accident. When text is set flush left, the right edge seems to be left to chance, yet that edge decides whether a page looks calm or restless, and every word division has to be correct.',
  'The archive kept a record of every project the studio had ever printed: catalogues, posters, a slim guide to the exhibitions in the old warehouse by the river. Nobody had looked at it for years.',
];

/** ExtendScript that builds the document in one call (from the panel the same work takes minutes). */
export const SOAK_BUILD = `
var job = eval('(' + app.extractLabel('flatter-soak-job') + ')');
var doc = app.documents.add(job.visible);
doc.viewPreferences.horizontalMeasurementUnits = MeasurementUnits.POINTS;
doc.viewPreferences.verticalMeasurementUnits = MeasurementUnits.POINTS;
var bookPages = Math.ceil(job.paragraphs / 22) + 2, magPages = Math.ceil(job.magazine / 14) + 1;
doc.documentPreferences.properties = { pageWidth: 595, pageHeight: 842, facingPages: false, pagesPerDocument: bookPages + magPages + 1 };
function ps(name, props) { var s = doc.paragraphStyles.itemByName(name); if (!s.isValid) s = doc.paragraphStyles.add({ name: name }); s.properties = props; return s; }
var body = ps('Soak Body', { appliedFont: 'Minion Pro\\tRegular', pointSize: 10, leading: 13, firstLineIndent: 12, justification: Justification.LEFT_ALIGN, hyphenation: true, appliedLanguage: 'German: 2006 Reform', spaceBefore: 0, spaceAfter: 0 });
var first = ps('Soak Body First', { basedOn: body, firstLineIndent: 0 });
var head = ps('Soak Heading', { basedOn: body, appliedFont: 'Minion Pro\\tBold', pointSize: 14, leading: 17, firstLineIndent: 0, spaceBefore: 12, spaceAfter: 6, hyphenation: false });
var quote = ps('Soak Quote', { basedOn: body, appliedFont: 'Minion Pro\\tItalic', pointSize: 9.5, leading: 12, leftIndent: 18, rightIndent: 18, firstLineIndent: 0, spaceBefore: 6, spaceAfter: 6 });
var centred = ps('Soak Centred', { basedOn: body, justification: Justification.CENTER_ALIGN, firstLineIndent: 0 });
var english = ps('Soak English', { basedOn: body, appliedLanguage: 'English: USA' });
var drop = ps('Soak Drop', { basedOn: first, dropCapCharacters: 1, dropCapLines: 3 });
var right = ps('Soak Right', { basedOn: body, justification: Justification.RIGHT_ALIGN, firstLineIndent: 0 });
function thread(fromPage, toPage, cols) {
  var firstFrame = null, prev = null, w = (595 - 60 - (cols - 1) * 12) / cols;
  for (var p = fromPage; p < toPage; p++) for (var c = 0; c < cols; c++) {
    var f = doc.pages.item(p).textFrames.add({ geometricBounds: [50, 30 + c * (w + 12), 800, 30 + c * (w + 12) + w] });
    f.textFramePreferences.insetSpacing = [0, 0, 0, 0];
    if (prev) prev.nextTextFrame = f; else firstFrame = f;
    prev = f;
  }
  return firstFrame.parentStory;
}
var book = thread(0, bookPages, 3), mag = thread(bookPages, bookPages + magPages, 2);
var paras = [], styles = [];
for (var i = 0; i < job.paragraphs; i++) {
  if (i % 25 === 0) { paras.push('Kapitel ' + (i / 25 + 1) + ': Über den Rand'); styles.push(head); }
  if (i % 25 === 1) { paras.push(job.de[i % job.de.length]); styles.push(drop); continue; }
  if (i % 40 === 7) { paras.push(job.de[(i + 1) % job.de.length]); styles.push(quote); continue; }
  if (i % 7 === 3) { paras.push(job.en[i % job.en.length]); styles.push(english); continue; }
  if (i % 60 === 30) { paras.push('Zwischentitel in der Mitte'); styles.push(centred); continue; }
  paras.push(job.de[i % job.de.length]); styles.push(body);
}
book.contents = paras.join('\\r');
for (var k = 0; k < styles.length; k++) book.paragraphs.item(k).appliedParagraphStyle = styles[k];
for (var k2 = 5; k2 < styles.length; k2 += 9) { try { book.paragraphs.item(k2).words.itemByRange(3, 5).fontStyle = 'Italic'; } catch (e) {} }
var magParas = [];
for (var m = 0; m < job.magazine; m++) magParas.push(m % 9 === 0 ? 'Rubrik ' + (m / 9 + 1) : job.de[(m + 2) % job.de.length] + ' ' + job.en[m % job.en.length]);
mag.contents = magParas.join('\\r');
mag.texts.item(0).appliedParagraphStyle = body;
for (var m2 = 0; m2 < job.magazine; m2 += 9) mag.paragraphs.item(m2).appliedParagraphStyle = head;
for (var p2 = 1; p2 < bookPages + magPages; p2 += 4) {
  var r = doc.pages.item(p2).rectangles.add({ geometricBounds: [300, 200, 420, 360], fillColor: doc.swatches.itemByName('Black'), fillTint: 15 });
  r.textWrapPreferences.textWrapMode = TextWrapModes.BOUNDING_BOX_TEXT_WRAP;
  r.textWrapPreferences.textWrapOffset = [6, 6, 6, 6];
}
var last = doc.pages.item(bookPages + magPages).textFrames.add({ geometricBounds: [50, 300, 800, 565] });
var rparas = [];
for (var q = 0; q < 30; q++) rparas.push(job.de[q % job.de.length]);
last.contents = rparas.join('\\r');
last.parentStory.texts.item(0).appliedParagraphStyle = right;
doc.id + ',' + book.id + ',' + mag.id + ',' + last.parentStory.id;
`;

interface Block {
  phase: string;
  ms: number;
}

export async function soak(hooks: DevHooks & { toggle: (id: string) => void; jobRunning: () => boolean; click: (id: string) => unknown }, opts: { paragraphs?: number; magazine?: number; visible?: boolean; stories?: string[] }): Promise<unknown> {
  const id = require('indesign');
  const app = id.app;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  let phase = 'build';
  // The heartbeat: a 20 ms timer; a late beat means the panel could not have reacted to a click meanwhile.
  const blocks: Block[] = [];
  let beat = Date.now();
  const monitor = setInterval(() => {
    const now = Date.now();
    const gap = now - beat;
    beat = now;
    if (gap > 120) blocks.push({ phase, ms: gap });
  }, 20);
  const steps: { story: string; phase: string; ms: number; ok: boolean; status: string }[] = [];
  const settle = async (timeout: number): Promise<boolean> => {
    const t = Date.now();
    await wait(80);
    while (Date.now() - t < timeout) {
      if (!hooks.busy() && !hooks.jobRunning()) return true;
      await wait(50);
    }
    return false;
  };
  const step = async (story: string, name: string, act: () => unknown, timeout = 120000, extra?: () => Promise<boolean>): Promise<void> => {
    phase = `${story}: ${name}`;
    const t = Date.now();
    let ok = true;
    try {
      await act();
      ok = await settle(timeout);
      if (ok && extra) ok = await extra();
    } catch (e) {
      ok = false;
      steps.push({ story, phase: name, ms: Date.now() - t, ok: false, status: `threw: ${String((e as Error)?.message ?? e)}` });
      return;
    }
    const status = String(hooks.tickInfo().status ?? '');
    steps.push({ story, phase: name, ms: Date.now() - t, ok: ok && !/could not finish|failed/i.test(status), status: status.slice(0, 120) });
  };

  app.insertLabel('flatter-soak-job', JSON.stringify({ visible: !!opts.visible, paragraphs: opts.paragraphs ?? 1200, magazine: opts.magazine ?? 300, de: SOAK_DE, en: SOAK_EN }));
  const t0 = Date.now();
  let built = '';
  try {
    built = String(app.doScript(SOAK_BUILD, id.ScriptLanguage.JAVASCRIPT));
  } finally {
    app.insertLabel('flatter-soak-job', '');
  }
  const buildMs = Date.now() - t0;
  const [docId, ...storyIds] = built.split(',').map(Number);
  const doc = app.documents.itemByID(docId);
  const names = ['book', 'magazine', 'right-aligned'];
  try {
    for (let s = 0; s < storyIds.length; s++) {
      const name = names[s]!;
      if (opts.stories && !opts.stories.includes(name)) continue;
      const story = doc.stories.itemByID(storyIds[s]);
      hooks.setTarget(story);
      hooks.typed(undefined);
      await step(name, 'Preview', () => hooks.apply());
      await step(name, 'slider drag (12 moves)', async () => {
        for (let k = 0; k < 12; k++) {
          hooks.slide(12 + (k % 9));
          await wait(40);
        }
      });
      await step(name, 'Keep phrases together off', () => hooks.toggle('sense'));
      await step(name, 'Keep phrases together on', () => hooks.toggle('sense'));
      await step(name, 'Align line ends exactly on', () => hooks.toggle('tracking'));
      await step(name, 'Apply to whole story', () => hooks.applyWhole(), 900000);
      const before = hooks.watchInfo().log.length;
      await step(name, 'typing a word', async () => {
        let at = Number(story.paragraphs.item(Math.min(4, Number(story.paragraphs.length) - 1)).index) + 30;
        for (const ch of Array.from('Satzspiegel ')) {
          story.insertionPoints.item(at).contents = ch;
          at++;
          hooks.typed(at);
          await wait(60);
        }
      }, 60000, async () => {
        for (let k = 0; k < 300 && hooks.watchInfo().log.length <= before; k++) await wait(50);
        return hooks.watchInfo().log.length > before && (await settle(60000));
      });
      await step(name, 'Undo', async () => {
        doc.undo();
        await wait(800);
      });
      await step(name, 'Remove rag (button click)', () => hooks.click('remove'));
      await step(name, 'Align line ends exactly off', () => hooks.toggle('tracking'));
      hooks.setTarget(undefined);
    }
  } finally {
    clearInterval(monitor);
    hooks.typed(undefined);
    hooks.setTarget(undefined);
    try {
      doc.close(id.SaveOptions.NO);
    } catch {
      /* closed */
    }
  }
  const byPhase = new Map<string, { count: number; max: number; total: number }>();
  for (const b of blocks) {
    const x = byPhase.get(b.phase) ?? { count: 0, max: 0, total: 0 };
    x.count++;
    x.max = Math.max(x.max, b.ms);
    x.total += b.ms;
    byPhase.set(b.phase, x);
  }
  const poll = hooks.watchInfo().poll;
  return {
    pass: steps.every((s) => s.ok),
    buildMs,
    steps: steps.map((s) => `${s.ok ? 'ok  ' : 'FAIL'} ${s.story} · ${s.phase}: ${s.ms} ms${s.status ? ` · ${s.status}` : ''}`),
    blocked: [...byPhase.entries()].sort((a, b) => b[1].max - a[1].max).map(([p, x]) => `${p}: ${x.count}× blocked, longest ${x.max} ms, ${x.total} ms in all`),
    longestBlockMs: Math.max(0, ...blocks.map((b) => b.ms)),
    typingCheck: poll ? `${poll.n} checks, mean ${poll.mean.toFixed(1)} ms, max ${poll.max} ms` : undefined,
  };
}
