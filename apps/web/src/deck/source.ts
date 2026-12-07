import { DECK_TAG, parseDeckMessage, type HostToDeck } from './messages';

export const DECK_READY_MS = 10_000;
/**
 * How long the host waits for the deck to reach a go before it takes the deck's own
 * report as the truth: longer than helper.js GIVE_UP_MS (2 s, checked by a test).
 */
export const DECK_GO_MS = 2500;

export interface DeckInfo { slides: number; size: [number, number]; title: string; fragments: number[] }
export interface DeckAt { slide: number; fragment: number }
export interface DeckSource {
  readonly frame: HTMLIFrameElement;
  readonly info: DeckInfo;
  readonly at: DeckAt;
  go(slide: number, fragment: number | 'last'): void;
  step(dir: 1 | -1): void;
  pause(): void;
  onAt(fn: (at: DeckAt) => void): () => void;
  destroy(): void;
}

/** Pure: dir 1 -> 'fragment' iff at < fragments; dir -1 -> 'fragment' iff at > 0; else 'page'. */
export function deckTurn(fragments: number, at: number, dir: 1 | -1): 'fragment' | 'page' {
  return dir === 1 ? (at < fragments ? 'fragment' : 'page') : at > 0 ? 'fragment' : 'page';
}

/** Mount a frame for `url` in `parent`; resolve on `ready` from that frame; reject after readyMs, frame removed. */
export function openDeckSource(
  parent: HTMLElement,
  url: string,
  readyMs = DECK_READY_MS,
  signal?: AbortSignal,
): Promise<DeckSource> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Opening the deck was cancelled.'));
    const frame = document.createElement('iframe');
    frame.className = 'ink-deck';
    frame.setAttribute('sandbox', 'allow-scripts');
    const listeners = new Set<(at: DeckAt) => void>();
    let info: DeckInfo | null = null;
    let at: DeckAt = { slide: 1, fragment: 0 };

    const post = (m: HostToDeck) => frame.contentWindow?.postMessage(m, '*');
    const onMessage = (e: MessageEvent) => {
      if (!frame.contentWindow || e.source !== frame.contentWindow) return;
      const m = parseDeckMessage(e.data);
      if (!m) return;
      if (m.type === 'ready') {
        if (info) return;
        info = { slides: m.slides, size: m.size, title: m.title, fragments: m.fragments };
        clearTimeout(timer);
        resolve(source);
      } else if (info) {
        if (m.slide > info.slides || m.fragment > (info.fragments[m.slide - 1] ?? 0)) return;
        at = { slide: m.slide, fragment: m.fragment };
        for (const fn of [...listeners]) {
          try { fn(at); } catch (err) { console.error('deck onAt listener failed', err); }
        }
      }
    };
    let destroyed = false;
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      window.removeEventListener('message', onMessage);
      listeners.clear();
      frame.remove();
    };
    const onAbort = () => {
      const pending = !info;
      destroy();
      if (pending) reject(new Error('Opening the deck was cancelled.'));
    };
    const source: DeckSource = {
      frame,
      get info() { return info!; },
      get at() { return at; },
      go: (slide, fragment) => post({ tag: DECK_TAG, type: 'go', slide, fragment }),
      step: (dir) => post({ tag: DECK_TAG, type: 'step', dir }),
      pause: () => post({ tag: DECK_TAG, type: 'pause' }),
      onAt(fn) { listeners.add(fn); return () => void listeners.delete(fn); },
      destroy,
    };
    const timer = setTimeout(() => {
      destroy();
      reject(new Error('The deck did not start. It may be broken or not an Inkslide-compatible Marp HTML deck.'));
    }, readyMs);

    signal?.addEventListener('abort', onAbort);
    window.addEventListener('message', onMessage);
    frame.src = url;
    parent.appendChild(frame);
  });
}
