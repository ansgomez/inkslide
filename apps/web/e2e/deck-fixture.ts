import type { Page } from '@playwright/test';

/** Response CSP for Marp deck documents. */
export const DECK_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts";

/** Serve `html` at a same-origin path with the deck CSP; returns the URL. */
export async function serveDeck(page: Page, html: string, path = '/__deck/t1/index.html'): Promise<string> {
  await page.route(`**${path}`, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': DECK_CSP },
      body: html,
    }));
  return new URL(path, page.url()).href;
}
