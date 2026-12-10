import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import './resetFixtures.js';
import { e2eApiUrl, e2eWebUrl } from './urls.js';

test('practice listings show details but cannot be purchased', async ({ page }) => {
  await page.route('**/api/listings*', route => route.fulfill({
    status: 200,
    json: [{
      id: 'practice-listing',
      fishType: 'Practice Tuna',
      quality: 'Premium',
      quantity: 20,
      location: 'Test Port',
      expectedPrice: 500,
      salePrice: 500,
      saleMode: 'sale',
      status: 'available',
      demo: true,
      fisherman: { name: 'Practice Fisherman' }
    }, {
      id: 'practice-auction',
      fishType: 'Practice Mackerel',
      quality: 'Good',
      quantity: 12,
      location: 'Test Port',
      expectedPrice: 500,
      salePrice: 500,
      saleMode: 'bid',
      status: 'auction',
      demo: true,
      fisherman: { name: 'Practice Fisherman' },
      auction: {
        id: 'practice-auction',
        startPrice: 500,
        currentPrice: 500,
        status: 'active',
        endTime: new Date(Date.now() + 60 * 60_000).toISOString(),
        minimumIncrement: 50
      }
    }]
  }));

  await page.goto('/auctions');
  const practiceCard = page.locator('.market-product-card').filter({ hasText: 'Practice Tuna' });
  await expect(practiceCard.getByText('Practice listing')).toBeVisible();
  await expect(practiceCard.getByRole('button', { name: 'Practice only' })).toBeDisabled();
  await practiceCard.getByRole('button', { name: 'View details' }).click();
  const details = page.locator('.auction-detail-content');
  await expect(details.getByRole('note')).toContainText('practice listing');
  await expect(details.getByRole('button', { name: /Buy now ·/ })).toHaveCount(0);
  await page.getByRole('button', { name: /Back to auctions/ }).click();

  const practiceAuction = page.locator('.market-product-card').filter({ hasText: 'Practice Mackerel' });
  await expect(practiceAuction.getByRole('button', { name: 'Practice only' })).toBeDisabled();
  await practiceAuction.getByRole('button', { name: 'View details' }).click();
  await expect(details.getByRole('note')).toContainText('practice auction');
  await expect(details.getByRole('button', { name: 'Place bid' })).toHaveCount(0);
  await expect(details.locator('#manual-bid-amount')).toHaveCount(0);
});

test('buyer pays by dynamic UPI QR and order stays unpaid until admin verification', async ({ page, browser }) => {
  await page.goto('/login');
  const login = page.locator('.auth-modal');
  await expect(login).toBeVisible();
  await login.locator('input[name="email"]').fill('buyer-1@auction.test');
  await login.locator('input[name="password"]').fill('auction-test-password');
  await login.getByRole('button', { name: 'Log in' }).click();
  await page.locator('.buyer-dashboard-nav').getByRole('link', { name: 'Auctions' }).click();

  const prawns = page.locator('.market-listing-section[aria-labelledby="fresh-catch-title"] .market-product-card').filter({ hasText: 'Prawns' });
  await expect(prawns).toBeVisible();
  await prawns.getByRole('button', { name: 'Buy now' }).click();
  const checkout = page.locator('.modal-backdrop .modal').last();
  await expect(checkout).toBeVisible();
  await expect(page).toHaveURL(/\/auctions$/);
  await expect(page.locator('.auction-detail-content')).toHaveCount(0);
  await checkout.locator('textarea[name="address"]').fill('Test pickup, Udupi');
  const createAttemptResponse = page.waitForResponse(response =>
    response.url().endsWith('/api/payments/upi/orders') && response.request().method() === 'POST'
  );
  await checkout.getByRole('button', { name: 'Continue with UPI QR' }).click();
  const createAttempt = await createAttemptResponse;
  expect(createAttempt.status()).toBe(201);
  const payment = await createAttempt.json();
  expect(payment.amount).toBe(15000);
  expect(payment.upiRecipientId).toBe('itssupriyak1@okaxis');
  const paymentUri = new URL(payment.paymentUri.replace('upi://pay?', 'https://upi.invalid/?'));
  expect(paymentUri.searchParams.get('pa')).toBe('itssupriyak1@okaxis');
  expect(paymentUri.searchParams.get('am')).toBe('15000.00');
  expect(paymentUri.searchParams.get('cu')).toBe('INR');
  expect(paymentUri.searchParams.get('tn')).toBe(payment.orderNumber);
  expect(paymentUri.searchParams.get('tr')).toBe(payment.upiPaymentReference);
  await expect(checkout.getByRole('heading', { name: 'Pay by UPI QR' })).toBeVisible();
  await expect(checkout.locator('.upi-payment-summary strong')).toHaveText('₹15,000.00');
  await expect(checkout.getByText('itssupriyak1@okaxis')).toBeVisible();
  await expect(checkout.locator('.upi-qr-code svg')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(checkout.locator('.upi-qr-layout')).toBeVisible();
  const layoutColumns = await checkout.locator('.upi-qr-layout').evaluate(element => getComputedStyle(element).gridTemplateColumns);
  expect(layoutColumns.split(' ').length).toBe(1);
  const accessibility = await new AxeBuilder({ page })
    .include('.upi-checkout-modal')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(accessibility.violations).toEqual([]);

  await checkout.getByLabel('UPI UTR / reference number').fill('UPI12345678');
  const submitResponse = page.waitForResponse(response =>
    response.url().endsWith('/api/payments/upi/submit-reference') && response.request().method() === 'POST'
  );
  await checkout.getByRole('button', { name: 'Submit payment reference' }).click();
  expect((await submitResponse).status()).toBe(202);
  await expect(checkout.getByRole('status')).toContainText('order remains unpaid');
  const token = await page.evaluate(() => localStorage.getItem('tide_token'));
  const headers = { Authorization: `Bearer ${token}` };
  const pendingOrders = await page.context().request.get(`${e2eApiUrl}/orders`, { headers });
  const pendingOrder = (await pendingOrders.json()).find(order => order.orderNumber === payment.orderNumber);
  expect(pendingOrder.paymentStatus).toBe('pending');
  expect(pendingOrder.orderStatus).not.toBe('processing');
  const pendingStatus = await page.context().request.get(`${e2eApiUrl}/payments/upi/${payment.transactionId}/status`, { headers });
  expect((await pendingStatus.json()).status).toBe('pending_verification');

  const adminContext = await browser.newContext({ baseURL: e2eWebUrl });
  const adminPage = await adminContext.newPage();
  await adminPage.goto('/login');
  const adminLoginForm = adminPage.locator('.auth-modal');
  await adminLoginForm.locator('input[name="email"]').fill('admin@auction.test');
  await adminLoginForm.locator('input[name="password"]').fill('auction-test-password');
  await adminLoginForm.getByRole('button', { name: 'Log in' }).click();
  await expect(adminPage.getByRole('heading', { name: 'Welcome, Admin.' })).toBeVisible();
  await adminPage.goto('/admin/transactions');
  const reviewLine = adminPage.locator('.upi-review-line').filter({ hasText: payment.orderNumber });
  await expect(reviewLine).toContainText('UPI12345678');
  adminPage.once('dialog', dialog => dialog.accept());
  await reviewLine.getByRole('button', { name: 'Verify' }).click();
  await expect(adminPage.getByText('No UPI payments awaiting verification.')).toBeVisible();
  await adminContext.close();

  await expect(checkout.getByRole('status')).toContainText('Payment verified', { timeout: 15_000 });
  const paidOrders = await page.context().request.get(`${e2eApiUrl}/orders`, { headers });
  const paidOrder = (await paidOrders.json()).find(order => order.orderNumber === payment.orderNumber);
  expect(paidOrder.paymentStatus).toBe('paid');
  expect(paidOrder.orderStatus).toBe('processing');
  const transactions = await page.context().request.get(`${e2eApiUrl}/transactions`, { headers });
  expect((await transactions.json()).some(item => item.id === payment.transactionId && item.status === 'paid' && item.upiUtr === 'UPI12345678')).toBe(true);
});
