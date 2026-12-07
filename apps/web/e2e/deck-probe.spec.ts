import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveDeck } from './deck-fixture';

const deckHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'deck.html'), 'utf8');

test('bespoke runs in an opaque sandboxed frame', async ({ page }) => {
  const errors: string[] = [];
  // Benign, known noise: a superseded View Transition (fade) rejects as skipped/aborted,
  // and the sandbox denies Fullscreen / ScreenWakeLock (WebKit reports these as page errors).
  const benign = /Transition was skipped|Skipping view transition|Permission policy '(Fullscreen|ScreenWakeLock)'/;
  page.on('pageerror', (e) => { if (!benign.test(e.message)) errors.push(e.message); });
  await page.goto('./');
  const url = await serveDeck(page, deckHtml);
  await page.evaluate((src) => {
    const f = document.createElement('iframe');
    f.id = 'deck';
    f.setAttribute('sandbox', 'allow-scripts');
    f.style.cssText = 'width:640px;height:360px';
    f.src = src;
    document.body.appendChild(f);
  }, url);
  const frame = page.frameLocator('#deck');
  const active = frame.locator('svg[data-marpit-svg].bespoke-marp-active');
  await expect(active).toHaveCount(1);
  await expect(frame.locator('svg[data-marpit-svg]').first()).toHaveClass(/bespoke-marp-active/);
  await frame.locator('body').evaluate(() => { location.hash = '#3'; });
  await expect(frame.locator('svg[data-marpit-svg]').nth(2)).toHaveClass(/bespoke-marp-active/);
  await expect(active).toHaveCount(1);
  // The premise: the frame is opaque-origin and the deck CSP is enforced.
  const storage = await frame.locator('body').evaluate(() => {
    try { localStorage.length; return 'ok'; } catch (e) { return (e as Error).name; }
  });
  expect(storage).toBe('SecurityError');
  const fetched = await frame.locator('body').evaluate(() => fetch('/').then(() => 'resolved', () => 'rejected'));
  expect(fetched).toBe('rejected');
  expect(errors).toEqual([]);
});
