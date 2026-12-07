/**
 * postMessage protocol between the app (host) and a sandboxed Marp HTML deck.
 * Messages from the deck are untrusted: parseDeckMessage rebuilds them from
 * checked known fields and never throws.
 */
export const DECK_TAG = 'inkslide-deck';
export const MAX_DECK_SLIDES = 2000;

const MAX_SIZE = 10000;
const MAX_TITLE = 500;

/** `slide` is 1-based; `fragment` 0 = none shown yet; `fragments[i]` = fragment count of slide i+1. */
export type DeckToHost =
  | { tag: typeof DECK_TAG; type: 'ready'; slides: number; size: [number, number]; title: string; fragments: number[] }
  | { tag: typeof DECK_TAG; type: 'at'; slide: number; fragment: number };

export type HostToDeck =
  | { tag: typeof DECK_TAG; type: 'go'; slide: number; fragment: number | 'last' }
  | { tag: typeof DECK_TAG; type: 'step'; dir: 1 | -1 }
  | { tag: typeof DECK_TAG; type: 'pause' };

const isInt = (v: unknown, min: number, max = Infinity): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function parseDeckMessage(data: unknown): DeckToHost | null {
  try {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    const d = data as Record<string, unknown>;
    if (d.tag !== DECK_TAG) return null;
    if (d.type === 'at') {
      const slide = d.slide, fragment = d.fragment;
      if (!isInt(slide, 1) || !isInt(fragment, 0)) return null;
      return { tag: DECK_TAG, type: 'at', slide, fragment };
    }
    if (d.type === 'ready') {
      const slides = d.slides;
      if (!isInt(slides, 1, MAX_DECK_SLIDES)) return null;
      const size = d.size;
      if (!Array.isArray(size) || size.length !== 2) return null;
      const w = size[0], h = size[1];
      const okDim = (n: unknown): n is number =>
        typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_SIZE;
      if (!okDim(w) || !okDim(h)) return null;
      const frag = d.fragments;
      if (!Array.isArray(frag) || frag.length !== slides) return null;
      const fragments: number[] = [];
      for (let i = 0; i < slides; i++) {
        const f = frag[i];
        if (!isInt(f, 0)) return null;
        fragments.push(f);
      }
      const t = d.title;
      if (typeof t !== 'string') return null;
      return { tag: DECK_TAG, type: 'ready', slides, size: [w, h], title: t.slice(0, MAX_TITLE), fragments };
    }
    return null;
  } catch {
    return null;
  }
}
