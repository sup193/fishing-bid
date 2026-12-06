import { expect, test } from '@playwright/test';

async function openRazorpayCheckout(page, { orderDelayMs = 0, startPayment = true } = {}) {
  let orderCalls = 0;
  await page.route('https://checkout.razorpay.com/v1/checkout.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: `window.Razorpay = class {
      constructor(options) { this.options = options; this.handlers = {}; window.__razorpayCheckout = this; }
      on(event, handler) { this.handlers[event] = handler; }
      open() { window.__razorpayOpened = true; }
    };`
  }));
  await page.route('**/api/payments/razorpay/orders', async route => {
    orderCalls += 1;
    if (orderDelayMs) await new Promise(resolve => setTimeout(resolve, orderDelayMs));
    await route.fulfill({
      status: 201,
      json: {
        keyId: 'rzp_test_fixture',
        gatewayOrderId: `order_test_browser_${orderCalls}`,
        transactionId: `payment_test_browser_${orderCalls}`,
        orderNumber: 'TM-E2E-RAZORPAY',
        amount: 1_500_000,
        currency: 'INR'
      }
    });
  });

  await page.goto('/login');
  const login = page.locator('.auth-modal');
  await login.locator('input[name="email"]').fill('buyer-1@auction.test');
  await login.locator('input[name="password"]').fill('auction-test-password');
  await login.getByRole('button', { name: 'Log in' }).click();
  await page.locator('.buyer-dashboard-nav').getByRole('link', { name: 'Auctions' }).click();
  const prawns = page.locator('.market-listing-section[aria-labelledby="fresh-catch-title"] .market-product-card')
    .filter({ hasText: 'Prawns' });
  await expect(prawns).toBeVisible();
  await prawns.getByRole('button', { name: 'Buy now' }).click();
  const details = page.locator('.auction-detail-content').filter({
    has: page.getByRole('button', { name: /Buy now ·/ })
  });
  await details.getByRole('button', { name: /Buy now ·/ }).click();
  const checkout = page.locator('.modal-backdrop .modal').last();
  await checkout.locator('textarea[name="address"]').fill('Test pickup, Udupi');
  if (startPayment) {
    await checkout.getByRole('button', { name: 'Pay securely with Razorpay' }).click();
    await expect.poll(() => page.evaluate(() => window.__razorpayOpened)).toBe(true);
  }
  return { checkout, orderCalls: () => orderCalls };
}

test('a confirmed Checkout failure is shown and the buyer can retry', async ({ page }) => {
  let failureRequest;
  await page.route('**/api/payments/razorpay/failure', async route => {
    failureRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      json: {
        transactionId: failureRequest.transactionId,
        orderNumber: 'TM-E2E-RAZORPAY',
        amount: 15_000,
        currency: 'INR',
        gateway: 'razorpay',
        status: 'failed'
      }
    });
  });
  const { checkout, orderCalls } = await openRazorpayCheckout(page);
  await page.evaluate(async () => window.__razorpayCheckout.handlers['payment.failed']({
    error: { metadata: { payment_id: 'pay_failed_browser', order_id: 'order_test_browser_1' } }
  }));
  await expect(checkout.getByRole('alert')).toContainText('Razorpay reported that this payment failed');
  await expect(checkout.getByRole('status')).toContainText('previous Razorpay attempt failed');
  expect(failureRequest).toEqual({
    transactionId: 'payment_test_browser_1',
    razorpay_order_id: 'order_test_browser_1',
    razorpay_payment_id: 'pay_failed_browser'
  });

  await checkout.getByRole('button', { name: 'Pay securely with Razorpay' }).click();
  await expect.poll(() => page.evaluate(() => window.__razorpayCheckout.options.order_id))
    .toBe('order_test_browser_2');
  expect(orderCalls()).toBe(2);
});

test('dismissing Checkout leaves the payment pending and does not report success', async ({ page }) => {
  let verifyCalls = 0;
  await page.route('**/api/payments/razorpay/verify', async route => {
    verifyCalls += 1;
    await route.fulfill({ status: 200, json: { status: 'paid' } });
  });
  const { checkout, orderCalls } = await openRazorpayCheckout(page);
  await page.evaluate(() => window.__razorpayCheckout.options.modal.ondismiss());
  await expect(checkout.getByRole('alert')).toContainText('Checkout was closed');
  await expect(checkout.getByRole('status')).toContainText('is pending');
  await expect(checkout.getByRole('heading', { name: 'Payment confirmed' })).toHaveCount(0);
  expect(verifyCalls).toBe(0);
  expect(orderCalls()).toBe(1);
});

test('a rejected payment verification falls back to status and never displays false success', async ({ page }) => {
  let verificationRequest;
  let statusCalls = 0;
  await page.route('**/api/payments/razorpay/verify', async route => {
    verificationRequest = route.request().postDataJSON();
    await route.fulfill({ status: 400, json: { message: 'Payment signature could not be verified' } });
  });
  await page.route('**/api/payments/payment_test_browser_1/status', async route => {
    statusCalls += 1;
    await route.fulfill({
      status: 200,
      json: {
        transactionId: 'payment_test_browser_1',
        orderNumber: 'TM-E2E-RAZORPAY',
        amount: 15_000,
        currency: 'INR',
        gateway: 'razorpay',
        status: 'pending'
      }
    });
  });
  const { checkout } = await openRazorpayCheckout(page);
  await page.evaluate(async () => window.__razorpayCheckout.options.handler({
    razorpay_order_id: 'order_test_browser_1',
    razorpay_payment_id: 'pay_invalid_browser',
    razorpay_signature: 'invalid'
  }));
  await expect(checkout.getByRole('alert')).toContainText('Payment has not been confirmed yet');
  await expect(checkout.getByRole('heading', { name: 'Payment confirmed' })).toHaveCount(0);
  expect(verificationRequest).toEqual({
    transactionId: 'payment_test_browser_1',
    razorpay_order_id: 'order_test_browser_1',
    razorpay_payment_id: 'pay_invalid_browser',
    razorpay_signature: 'invalid'
  });
  expect(statusCalls).toBe(1);
});

test('missing Razorpay server keys produce an actionable checkout message', async ({ page }) => {
  const { checkout } = await openRazorpayCheckout(page, { startPayment: false });
  await page.route('**/api/payments/razorpay/orders', route => route.fulfill({
    status: 503,
    json: { message: 'Razorpay credentials are not configured for this environment' }
  }));
  await checkout.getByRole('button', { name: 'Pay securely with Razorpay' }).click();
  await expect(checkout.getByRole('alert'))
    .toContainText('Add Razorpay Test Mode keys to the server environment and restart the API');
  await expect(checkout.getByRole('alert')).toContainText('No payment was started');
});

test('repeated Pay Now submissions create only one payment attempt', async ({ page }) => {
  const { orderCalls } = await openRazorpayCheckout(page, { orderDelayMs: 200, startPayment: false });
  await page.evaluate(() => {
    const form = document.querySelector('.modal-backdrop .modal form');
    const button = form.querySelector('button[value="razorpay"]');
    const submit = () => form.dispatchEvent(new SubmitEvent('submit', {
      bubbles: true,
      cancelable: true,
      submitter: button
    }));
    submit();
    submit();
  });
  await expect.poll(() => page.evaluate(() => window.__razorpayOpened)).toBe(true);
  expect(orderCalls()).toBe(1);
});
