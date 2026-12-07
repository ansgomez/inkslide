import { describe, expect, it } from 'vitest';
import { NotesDoc } from '@inkslide/annotate';
import { deckFromPdf } from '@inkslide/annotate/io';
import { pageCounter, pdfPageNumber, slideIdOf, slideNumber, sourceStep } from '../src/counter';

const T = '\u2009'; // formatLabel uses thin spaces around the slash
const pdfDoc = (pages: number): NotesDoc =>
  new NotesDoc(deckFromPdf({ title: 't', pageSizes: Array.from({ length: pages }, () => [960, 540] as [number, number]) }));

describe('pageCounter', () => {
  it('shows page / total, blank pages as in pages.js', () => {
    const doc = pdfDoc(37);
    expect(pageCounter(doc, 'p3')).toBe(`3${T}/${T}37`);
    const b1 = doc.insertBlankPage('p3').pageId;
    const b2 = doc.insertBlankPage(b1).pageId;
    expect(pageCounter(doc, 'p3')).toBe(`3${T}/${T}37 · +2 blank`);
    expect(pageCounter(doc, b1)).toBe(`3${T}/${T}37 · blank 1/2`);
    expect(pageCounter(doc, b2)).toBe(`3${T}/${T}37 · blank 2/2`);
  });

  it('appends the fragment state of a deck slide', () => {
    const doc = new NotesDoc({ title: 'm', slides: 4, size: [1280, 720] });
    expect(pageCounter(doc, 's2', { at: 2, of: 3 })).toBe(`2${T}/${T}4 · 2/3`);
    expect(pageCounter(doc, 's2', { at: 0, of: 0 })).toBe(`2${T}/${T}4`);
  });

  it('has a placeholder without a document', () => {
    expect(pageCounter(null, null)).toBe('–\u2009/\u2009–');
  });
});

describe('page helpers', () => {
  it('parses PDF page ids', () => {
    expect(pdfPageNumber('p12')).toBe(12);
    expect(pdfPageNumber('b-x-1')).toBeNull();
    expect(pdfPageNumber('s3')).toBeNull();
  });

  it('parses slide and PDF page ids', () => {
    expect(slideNumber('s3')).toBe(3);
    expect(slideNumber('p3')).toBe(3);
    expect(slideNumber('b-x')).toBeNull();
    expect(slideNumber('s')).toBeNull();
  });

  it('makes the page id of slide n for the deck kind', () => {
    expect(slideIdOf(new NotesDoc({ title: 'm', slides: 4 }), 2)).toBe('s2');
    expect(slideIdOf(pdfDoc(3), 2)).toBe('p2');
  });

  it('steps Marp slides (Alt+PgUp/PgDn)', () => {
    const doc = new NotesDoc({ title: 'm', slides: 3 });
    const b = doc.insertBlankPage('s2').pageId;
    expect(sourceStep(doc, 's1', 1)).toBe('s2');
    expect(sourceStep(doc, b, -1)).toBe('s2');
    expect(sourceStep(doc, b, 1)).toBe('s3');
  });

  it('steps PDF pages, skipping blank pages (Alt+PgUp/PgDn)', () => {
    const doc = pdfDoc(3);
    const b = doc.insertBlankPage('p2').pageId;
    expect(sourceStep(doc, 'p2', 1)).toBe('p3');
    expect(sourceStep(doc, b, 1)).toBe('p3');
    expect(sourceStep(doc, b, -1)).toBe('p2');
    expect(sourceStep(doc, 'p2', -1)).toBe('p1');
    expect(sourceStep(doc, 'p1', -1)).toBeNull();
    expect(sourceStep(doc, 'p3', 1)).toBeNull();
  });
});
