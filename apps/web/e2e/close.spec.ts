import { expect, test } from '@playwright/test';
import { expectCounter, fileItem, openPdf, penStroke, penStrokes } from './helpers';

const recentItems = (page: import('@playwright/test').Page) => page.locator('.ink-recent-item');

test('Close file returns to the start screen, and another PDF can be opened', async ({ page }) => {
  await page.goto('/');
  await openPdf(page);

  await (await fileItem(page, 'close')).click();
  await expect(page.locator('.ink-empty')).toBeVisible();
  await expect(page.locator('.ink-stage')).toBeHidden();
  await expect(page.locator('.ann-bar')).toHaveCount(0);
  await expect(page.locator('body')).not.toHaveClass(/has-doc/);

  await openPdf(page);
  await expectCounter(page, '1 / 3');
});

test('Close file saves the notes first, and the recent files show the closed PDF', async ({ page }) => {
  await page.goto('/');
  await openPdf(page);
  await penStroke(page, [0.2, 0.3], [0.7, 0.6]);
  await expect(penStrokes(page)).toHaveCount(1);

  // Closed before the 2 s autosave: closing writes the notes itself.
  await (await fileItem(page, 'close')).click();
  await expect(page.locator('.ink-empty')).toBeVisible();
  await expect(recentItems(page)).toHaveCount(1);
  await expect(recentItems(page).locator('.ink-recent-details')).toContainText('notes on');

  await recentItems(page).locator('.ink-recent-open').click();
  await expectCounter(page, '1 / 3');
  await expect(penStrokes(page)).toHaveCount(1);
});

test('the annotate button keeps the pen icon while annotate mode is on (no close-like X)', async ({ page }) => {
  await page.goto('/');
  await openPdf(page);
  const toggle = page.locator('.ann-bar [data-id="toggle"]');
  await expect(toggle).toHaveClass(/is-active/); // a PDF opens in annotate mode
  await expect(toggle).toHaveAttribute('data-icon', 'annotate');
  await page.keyboard.press('a');
  await expect(toggle).not.toHaveClass(/is-active/);
  await expect(toggle).toHaveAttribute('data-icon', 'annotate');
});
