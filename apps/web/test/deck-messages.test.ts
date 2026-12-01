import { describe, expect, it } from 'vitest';
import { DECK_TAG, parseDeckMessage } from '../src/deck/messages';

const ready = (o: Record<string, unknown> = {}) => ({
  tag: DECK_TAG, type: 'ready', slides: 4, size: [1280, 720], title: 'T', fragments: [0, 3, 0, 0], ...o,
});

describe('parseDeckMessage', () => {
  it('accepts ready and drops unknown fields', () => {
    expect(parseDeckMessage(ready({ x: 1 }))).toEqual(ready());
  });
  it('accepts at', () => {
    expect(parseDeckMessage({ tag: DECK_TAG, type: 'at', slide: 2, fragment: 0, x: 1 }))
      .toEqual({ tag: DECK_TAG, type: 'at', slide: 2, fragment: 0 });
  });
  it('rejects bad envelopes', () => {
    for (const v of [null, 5, 'x', [], { type: 'at' }, ready({ tag: 'nope' }), ready({ type: 'zzz' })])
      expect(parseDeckMessage(v)).toBeNull();
  });
  it('rejects bad ready fields', () => {
    for (const o of [
      { slides: 0 }, { slides: 1.5 }, { slides: 2001 },
      { size: [0, 720] }, { size: [1280] }, { size: [1280, 720, 1] }, { size: [NaN, 5] },
      { size: [10001, 5] }, { size: ['a', 5] },
      { fragments: [0, 1] }, { fragments: [0, -1, 0, 0] }, { fragments: [0, 1.5, 0, 0] },
      { fragments: 'x' }, { title: 5 },
    ]) expect(parseDeckMessage(ready(o))).toBeNull();
  });
  it('rejects bad at fields', () => {
    for (const o of [{ slide: 0 }, { fragment: -1 }, { slide: 1.5 }, { fragment: 'a' }])
      expect(parseDeckMessage({ tag: DECK_TAG, type: 'at', slide: 1, fragment: 0, ...o })).toBeNull();
  });
  it('truncates long titles', () => {
    const m = parseDeckMessage(ready({ title: 'a'.repeat(900) }));
    expect(m && m.type === 'ready' && m.title.length).toBe(500);
  });
  it('never throws', () => {
    const evil = { get tag(): string { throw new Error('x'); } };
    expect(parseDeckMessage(evil)).toBeNull();
  });
});
