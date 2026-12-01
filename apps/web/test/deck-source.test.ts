// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DECK_TAG } from '../src/deck/messages';
import { deckTurn, openDeckSource } from '../src/deck/source';

const READY = { tag: DECK_TAG, type: 'ready', slides: 3, size: [1280, 720], title: 'T', fragments: [0, 2, 0] };

function send(source: unknown, data: unknown) {
  window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
}
function frameOf(parent: HTMLElement) {
  return parent.querySelector('iframe') as HTMLIFrameElement;
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('deckTurn', () => {
  it('forward', () => {
    expect([0, 1, 2, 3].map((a) => deckTurn(3, a, 1))).toEqual(['fragment', 'fragment', 'fragment', 'page']);
  });
  it('backward', () => {
    expect([0, 1].map((a) => deckTurn(3, a, -1))).toEqual(['page', 'fragment']);
  });
  it('no fragments', () => {
    expect(deckTurn(0, 0, 1)).toBe('page');
    expect(deckTurn(0, 0, -1)).toBe('page');
  });
});

describe('openDeckSource', () => {
  it('mounts a sandboxed frame and resolves on ready from it', async () => {
    const parent = document.body;
    const p = openDeckSource(parent, 'about:blank');
    const frame = frameOf(parent);
    expect(frame.className).toBe('ink-deck');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.hasAttribute('allow')).toBe(false);
    send(frame.contentWindow, READY);
    const src = await p;
    expect(src.info).toEqual({ slides: 3, size: [1280, 720], title: 'T', fragments: [0, 2, 0] });
    expect(src.at).toEqual({ slide: 1, fragment: 0 });
    src.destroy();
  });

  it('ignores other sources', async () => {
    const p = openDeckSource(document.body, 'about:blank');
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    send(window, READY);
    send(null, READY);
    await Promise.resolve();
    expect(settled).toBe(false);
    send(frameOf(document.body).contentWindow, READY);
    (await p).destroy();
  });

  it('times out without ready', async () => {
    vi.useFakeTimers();
    const p = openDeckSource(document.body, 'about:blank', 50);
    const assertion = expect(p).rejects.toThrow(/did not start/);
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
    expect(frameOf(document.body)).toBeNull();
  });

  it('onAt fires on at, ignores out-of-range, and ignores later ready', async () => {
    const p = openDeckSource(document.body, 'about:blank');
    const w = frameOf(document.body).contentWindow;
    send(w, { tag: DECK_TAG, type: 'at', slide: 2, fragment: 0 }); // before ready
    send(w, READY);
    const src = await p;
    expect(src.at).toEqual({ slide: 1, fragment: 0 });
    const fn = vi.fn();
    const off = src.onAt(fn);
    send(w, { tag: DECK_TAG, type: 'at', slide: 2, fragment: 1 });
    expect(fn).toHaveBeenCalledWith({ slide: 2, fragment: 1 });
    expect(src.at).toEqual({ slide: 2, fragment: 1 });
    send(w, { tag: DECK_TAG, type: 'at', slide: 4, fragment: 0 });
    send(w, { tag: DECK_TAG, type: 'at', slide: 2, fragment: 3 });
    send(w, { ...READY, slides: 1, fragments: [0] });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(src.at).toEqual({ slide: 2, fragment: 1 });
    expect(src.info.slides).toBe(3);
    off();
    send(w, { tag: DECK_TAG, type: 'at', slide: 3, fragment: 0 });
    expect(fn).toHaveBeenCalledTimes(1);
    src.destroy();
  });

  it('go, step and pause post to the frame', async () => {
    const p = openDeckSource(document.body, 'about:blank');
    const frame = frameOf(document.body);
    const spy = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {});
    send(frame.contentWindow, READY);
    const src = await p;
    src.go(2, 'last');
    src.step(-1);
    src.pause();
    expect(spy).toHaveBeenNthCalledWith(1, { tag: DECK_TAG, type: 'go', slide: 2, fragment: 'last' }, '*');
    expect(spy).toHaveBeenNthCalledWith(2, { tag: DECK_TAG, type: 'step', dir: -1 }, '*');
    expect(spy).toHaveBeenNthCalledWith(3, { tag: DECK_TAG, type: 'pause' }, '*');
    src.destroy();
  });

  it('destroy removes the frame and the listener', async () => {
    const p = openDeckSource(document.body, 'about:blank');
    const frame = frameOf(document.body);
    const w = frame.contentWindow;
    send(w, READY);
    const src = await p;
    const fn = vi.fn();
    src.onAt(fn);
    src.destroy();
    expect(document.querySelector('iframe')).toBeNull();
    send(w, { tag: DECK_TAG, type: 'at', slide: 2, fragment: 0 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('isolates a throwing onAt listener', async () => {
    const p = openDeckSource(document.body, 'about:blank');
    const w = frameOf(document.body).contentWindow;
    send(w, READY);
    const src = await p;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const second = vi.fn();
    src.onAt(() => { throw new Error('boom'); });
    src.onAt(second);
    expect(() => send(w, { tag: DECK_TAG, type: 'at', slide: 2, fragment: 0 })).not.toThrow();
    expect(second).toHaveBeenCalledWith({ slide: 2, fragment: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    src.destroy();
  });

  it('abort while pending rejects with cancelled, removes frame, clears timer', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const p = openDeckSource(document.body, 'about:blank', 50, ac.signal);
    const assertion = expect(p).rejects.toThrow(/cancelled/);
    ac.abort();
    await assertion;
    expect(document.querySelector('iframe')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('already-aborted signal rejects without mounting', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(openDeckSource(document.body, 'about:blank', 50, ac.signal)).rejects.toThrow(/cancelled/);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('destroy clears the timer and is idempotent', async () => {
    vi.useFakeTimers();
    const p = openDeckSource(document.body, 'about:blank', 50);
    send(frameOf(document.body).contentWindow, READY);
    const src = await p;
    expect(vi.getTimerCount()).toBe(0);
    src.destroy();
    expect(() => src.destroy()).not.toThrow();
  });
});
