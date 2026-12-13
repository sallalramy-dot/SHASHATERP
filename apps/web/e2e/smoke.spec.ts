import { expect, test, type Page } from '@playwright/test';

/**
 * First browser tests: sign in, open the screens people use every day, and
 * create a record through the UI. They catch a screen that no longer loads,
 * an API call that fails, or a script error, before anyone else sees it.
 */

async function signIn(page: Page, email = 'admin@shashat.local') {
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
}

/** Record failed API calls and script errors while a test runs. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`script error: ${e.message}`));
  page.on('response', (r) => {
    if (r.url().includes('/api/') && r.status() >= 400)
      problems.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  return problems;
}

const SCREENS: [string, RegExp][] = [
  ['/home', /good (morning|afternoon|evening)|welcome|today/i],
  ['/customers', /customers/i],
  ['/pipeline', /pipeline/i],
  ['/quotations', /quotations/i],
  ['/sales-orders', /sales orders/i],
  ['/products', /products/i],
  ['/item-master', /item master settings/i],
  ['/suppliers', /suppliers/i],
  ['/purchase-requisitions', /requisitions/i],
  ['/purchase-orders', /purchase orders/i],
  ['/stock', /stock/i],
  ['/projects', /projects/i],
  ['/invoices', /invoices/i],
  ['/payments', /payments/i],
  ['/finance-reports', /reports|trial balance/i],
  ['/employees', /employees/i],
  ['/service-tickets', /tickets|service/i],
  ['/inbox', /inbox|approvals/i],
  ['/quality', /quality/i],
  ['/ncrs', /nonconformance/i],
  ['/capas', /corrective/i],
  ['/quality-documents', /controlled documents/i],
  ['/quality-audits', /audit programme/i],
  ['/certificates', /certificates/i],
  ['/supplier-ratings', /supplier evaluation/i],
  ['/quality-settings', /quality settings/i],
];

test('the main screens open without errors', async ({ page }) => {
  const problems = watch(page);
  await signIn(page);
  for (const [path, heading] of SCREENS) {
    await test.step(path, async () => {
      await page.goto(`/#${path}`);
      const main = page.locator('main');
      await expect(main).toBeVisible();
      await expect(main.getByText(heading).first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expect(page.locator('p.error:visible')).toHaveCount(0);
    });
  }
  expect(problems).toEqual([]);
});

test('a customer created on screen can be found again', async ({ page }) => {
  const problems = watch(page);
  await signIn(page);
  await page.goto('/#/customers');
  await page.getByRole('button', { name: 'New customer' }).click();
  const name = `Browser Test Trading ${Date.now()}`;
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').first().fill('info@browser-test.example');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();

  await page.goto('/#/customers');
  await expect(page.getByText(name)).toBeVisible();
  expect(problems).toEqual([]);
});

test('the command bar finds a screen with Ctrl+K', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/home');
  await page.keyboard.press('Control+k');
  const box = page
    .getByRole('dialog')
    .getByRole('textbox')
    .or(page.getByPlaceholder(/search|type/i));
  await box.first().fill('Purchase orders');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/purchase-orders/);
});
