import { expect, test, type Page } from '@playwright/test';

/**
 * Quality in the browser: an employee reports a nonconformance, the
 * Quality Manager records the decision, and a certificate appears on the
 * overview with its expiry.
 */

async function signIn(page: Page, email: string) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
}

const shots = process.env.QUALITY_SCREENSHOTS;

test('report an NCR, decide it, and keep a certificate', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'quality@shashat.local');

  await page.goto('/#/ncrs');
  await page.getByRole('button', { name: 'Report a nonconformance' }).click();
  await page.getByLabel('What is wrong').fill('Scratched front glass on controller');
  await page.getByLabel('Severity').selectOption('major');
  await page.getByRole('button', { name: 'Send to Quality' }).click();
  await expect(page.getByRole('heading', { name: /NCR-\d{2}-0001/ })).toBeVisible();

  await page.getByLabel('Root cause').fill('No protective film at packing');
  await page.getByLabel('Disposition').selectOption('rework');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.status-dispositioned')).toBeVisible();
  await expect(page.getByText('This NCR needs a CAPA before it can close.')).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/ncr.png`, fullPage: true });

  await page.goto('/#/certificates');
  await page.getByRole('button', { name: 'New certificate' }).click();
  await page.getByLabel('Title').fill('Quality management system');
  await page.getByLabel('Issued by').fill('Demo certification body');
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel('Expires on').fill(inDays(45));
  await page.getByLabel('Next surveillance audit').fill(inDays(30));
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: /CERT-0001 ISO 9001/ })).toBeVisible();

  await page.goto('/#/quality');
  await expect(page.getByText('Certificates and surveillance coming up')).toBeVisible();
  await expect(page.getByText('CERT-0001')).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/overview.png`, fullPage: true });
  await page.goto('/#/supplier-ratings');
  await expect(page.getByRole('heading', { name: 'Supplier evaluation' })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/suppliers.png`, fullPage: true });
});
