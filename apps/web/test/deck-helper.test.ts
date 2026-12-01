// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDeckMessage } from '../src/deck/messages';
import { DECK_GO_MS } from '../src/deck/source';

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const HELPER = read('../src/deck/helper.js');
const FIXTURE_BODY = /<body[^>]*>([\s\S]*)<\/body>/.exec(read('../e2e/fixtures/deck.html'))![1]!
  .replace(/<script[\s\S]*?<\/script>/g, '');

let posted: unknown[];
let added: [string, EventListenerOrEventListenerObject][] = [];

function load(body: string) {
  document.head.innerHTML = '<title>Slide 1</title>';
  document.body.innerHTML = body;
  posted = [];
  vi.spyOn(window.parent, 'postMessage').mockImplementation((m: unknown) => void posted.push(m));
  const orig = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(((t: string, l: EventListenerOrEventListenerObject, o?: unknown) => {
    added.push([t, l]);
    orig(t, l, o as AddEventListenerOptions);
  }) as typeof window.addEventListener);
  // eslint-disable-next-line no-new-func
  new Function(HELPER)();
}
const send = (data: unknown, source: unknown = window.parent) =>
  window.dispatchEvent(Object.assign(new MessageEvent('message', { data }), { source }));

beforeEach(() => { location.hash = ''; });
afterEach(() => {
  vi.restoreAllMocks();
  added.forEach(([t, l]) => window.removeEventListener(t, l));
  added = [];
});

describe('deck helper', () => {
  it('posts ready', () => {
    load(FIXTURE_BODY);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({
      tag: 'inkslide-deck', type: 'ready', slides: 4, size: [1280, 720], title: 'Slide 1', fragments: [0, 3, 0, 0],
    });
    expect(parseDeckMessage(posted[0])).not.toBeNull();
  });

  it('posts nothing for a non-Marp page', () => {
    load('<p>hello</p>');
    expect(posted).toEqual([]);
  });

  it('ignores messages from other sources', () => {
    load(FIXTURE_BODY);
    send({ tag: 'inkslide-deck', type: 'go', slide: 3, fragment: 0 }, null);
    expect(location.hash).toBe('');
  });

  it('go sets the hash', () => {
    load(FIXTURE_BODY);
    send({ tag: 'inkslide-deck', type: 'go', slide: 3, fragment: 0 });
    expect(location.hash).toBe('#3');
  });

  it('step dispatches arrow keys', () => {
    load(FIXTURE_BODY);
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'step', dir: 1 });
    send({ tag: 'inkslide-deck', type: 'step', dir: -1 });
    expect(keys).toEqual(['ArrowRight', 'ArrowLeft']);
  });

  it('pause pauses media', () => {
    load(FIXTURE_BODY + '<video></video><audio></audio>');
    const spies = [...document.querySelectorAll('video, audio')].map((m) => {
      const pause = vi.fn();
      (m as HTMLMediaElement).pause = pause;
      return pause;
    });
    send({ tag: 'inkslide-deck', type: 'pause' });
    spies.forEach((s) => expect(s).toHaveBeenCalledTimes(1));
  });

  it('hides controls', () => {
    load(FIXTURE_BODY);
    const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
    expect(css).toContain('.bespoke-marp-osc');
    expect(css).toContain('[class^="ann-"]');
  });

  it('posts at when the active slide changes', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    svgs[1]!.classList.add('bespoke-marp-active');
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.at(-1)).toEqual({ tag: 'inkslide-deck', type: 'at', slide: 2, fragment: 0 });
    svgs[1]!.querySelector('[data-marpit-fragment="1"]')!.setAttribute('data-bespoke-marp-fragment', 'active');
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.at(-1)).toEqual({ tag: 'inkslide-deck', type: 'at', slide: 2, fragment: 1 });
  });

  it('at messages pass parseDeckMessage', async () => {
    load(FIXTURE_BODY);
    document.querySelectorAll('svg[data-marpit-svg]')[1]!.classList.add('bespoke-marp-active');
    await new Promise((r) => setTimeout(r, 0));
    expect(parseDeckMessage(posted.at(-1))).toEqual({ tag: 'inkslide-deck', type: 'at', slide: 2, fragment: 0 });
  });

  it('two quick go calls: only the last one steps', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 2 });
    send({ tag: 'inkslide-deck', type: 'go', slide: 3, fragment: 0 });
    svgs[1]!.classList.add('bespoke-marp-active'); // late arrival of the first go
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual([]);
    expect(location.hash).toBe('#3');
  });

  it('go waits for the slide to be active before stepping', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 2 });
    await new Promise((r) => setTimeout(r, 150));
    expect(keys).toEqual([]);
    svgs[1]!.classList.add('bespoke-marp-active');
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual(['ArrowRight', 'ArrowRight']);
  });

  it('a step during a pending go moves its target fragment', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 0 });
    send({ tag: 'inkslide-deck', type: 'step', dir: 1 });
    send({ tag: 'inkslide-deck', type: 'step', dir: 1 });
    send({ tag: 'inkslide-deck', type: 'step', dir: -1 });
    send({ tag: 'inkslide-deck', type: 'step', dir: 1 });
    expect(keys).toEqual([]); // not on the old slide
    svgs[1]!.classList.add('bespoke-marp-active');
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual(['ArrowRight', 'ArrowRight']);
    expect(location.hash).toBe('#2');
  });

  it('one hash at a time: a go back waits until the slide asked for before is shown', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    const show = (i: number) => svgs.forEach((svg, k) => svg.classList.toggle('bespoke-marp-active', k === i));
    show(1);
    location.hash = '#2';
    await new Promise((r) => setTimeout(r, 10));
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    // Slide 3 asked for, then slide 2 again before the deck left slide 2.
    send({ tag: 'inkslide-deck', type: 'go', slide: 3, fragment: 0 });
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 'last' });
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual([]); // slide 2 is shown, but the deck is still to go to slide 3
    expect(location.hash).toBe('#3');
    show(2); // the deck shows slide 3
    await new Promise((r) => setTimeout(r, 60));
    expect(location.hash).toBe('#2');
    expect(keys).toEqual([]);
    show(1); // and slide 2 again
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual(['ArrowRight', 'ArrowRight', 'ArrowRight']);
  });

  it('asks again for a slide bespoke dropped (hash already right)', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    const show = (i: number) => svgs.forEach((svg, k) => svg.classList.toggle('bespoke-marp-active', k === i));
    show(2); // slide 3 shown, although the hash says slide 2 (a navigation dropped in a transition)
    location.hash = '#2';
    await new Promise((r) => setTimeout(r, 10));
    let changes = 0;
    window.addEventListener('hashchange', () => changes++);
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 1 });
    await new Promise((r) => setTimeout(r, 320));
    expect(changes).toBeGreaterThanOrEqual(2); // at once, and again after RETRY_MS
    expect(keys).toEqual([]);
    show(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(keys).toEqual(['ArrowRight']);
  });

  it('gives up on a go before the host stops waiting for it (DECK_GO_MS)', () => {
    const giveUp = Number(/var GIVE_UP_MS = (\d+);/.exec(HELPER)![1]);
    expect(giveUp).toBeGreaterThan(0);
    expect(DECK_GO_MS).toBeGreaterThan(giveUp);
  });

  it('clamps the fragment to the slide count', async () => {
    load(FIXTURE_BODY);
    const svgs = document.querySelectorAll('svg[data-marpit-svg]');
    svgs[1]!.classList.add('bespoke-marp-active');
    location.hash = '#2';
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    send({ tag: 'inkslide-deck', type: 'go', slide: 2, fragment: 99 });
    await new Promise((r) => setTimeout(r, 10));
    expect(keys).toEqual(['ArrowRight', 'ArrowRight', 'ArrowRight']);
  });
});
