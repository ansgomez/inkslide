/* Inkslide web - page counter text and page-number helpers (pure) */
import type { NotesDoc } from '@inkslide/annotate';
import { slidePrefix } from '@inkslide/annotate/model';
import { formatLabel } from '@inkslide/annotate/pages';

/**
 * "3 / 37", "3 / 37 · +2 blank", "3 / 37 · blank 1/2" (as pages.js); "– / –" without a page.
 * `fragment`: the shown fragments of a deck slide, appended as " · 2/3" when it has any.
 */
export function pageCounter(doc: NotesDoc | null, pageId: string | null, fragment?: { at: number; of: number }): string {
  if (!doc || !pageId || !doc.deck.slides) return '– / –';
  const label = formatLabel(doc.position(pageId), doc.deck.slides);
  return fragment && fragment.of > 0 ? `${label} · ${fragment.at}/${fragment.of}` : label;
}

/** PDF page number of a "p<n>" page id, else null. */
export function pdfPageNumber(pageId: string): number | null {
  const m = /^p(\d+)$/.exec(pageId);
  return m ? Number(m[1]) : null;
}

/** Source page number of a slide page id ("s<n>" Marp slide or "p<n>" PDF page), else null. */
export function slideNumber(pageId: string): number | null {
  const m = /^[ps](\d+)$/.exec(pageId);
  return m ? Number(m[1]) : null;
}

/** Page id of source page n of `doc`: s<n> for a Marp deck, p<n> for a PDF. */
export function slideIdOf(doc: NotesDoc, n: number): string {
  return `${slidePrefix(doc.deck.source)}${n}`;
}

/**
 * Target of Alt+PgDn / Alt+PgUp: the next / previous source page, skipping
 * blank pages. From a blank page, back goes to its own source page.
 */
export function sourceStep(doc: NotesDoc, pageId: string, dir: -1 | 1): string | null {
  const n = doc.ownerSlide(pageId);
  if (n == null) return null;
  const onBlank = slideNumber(pageId) === null;
  const target = dir < 0 && onBlank ? n : n + dir;
  return target >= 1 && target <= doc.deck.slides ? slideIdOf(doc, target) : null;
}
