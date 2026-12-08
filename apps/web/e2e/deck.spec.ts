/* Marp HTML decks in the viewer: the deck runs in a sandboxed frame under the
 * ink layer. The shell is a stand-in bridge (window.inkslide, as in
 * backup.spec.ts) that keeps notes in memory keyed by sha256 and hands out a
 * DeckFile whose URL the test serves with the deck CSP (deck-fixture.ts),
 * the helper script inserted as the Tauri shell does. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream, PDFRef } from 'pdf-lib';
import { serveDeck } from './deck-fixture';
import { expectCounter, fileItem, FIXTURE, firePointers, openPdf, pageBox, penStroke, penStrokes } from './helpers';

const here = dirname(fileURLToPath(import.meta.url));
const read = (...p: string[]): string => readFileSync(join(here, ...p), 'utf8');
const helper = read('..', 'src', 'deck', 'helper.js');
const withHelper = (html: string): string => {
  const at = html.lastIndexOf('</body>');
  return `${html.slice(0, at)}<script>${helper}</script>${html.slice(at)}`;
};
const deckHtml = withHelper(read('fixtures', 'deck.html'));
/** The deck with a helper that ignores go (a slide bespoke never reaches). */
const stuckHtml = withHelper(read('fixtures', 'deck.html')).replace('function go(slide, fragment) {', 'function go(slide, fragment) { return;');
const notMarpHtml = withHelper(read('fixtures', 'not-marp.html'));
const DECK_PDF = join(here, 'fixtures', 'deck.pdf');

const SHA = 'a'.repeat(64);
const DECK_URL = '/__deck/t1/index.html';
const NOT_MARP_URL = '/__deck/t2/index.html';
const STUCK_URL = '/__deck/t3/index.html';
/** The fixture deck's <title>, which the helper reports as the deck title. */
const TITLE = 'Slide 1';

/**
 * Benign page errors from the deck's own bespoke: a view transition skipped or superseded
 * (WebKit: "Old view transition aborted by new view transition" on fast steps), and the
 * sandbox refusing Fullscreen / ScreenWakeLock.
 */
const BENIGN = /Transition was skipped|Skipping view transition|Old view transition aborted by new view transition|Permission policy '(Fullscreen|ScreenWakeLock)'/;

const stroke = (id: string) => ({ id, tool: 'pen', color: '#000000', size: 3, points: [[100, 100, 0.5], [300, 200, 0.5]] });
/** Marp Notes (v1) for a deck of `slides` slides with one stroke on each listed slide. */
const marpNotes = (slides: number, on: number[]): string => JSON.stringify({
  format: 'marp-notes', version: 1, deck: { title: TITLE, slides, size: [1280, 720] },
  pages: on.map(n => ({ id: `s${n}`, kind: 'slide', slide: n, strokes: [stroke(`k${n}`)] })),
});

interface Init {
  /** Saved notes by sha256. */
  notes: Record<string, string>;
  /** What importNotes returns. */
  importText?: string | null;
}

interface Stub {
  notes: Record<string, string>;
  /** URL and name of the next openDeck(). */
  deck: { url: string; name: string };
  /** What openPdf() returns (bytes), else the file chooser; the bytes exportPdf() got. */
  pdf: number[] | null;
  exported: { bytes: number[]; name: string } | null;
}

/** Page errors of the test (BENIGN filtered), checked after each test. */
let errors: string[] = [];
test.afterEach(() => { expect(errors).toEqual([]); });

/** Install the stand-in bridge, load the app and serve the decks. */
async function setup(page: Page, init: Init = { notes: {} }): Promise<string[]> {
  errors = [];
  page.on('pageerror', e => { if (!BENIGN.test(e.message)) errors.push(e.message); });
  await page.addInitScript(([init, sha, url]) => {
    const st: Stub = { notes: { ...init.notes }, deck: { url, name: 'deck.html' }, pdf: null, exported: null };
    (window as unknown as { stub: Stub }).stub = st;
    const pick = (): Promise<{ path: null; name: string; bytes: Uint8Array } | null> => new Promise(resolve => {
      // A file input, so Playwright's file chooser (openPdf helper) works through the bridge.
      const input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.addEventListener('change', async () => {
        const f = input.files && input.files[0];
        input.remove();
        resolve(f ? { path: null, name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) } : null);
      });
      document.body.appendChild(input);
      input.click();
    });
    (window as unknown as { inkslide: unknown }).inkslide = {
      platform: 'electron',
      initialPath: async () => null,
      openPdf: async () => (st.pdf ? { path: null, name: 'deck.pdf', bytes: new Uint8Array(st.pdf) } : pick()),
      openDeck: async () => ({ kind: 'deck', path: null, name: st.deck.name, bytes: new Uint8Array(), sha256: sha, url: st.deck.url }),
      readNotes: async (_f: unknown, key: string) => st.notes[key] ?? null,
      writeNotes: async (_f: unknown, text: string, key: string) => { st.notes[key] = text; },
      confirm: async () => true,
      exportPdf: async (bytes: Uint8Array, name: string) => { st.exported = { bytes: [...bytes], name }; return true; },
      print: async () => false,
      importNotes: async () => (init.importText ? { name: 'notes.json', text: init.importText } : null),
      onOpenRequest: () => () => {},
      onMenuCommand: () => () => {},
      onCloseRequest: () => () => {},
      pathForFile: () => '',
      recentFiles: async () => [],
      removeRecent: async () => {},
      openRecent: async () => null,
      onRecentChanged: () => {},
    };
  }, [init, SHA, DECK_URL] as const);
  await page.goto('/');
  await serveDeck(page, deckHtml, DECK_URL);
  await serveDeck(page, notMarpHtml, NOT_MARP_URL);
  await serveDeck(page, stuckHtml, STUCK_URL);
  return errors;
}

/** Open the stand-in's deck: the start screen's button, else File → Open Marp deck…. */
async function openDeck(page: Page): Promise<void> {
  const start = page.locator('.ink-open-deck');
  if (await start.isVisible()) await start.click();
  else await (await fileItem(page, 'open-deck')).click();
}

const frame = (page: Page) => page.frameLocator('iframe.ink-deck');
const savedNotes = (page: Page) =>
  page.evaluate(sha => (window as unknown as { stub: Stub }).stub.notes[sha] ?? null, SHA);
const save = (page: Page) => page.evaluate(() => (window as unknown as { inkslideViewer: { save(): Promise<void> } }).inkslideViewer.save());

test('opens a deck', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await expect(page.locator('iframe.ink-deck[sandbox="allow-scripts"]')).toHaveCount(1);
  await expect(page.locator('.ink-page svg.ann-page')).toHaveCount(1);
  await expect(frame(page).locator('svg[data-marpit-svg]').first()).toHaveClass(/bespoke-marp-active/);
});

test('a slide the deck never reaches: the viewer follows the deck', async ({ page }) => {
  await setup(page);
  await page.evaluate(url => { (window as unknown as { stub: Stub }).stub.deck.url = url; }, STUCK_URL);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4 · 0/3');
  // The frame stays on slide 1; once the go's time is up the viewer shows slide 1 again,
  // so ink goes where the frame is.
  await expect.poll(() => page.locator('.ink-page').getAttribute('data-page-id'), { timeout: 6000 }).toBe('s1');
  await expectCounter(page, '1 / 4');
  await expect(frame(page).locator('svg[data-marpit-svg]').first()).toHaveClass(/bespoke-marp-active/);
});

test('the viewer follows the deck only after pen-up', async ({ page }) => {
  await setup(page);
  await page.evaluate(url => { (window as unknown as { stub: Stub }).stub.deck.url = url; }, STUCK_URL);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4 · 0/3');
  const box = await pageBox(page);
  const at = (t: number) => ({ x: box.x + box.width * (0.2 + 0.4 * t), y: box.y + box.height * 0.5 });
  const pen = { pointerType: 'pen', id: 7 } as const;
  await firePointers(page, [
    { ...pen, type: 'pointerover', ...at(0), buttons: 0 },
    { ...pen, type: 'pointerdown', ...at(0), buttons: 1 },
    { ...pen, type: 'pointermove', ...at(0.5), buttons: 1 },
  ]);
  // The go's time (2.5 s) passes with the pen down: the page stays.
  await page.waitForTimeout(3200);
  await expect(page.locator('.ink-page')).toHaveAttribute('data-page-id', 's2');
  await firePointers(page, [
    { ...pen, type: 'pointermove', ...at(1), buttons: 1 },
    { ...pen, type: 'pointerup', ...at(1), buttons: 0 },
  ]);
  await expect(page.locator('.ink-page')).toHaveAttribute('data-page-id', 's1');
  await expectCounter(page, '1 / 4');
  await save(page);
  const json = JSON.parse((await savedNotes(page))!);
  expect(json.pages.find((p: { id: string }) => p.id === 's2').strokes).toHaveLength(1);
});

test('a PDF that fails while another open waits still says so', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const v = (window as unknown as { inkslideViewer: { open(f: unknown): Promise<void> } }).inkslideViewer;
    const bad = (name: string) => ({ path: null, name, bytes: new Uint8Array([1, 2, 3]) });
    void v.open(bad('bad1.pdf'));
    void v.open(bad('bad2.pdf')); // queued while the first opens
  });
  await expect(page.locator('.ann-banner-error', { hasText: 'Could not open bad1.pdf' })).toBeVisible();
  await expect(page.locator('.ann-banner-error', { hasText: 'Could not open bad2.pdf' })).toBeVisible();
});

test('writes on a slide and saves', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await expect(penStrokes(page)).toHaveCount(1);
  await save(page);
  const json = JSON.parse((await savedNotes(page))!);
  expect(json.format).toBe('marp-notes');
  expect(json.deck.source).toBeUndefined();
  expect(json.deck.slides).toBe(4);
  const s1 = json.pages.find((p: { id: string }) => p.id === 's1');
  expect(s1.strokes).toHaveLength(1);
});

test('steps through fragments', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  const slides = frame(page).locator('svg[data-marpit-svg]');
  const shown = slides.nth(1).locator('[data-bespoke-marp-fragment="active"]');
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4 · 0/3');
  await expect(slides.nth(1)).toHaveClass(/bespoke-marp-active/);
  for (const n of [1, 2, 3]) {
    await page.keyboard.press('ArrowRight');
    await expectCounter(page, `2 / 4 · ${n}/3`);
    await expect(shown).toHaveCount(n);
  }
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '3 / 4');
  await expect(slides.nth(2)).toHaveClass(/bespoke-marp-active/);
  await page.keyboard.press('ArrowLeft');
  await expectCounter(page, '2 / 4 · 3/3');
  await expect(slides.nth(1)).toHaveClass(/bespoke-marp-active/);
  await expect(shown).toHaveCount(3);
  await page.keyboard.press('ArrowLeft');
  await expectCounter(page, '2 / 4 · 2/3');
  await expect(shown).toHaveCount(2);
});

test('fast steps stay in step with the deck', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  const slides = frame(page).locator('svg[data-marpit-svg]');
  // A page turn and fragment steps before the deck has reached the new slide.
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4 · 3/3');
  await expect(slides.nth(1)).toHaveClass(/bespoke-marp-active/);
  await expect(slides.nth(1).locator('[data-bespoke-marp-fragment="active"]')).toHaveCount(3);
  // Back from slide 3 and on stepping back at once: slide 2 with all fragments, then one less.
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '3 / 4');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expectCounter(page, '2 / 4 · 2/3');
  await expect(slides.nth(1)).toHaveClass(/bespoke-marp-active/);
  await expect(slides.nth(1).locator('[data-bespoke-marp-fragment="active"]')).toHaveCount(2);
  await page.waitForTimeout(300); // no late report moves it again
  await expectCounter(page, '2 / 4 · 2/3');
});

test('blank page hides the frame', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  const deck = page.locator('iframe.ink-deck');
  await expect(deck).toBeVisible();
  await page.keyboard.press('b');
  await expectCounter(page, '1 / 4 · blank 1/1');
  await expect(deck).toBeHidden();
  await page.keyboard.press('ArrowLeft');
  await expectCounter(page, '1 / 4 · +1 blank');
  await expect(deck).toBeVisible();
});

test('notes survive reopen', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await expect(penStrokes(page)).toHaveCount(1);
  // Another document in between, then the same deck file under another name.
  await openPdf(page, DECK_PDF);
  await expect(page.locator('iframe.ink-deck')).toHaveCount(0);
  await expect(penStrokes(page)).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { stub: Stub }).stub.deck.name = 'renamed.html'; });
  await openDeck(page);
  await expect(page.locator('iframe.ink-deck')).toHaveCount(1);
  await expectCounter(page, '1 / 4');
  await expect(penStrokes(page)).toHaveCount(1);
  // And the same deck again while it is open.
  await openDeck(page);
  await expect(page.locator('iframe.ink-deck')).toHaveCount(1);
  await expect(penStrokes(page)).toHaveCount(1);
});

test('fewer slides than notes', async ({ page }) => {
  await setup(page, { notes: { [SHA]: marpNotes(6, [1, 6]) } });
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await expect(page.locator('.ann-banner-warn', { hasText: 'Notes deck has 6 slides, this deck has 4' })).toBeVisible();
  await expect(page.locator('iframe.ink-deck')).toHaveCount(1);
  await expect(penStrokes(page)).toHaveCount(1);
});

test('rejects a non-Marp html', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await page.evaluate(url => {
    (window as unknown as { __inkslideDeckReadyMs: number }).__inkslideDeckReadyMs = 300;
    const st = (window as unknown as { stub: Stub }).stub;
    st.deck = { url, name: 'not-marp.html' };
  }, NOT_MARP_URL);
  await openDeck(page);
  await expect(page.locator('.ann-banner-error', { hasText: 'Could not open not-marp.html' })).toContainText('did not start');
  // The open deck stays, with its notes; the failed frame is gone.
  await expect(page.locator('iframe.ink-deck')).toHaveCount(1);
  await expect(page.locator('iframe.ink-deck')).toHaveAttribute('src', /t1/);
  await expectCounter(page, '1 / 4');
  await expect(penStrokes(page)).toHaveCount(1);
});

test('PDF still opens', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await openPdf(page, DECK_PDF);
  await expect(page.locator('iframe.ink-deck')).toHaveCount(0);
  await expectCounter(page, '1 / 4');
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4');
  await expect(page.locator('.ink-page')).toHaveAttribute('data-page-id', 'p2');
});

test('imports Marp Notes json', async ({ page }) => {
  await setup(page, { notes: {}, importText: marpNotes(4, [2]) });
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await (await fileItem(page, 'load')).click();
  await expect(page.locator('.ann-banner', { hasText: 'Imported notes.json' })).toBeVisible();
  await expect(page.locator('.ann-banner', { hasText: 'scaled' })).toHaveCount(0);
  await expect(penStrokes(page)).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expectCounter(page, '2 / 4 · 0/3');
  await expect(penStrokes(page)).toHaveCount(1);
});

test('overview shows slide tiles', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await page.locator('.ann-bar [data-id="page-label"]').click();
  await expect(page.locator('#ann-ov')).toBeVisible();
  const items = page.locator('#ann-ov .ann-ov-item');
  await expect(items).toHaveCount(4);
  await expect(items.locator('.ann-ov-num')).toHaveText(['1', '2', '3', '4']);
  await expect(items.nth(0).locator('svg path.ann-stroke-pen')).toHaveCount(1);
  await expect(items.nth(0).locator('.ink-ov-pdf')).toHaveCount(0);
  await items.nth(2).click();
  await expectCounter(page, '3 / 4');
});

test('interact passes taps to the deck', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight'); // slide 2 has 3 fragments
  await expectCounter(page, '4 / 4');
  const btn = page.locator('.ann-bar [data-id="interact"]');
  await expect(btn).toBeVisible();
  await page.keyboard.press('i');
  await expect(btn).toHaveClass(/is-active/);
  await expect(frame(page).locator('svg[data-marpit-svg]').nth(3)).toHaveClass(/bespoke-marp-active/);
  // The deck fades between slides (a view transition in Chromium): until it ends, a tap lands on
  // the transition, not the slide. Slow machines can still be fading here, and a transition
  // that is still capturing has no animations yet, so wait for the transition itself.
  const deck = page.frames().find(f => f !== page.mainFrame() && f.url().includes('__deck'))!;
  await expect.poll(() => deck.evaluate(() =>
    !document.documentElement.matches(':active-view-transition') && document.getAnimations().length === 0)).toBe(true);
  const box = (await frame(page).locator('#tap').boundingBox())!;
  const at = [box.x + box.width / 2, box.y + box.height / 2];
  // The ink layer lets the point through to the frame.
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.tagName, at)).toBe('IFRAME');
  // WebKit hit-tests the section, not the button, in the deck's scaled foreignObject (the deck
  // alone does the same there): the tap itself is checked on Chromium.
  test.skip(test.info().project.name === 'webkit', 'WebKit hit-testing inside the deck');
  await page.mouse.click(at[0], at[1]);
  await expect.poll(() => page.frames().find(f => f !== page.mainFrame() && f.url().includes('__deck'))?.title()).toBe('tapped');
});

test('pen tool ends interact', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  const btn = page.locator('.ann-bar [data-id="interact"]');
  await page.keyboard.press('i');
  await expect(btn).toHaveClass(/is-active/);
  await expect(page.locator('.ink-page')).toHaveClass(/is-interact/);
  await page.keyboard.press('p');
  await expect(btn).not.toHaveClass(/is-active/);
  await expect(page.locator('.ink-page')).not.toHaveClass(/is-interact/);
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await expect(penStrokes(page)).toHaveCount(1);
});

test('interact is hidden for PDFs', async ({ page }) => {
  await setup(page);
  await openPdf(page, DECK_PDF);
  await expectCounter(page, '1 / 4');
  await expect(page.locator('.ann-bar [data-id="interact"]:visible')).toHaveCount(0);
});

/** The operators (tokens of the content stream) of page `i` of a PDF. */
async function operators(bytes: Uint8Array, i: number): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  const contents = doc.getPage(i).node.Contents();
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  let n = 0;
  for (const r of refs) {
    const stream = r instanceof PDFRef ? doc.context.lookup(r) : r;
    if (stream instanceof PDFRawStream) n += Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1').split(/\s+/).length;
  }
  return n;
}

const exported = (page: Page) => page.evaluate(() => (window as unknown as { stub: Stub }).stub.exported);
const offerPdf = (page: Page, file: string) =>
  page.evaluate(bytes => { (window as unknown as { stub: Stub }).stub.pdf = bytes; }, [...readFileSync(file)]);

test('exports onto the deck PDF', async ({ page }) => {
  await setup(page);
  await offerPdf(page, DECK_PDF);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await expect(penStrokes(page)).toHaveCount(1);
  await (await fileItem(page, 'pdf')).click();
  await expect.poll(() => exported(page)).not.toBeNull();
  const out = (await exported(page))!;
  expect(out.name).toBe('deck-notes.pdf');
  const bytes = new Uint8Array(out.bytes);
  expect((await PDFDocument.load(bytes)).getPageCount()).toBe(4);
  const original = new Uint8Array(readFileSync(DECK_PDF));
  expect(await operators(bytes, 0)).toBeGreaterThan(await operators(original, 0));
  expect(await operators(bytes, 1)).toBe(await operators(original, 1));
});

test('refuses a PDF with another page count', async ({ page }) => {
  await setup(page);
  await offerPdf(page, FIXTURE);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await (await fileItem(page, 'pdf')).click();
  const err = page.locator('.ann-banner-error');
  await expect(err).toContainText('the deck 4 slides');
  expect(((await err.locator('.ann-banner-text').textContent()) ?? '').startsWith('The PDF has')).toBe(true);
  await expect(page.locator('.ann-banner', { hasText: 'Pick the PDF version' })).toHaveCount(0);
  expect(await exported(page)).toBeNull();
});

test('cancelling the PDF picker leaves no banner', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await page.evaluate(() => { (window as unknown as { inkslide: { openPdf(): Promise<null> } }).inkslide.openPdf = async () => null; });
  await (await fileItem(page, 'pdf')).click();
  await page.waitForTimeout(300);
  await expect(page.locator('.ann-banner')).toHaveCount(0);
  expect(await exported(page)).toBeNull();
});

test('snapshot is off on deck slides, on for blank pages', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  const snap = page.locator('.ann-bar [data-id="snapshot"]');
  await expect(snap).toBeDisabled();
  await expect(snap).toHaveAttribute('title', /blank pages/);
  await page.keyboard.press('c'); // the shortcut does not enter the tool either
  await expect(snap).not.toHaveClass(/is-active/);
  await page.keyboard.press('b'); // a blank page after the slide
  await expect(page.locator('.ink-page')).toHaveClass(/is-blank/);
  await expect(snap).toBeEnabled();
  await page.keyboard.press('c');
  await expect(snap).toHaveClass(/is-active/);
  await page.keyboard.press('ArrowLeft'); // back onto the slide: the tool falls back to the pen
  await expect(page.locator('.ink-page')).not.toHaveClass(/is-blank/);
  await expect(snap).not.toHaveClass(/is-active/);
  await expect(snap).toBeDisabled();
  await expect(page.locator('.ann-bar [data-id="pen"]')).toHaveClass(/is-active/);
});

test('toggling annotate mode ends interact', async ({ page }) => {
  await setup(page);
  await openDeck(page);
  await expectCounter(page, '1 / 4');
  await page.keyboard.press('i');
  await expect(page.locator('.ink-page')).toHaveClass(/is-interact/);
  await page.keyboard.press('a');
  await page.keyboard.press('a');
  await expect(page.locator('.ink-page')).not.toHaveClass(/is-interact/);
  await penStroke(page, [0.2, 0.3], [0.6, 0.5]);
  await expect(penStrokes(page)).toHaveCount(1);
});
