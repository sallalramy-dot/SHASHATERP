import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The customer documents on screen: email an approved quotation from its
 * page, then acknowledge the order. The data is prepared through the API as
 * the demo users (sales engineer, estimator, Sales Manager, approvers); the
 * clicks are the sales engineer's.
 */

async function login(request: APIRequestContext, email: string) {
  const res = await request.post('/api/v1/auth/dev-login', { data: { email } });
  expect(res.ok()).toBeTruthy();
  const { accessToken } = await res.json();
  const me = await (
    await request.get('/api/v1/auth/me', { headers: { authorization: `Bearer ${accessToken}` } })
  ).json();
  const companyId = me.companies[0].id;
  const headers = { authorization: `Bearer ${accessToken}`, 'x-company-id': companyId };
  const call = async (method: 'get' | 'post' | 'put', path: string, data?: object) => {
    const r = await request[method](`/api/v1${path}`, { headers, data });
    if (!r.ok())
      throw new Error(`${method.toUpperCase()} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return {
    get: (p: string) => call('get', p),
    post: (p: string, d: object = {}) => call('post', p, d),
  };
}

async function signIn(page: Page, email: string) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
}

test('email a quotation and acknowledge the order from their pages', async ({ page, request }) => {
  const sales = await login(request, 'sales@shashat.local');
  const est = await login(request, 'estimator@shashat.local');
  const stamp = Date.now();
  const customer = await sales.post('/customers', { name: `Lobby Screens ${stamp} LLC` });
  const contact = await sales.post(`/customers/${customer.id}/contacts`, {
    name: 'Rana Aziz',
    email: `rana.${stamp}@lobby.example`,
    isPrimary: true,
  });
  const q = await est.post('/quotations', {
    customerId: customer.id,
    contactId: contact.id,
    projectName: 'Lobby screen',
    options: [
      {
        name: 'Option 1',
        sections: [
          {
            title: 'LED screen',
            lines: [
              {
                model: 'LED-P2.5',
                description: 'Indoor LED cabinet',
                quantity: '2',
                unitCost: '1000',
                costCurrency: 'AED',
                marginPct: '50',
              },
            ],
          },
        ],
      },
    ],
  });
  // Bid/no-bid (gate G1): the Sales Manager decides before the quote goes for approval.
  const manager = await login(request, 'manager@shashat.local');
  await manager.post(`/tenders/${q.deal.id}/bid-decision`, {
    decision: 'bid',
    reason: 'Repeat customer, budget confirmed',
  });
  await est.post(`/quotations/${q.id}/submit`);
  for (let round = 0; round < 4; round++)
    for (const who of ['manager@shashat.local', 'ops@shashat.local', 'ceo@shashat.local']) {
      const api = await login(request, who);
      const inbox: { id: string; document_id: string }[] = await api.get('/approvals/inbox');
      const req = inbox.find((r) => r.document_id === q.id);
      if (req) await api.post(`/approvals/requests/${req.id}/approve`);
    }
  expect((await sales.get(`/quotations/${q.id}`)).status).toBe('approved');

  // Email the quotation from its page.
  await signIn(page, 'sales@shashat.local');
  await page.goto(`/#/quotations/${q.id}`);
  await page.getByRole('button', { name: 'Email to customer' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('To')).toHaveValue(`rana.${stamp}@lobby.example`);
  await expect(dialog).toContainText('Dear Rana Aziz');
  await dialog.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(`Email sent to rana.${stamp}@lobby.example`)).toBeVisible();
  await expect(page.locator('.status').first()).toHaveText('Sent');

  // The customer's PO arrives: the Sales Manager reviews it and converts (G3),
  // then the order is acknowledged from its page.
  const full = await sales.get(`/quotations/${q.id}`);
  const so = await manager.post(`/quotations/${q.id}/convert`, {
    optionId: full.options[0].id,
    customerPoNumber: `PO-${stamp}`,
    // Order review (G3): the PO matches the quote on every point.
    review: ['quantities', 'payment_terms', 'delivery_date', 'penalties', 'retention'].map(
      (key) => ({ key, matches: true }),
    ),
  });
  await page.goto(`/#/sales-orders/${so.id}`);
  await expect(page.getByText('Not yet sent to the customer')).toBeVisible();
  const pdf = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Order acknowledgement' }).click();
  await (await pdf).close();
  await page.getByRole('button', { name: 'Email OA to customer' }).click();
  await expect(page.getByRole('dialog').getByLabel('Subject')).toHaveValue(
    `Order Acknowledgement ${so.number} – your PO PO-${stamp}`,
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('button', { name: 'Email OA again' })).toBeVisible();
  await expect(page.getByText('Not yet sent to the customer')).toHaveCount(0);
});
