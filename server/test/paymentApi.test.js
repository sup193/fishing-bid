import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createAuctionDatabase } from '../test-support/auctionTestData.js';

let tempDir;
let databasePath;
let serverHandle;
let baseUrl;

async function api(pathname, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}/api${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

async function login(email) {
  const { response, data } = await api('/auth/login', {
    method: 'POST',
    body: { email, password: 'auction-test-password' }
  });
  assert.equal(response.status, 200);
  return data.token;
}

async function createUpiPayment(token, body) {
  const result = await api('/payments/upi/orders', { token, method: 'POST', body });
  assert.ok([200, 201].includes(result.response.status), JSON.stringify(result.data));
  return result.data;
}

function readDatabase() {
  return JSON.parse(fs.readFileSync(databasePath, 'utf8'));
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemarket-upi-payment-api-'));
  databasePath = path.join(tempDir, 'local-db.json');
  process.env.NODE_ENV = 'test';
  process.env.TIDEMARKET_DATABASE = 'local';
  process.env.TIDEMARKET_LOCAL_DB_PATH = databasePath;
  process.env.JWT_SECRET = 'test-only-upi-payment-jwt-secret';
  process.env.ADMIN_EMAIL = 'admin@auction.test';
  process.env.ADMIN_PASSWORD = 'auction-test-password';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  await createAuctionDatabase(databasePath);

  const database = readDatabase();
  database.listings['upi-fixed'] = {
    ...database.listings['fixed-listing'],
    quantity: 3,
    salePrice: 500,
    status: 'available'
  };
  database.listings['upi-second'] = {
    ...database.listings['fixed-listing'],
    quantity: 4,
    salePrice: 400,
    status: 'available'
  };
  database.users['admin-1'] = {
    ...database.users['buyer-1'],
    name: 'Test Admin',
    email: 'admin@auction.test',
    role: 'admin'
  };
  const paidAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  for (const fixture of [
    { id: 'refund-upi-order', number: 'TM-REFUND-UPI', amount: 2400, status: 'processing', paymentId: 'refund-payment-upi' },
    { id: 'refund-delivered-order', number: 'TM-REFUND-DELIVERED', amount: 1800, status: 'delivered', paymentId: 'refund-payment-delivered' }
  ]) {
    const listingId = `listing-${fixture.id}`;
    database.listings[listingId] = { ...database.listings['fixed-listing'], status: 'sold' };
    database.orders[fixture.id] = {
      orderNumber: fixture.number,
      listing: listingId,
      buyer: 'buyer-1',
      fisherman: 'fisherman-1',
      quantity: 3,
      amount: fixture.amount,
      paymentStatus: 'paid',
      orderStatus: fixture.status,
      purchaseType: 'buyout',
      gateway: 'upi',
      paymentMethod: 'upi_qr',
      createdAt: paidAt,
      paidAt
    };
    database.payments[fixture.paymentId] = {
      order: fixture.id,
      orderNumber: fixture.number,
      buyer: 'buyer-1',
      fisherman: 'fisherman-1',
      listing: listingId,
      amount: fixture.amount,
      currency: 'INR',
      gateway: 'upi',
      paymentMethod: 'upi_qr',
      status: 'paid',
      paidAt,
      verifiedAt: paidAt
    };
  }
  fs.writeFileSync(databasePath, JSON.stringify(database, null, 2));

  const { startServer } = await import('../src/index.js');
  serverHandle = await startServer({ port: 0, sweepIntervalMs: 60_000 });
  baseUrl = `http://127.0.0.1:${serverHandle.server.address().port}`;
});

after(async () => {
  await serverHandle?.close();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('UPI checkout uses server-calculated fixed-price amount and reuses the same pending attempt', async () => {
  const token = await login('buyer-1@auction.test');
  const payment = await createUpiPayment(token, { listingId: 'upi-fixed', amount: 0.01 });
  assert.equal(payment.amount, 1500);
  assert.equal(payment.upiRecipientId, 'itssupriyak1@okaxis');
  const uri = new URL(payment.paymentUri.replace('upi://pay?', 'https://upi.invalid/?'));
  assert.equal(uri.searchParams.get('pa'), 'itssupriyak1@okaxis');
  assert.equal(uri.searchParams.get('am'), '1500.00');
  assert.equal(uri.searchParams.get('cu'), 'INR');
  assert.equal(uri.searchParams.get('tn'), payment.orderNumber);
  assert.equal(uri.searchParams.get('tr'), payment.upiPaymentReference);
  assert.equal(payment.status, 'pending');

  const duplicate = await api('/payments/upi/orders', {
    token,
    method: 'POST',
    body: { listingId: 'upi-fixed' }
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.data.transactionId, payment.transactionId);
  assert.equal(readDatabase().payments[payment.transactionId].gateway, 'upi');
});

test('UPI checkout supports the completed auction winner and exact winning amount', async () => {
  const token = await login('buyer-1@auction.test');
  const payment = await createUpiPayment(token, { auctionId: 'auction-settled', amount: 1 });
  assert.equal(payment.amount, 8400);
  const uri = new URL(payment.paymentUri.replace('upi://pay?', 'https://upi.invalid/?'));
  assert.equal(uri.searchParams.get('am'), '8400.00');
  assert.equal(uri.searchParams.get('tr'), payment.upiPaymentReference);
});

test('UPI references remain unpaid until admin verification; duplicate UTRs and wrong owners are rejected', async () => {
  const buyerToken = await login('buyer-1@auction.test');
  const otherBuyerToken = await login('buyer-2@auction.test');
  const adminToken = await login('admin@auction.test');
  const first = await createUpiPayment(buyerToken, { listingId: 'upi-fixed' });
  const second = await createUpiPayment(otherBuyerToken, { listingId: 'upi-second' });

  const wrongOwner = await api('/payments/upi/submit-reference', {
    token: otherBuyerToken,
    method: 'POST',
    body: { transactionId: first.transactionId, utr: 'UPI12345678' }
  });
  assert.equal(wrongOwner.response.status, 404);

  const invalidUtr = await api('/payments/upi/submit-reference', {
    token: buyerToken,
    method: 'POST',
    body: { transactionId: first.transactionId, utr: '123' }
  });
  assert.equal(invalidUtr.response.status, 400);

  const submitted = await api('/payments/upi/submit-reference', {
    token: buyerToken,
    method: 'POST',
    body: { transactionId: first.transactionId, utr: 'UPI12345678' }
  });
  assert.equal(submitted.response.status, 202);
  assert.equal(submitted.data.status, 'pending_verification');

  const duplicateUtr = await api('/payments/upi/submit-reference', {
    token: otherBuyerToken,
    method: 'POST',
    body: { transactionId: second.transactionId, utr: 'upi12345678' }
  });
  assert.equal(duplicateUtr.response.status, 409);

  let database = readDatabase();
  const orderId = database.payments[first.transactionId].order;
  assert.equal(database.payments[first.transactionId].status, 'pending_verification');
  assert.equal(database.orders[orderId].paymentStatus, 'pending');
  assert.notEqual(database.orders[orderId].orderStatus, 'processing');

  const queue = await api('/admin/payments/pending', { token: adminToken });
  assert.equal(queue.response.status, 200);
  assert.ok(queue.data.some(item => item.id === first.transactionId));
  const buyerApproval = await api(`/admin/payments/${first.transactionId}/verify`, {
    token: buyerToken,
    method: 'PATCH'
  });
  assert.equal(buyerApproval.response.status, 403);

  const approved = await api(`/admin/payments/${first.transactionId}/verify`, {
    token: adminToken,
    method: 'PATCH'
  });
  assert.equal(approved.response.status, 200);
  const duplicateApproval = await api(`/admin/payments/${first.transactionId}/verify`, {
    token: adminToken,
    method: 'PATCH'
  });
  assert.equal(duplicateApproval.response.status, 409);

  database = readDatabase();
  assert.equal(database.payments[first.transactionId].status, 'paid');
  assert.equal(database.payments[first.transactionId].verificationStatus, 'verified');
  assert.equal(database.payments[first.transactionId].verifiedBy, 'admin-1');
  assert.equal(database.orders[orderId].paymentStatus, 'paid');
  assert.equal(database.orders[orderId].transactionRef, 'UPI12345678');
  assert.equal(database.listings['upi-fixed'].status, 'sold');

  const rejectedReference = await api('/payments/upi/submit-reference', {
    token: otherBuyerToken,
    method: 'POST',
    body: { transactionId: second.transactionId, utr: 'UPI87654321' }
  });
  assert.equal(rejectedReference.response.status, 202);
  const rejected = await api(`/admin/payments/${second.transactionId}/reject`, {
    token: adminToken,
    method: 'PATCH',
    body: { reason: 'Receipt did not confirm the payment' }
  });
  assert.equal(rejected.response.status, 200);
  database = readDatabase();
  assert.equal(database.payments[second.transactionId].status, 'rejected');
  assert.equal(database.orders[database.payments[second.transactionId].order].paymentStatus, 'failed');
});

test('admin can record a completed manual UPI refund only once', async () => {
  const adminToken = await login('admin@auction.test');
  const buyerToken = await login('buyer-1@auction.test');
  const denied = await api('/admin/refunds/refund-payment-upi', {
    token: buyerToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456' }
  });
  assert.equal(denied.response.status, 403);

  const delivered = await api('/admin/refunds/refund-payment-delivered', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456' }
  });
  assert.equal(delivered.response.status, 409);

  const missingReference = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(missingReference.response.status, 400);

  const refunded = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456', reason: 'Order cancelled before delivery' }
  });
  assert.equal(refunded.response.status, 200);
  assert.equal(refunded.data.refund.status, 'refunded');
  assert.equal(refunded.data.refund.reference, 'UPIREFUND123456');

  const duplicate = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456' }
  });
  assert.equal(duplicate.response.status, 409);

  const database = readDatabase();
  assert.equal(database.orders['refund-upi-order'].paymentStatus, 'refunded');
  assert.equal(database.orders['refund-upi-order'].orderStatus, 'cancelled');
  assert.equal(database.payments['refund-payment-upi'].status, 'refunded');

  const revenue = await api('/admin/revenue', { token: adminToken });
  assert.equal(revenue.response.status, 200);
  assert.equal(revenue.data.summary.netRevenue,
    Number((revenue.data.summary.grossPaid - revenue.data.summary.refunded).toFixed(2)));
  assert.ok(revenue.data.byGateway.every(item => item.gateway === 'upi'));
});


test('legacy Razorpay checkout and webhook endpoints are no longer exposed', async () => {
  const buyerToken = await login('buyer-1@auction.test');
  for (const [pathname, method, body] of [
    ['/payments/razorpay/orders', 'POST', {}],
    ['/payments/razorpay/verify', 'POST', {}],
    ['/payments/razorpay/failure', 'POST', {}],
    ['/payments/razorpay/webhook', 'POST', {}]
  ]) {
    const result = await api(pathname, { token: buyerToken, method, body });
    assert.equal(result.response.status, 404, `${method} ${pathname} should be removed`);
  }
});
