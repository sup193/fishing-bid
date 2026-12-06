import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nock from 'nock';
import { after, before, test } from 'node:test';
import { createAuctionDatabase } from '../test-support/auctionTestData.js';

const gatewayBase = 'https://api.razorpay.com/v1';
const gatewayOrigin = new URL(gatewayBase).origin;
const paymentSecret = 'test-only-razorpay-secret';
const webhookSecret = 'test-only-webhook-secret';
const gatewayOrders = new Map();
const razorpayOrderRequests = [];
let tempDir;
let databasePath;
let serverHandle;
let baseUrl;

async function api(pathname, { token, method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}/api${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { response, data: await response.json() };
}

async function login(email) {
  const { response, data } = await api('/auth/login', {
    method: 'POST',
    body: { email, password: 'auction-test-password' }
  });
  assert.equal(response.status, 200);
  return data.token;
}

function razorpaySignature(orderId, paymentId) {
  return createHmac('sha256', paymentSecret).update(`${orderId}|${paymentId}`).digest('hex');
}

function webhookSignature(payload) {
  return createHmac('sha256', webhookSecret).update(payload).digest('hex');
}

async function createPayment(token, listingId, expectedAmount = 1_500_000, extra = {}) {
  const { response, data } = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { listingId, ...extra }
  });
  assert.equal(response.status, 201);
  assert.equal(data.amount, expectedAmount);
  return data;
}

function configureGatewayPayment(paymentId, orderId, overrides = {}) {
  const payment = {
    id: paymentId,
    order_id: orderId,
    amount: gatewayOrders.get(orderId),
    currency: 'INR',
    status: 'captured',
    method: 'card',
    created_at: 1_800_000_000,
    ...overrides
  };
  nock(gatewayOrigin)
    .get(`/v1/payments/${encodeURIComponent(paymentId)}`)
    .reply(200, payment);
  nock(gatewayOrigin)
    .post(`/v1/payments/${encodeURIComponent(paymentId)}/capture`)
    .reply(200, { ...payment, status: 'captured' });
}

async function createUpiPayment(token, body) {
  const { response, data } = await api('/payments/upi/orders', {
    token,
    method: 'POST',
    body
  });
  assert.ok([200, 201].includes(response.status), JSON.stringify(data));
  return data;
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemarket-payment-api-test-'));
  databasePath = path.join(tempDir, 'local-db.json');
  process.env.NODE_ENV = 'test';
  process.env.TIDEMARKET_DATABASE = 'local';
  process.env.TIDEMARKET_LOCAL_DB_PATH = databasePath;
  process.env.JWT_SECRET = 'test-only-payment-jwt-secret';
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
  process.env.RAZORPAY_KEY_SECRET = paymentSecret;
  process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
  await createAuctionDatabase(databasePath);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  database.listings['payment-invalid'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-webhook'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-webhook-failure'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-webhook-order-paid'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-order-error'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-cancelled'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-mismatch'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['payment-network'] = { ...database.listings['fixed-listing'], fisherman: 'fisherman-1' };
  database.listings['practice-listing'] = { ...database.listings['fixed-listing'], demo: true, fisherman: 'fisherman-1' };
  database.orders['practice-order'] = {
    orderNumber: 'TM-PRACTICE-ORDER',
    listing: 'practice-listing',
    buyer: 'buyer-1',
    fisherman: 'fisherman-1',
    quantity: 30,
    amount: 15000,
    paymentStatus: 'pending',
    orderStatus: 'awaiting-payment',
    purchaseType: 'buyout'
  };
  database.listings['payment-cancelled-auction'] = { ...database.listings['listing-auction-settled'], status: 'auction' };
  database.listings['payment-expired-auction'] = { ...database.listings['listing-auction-settled'], status: 'auction' };
  database.auctions['payment-cancelled-auction'] = {
    ...database.auctions['auction-settled'],
    listing: 'payment-cancelled-auction',
    status: 'cancelled',
    winner: null
  };
  database.auctions['payment-expired-auction'] = {
    ...database.auctions['auction-settled'],
    listing: 'payment-expired-auction',
    status: 'active',
    endTime: new Date(Date.now() - 60_000).toISOString(),
    winner: null,
    currentBidder: null,
    bidCount: 0,
    bidderOffers: {},
    bidHistory: {}
  };
  database.listings['upi-fixed'] = { ...database.listings['fixed-listing'], quantity: 3, salePrice: 500, status: 'available' };
  database.listings['upi-second'] = { ...database.listings['fixed-listing'], quantity: 4, salePrice: 400, status: 'available' };
  database.listings['upi-auction-listing'] = { ...database.listings['listing-auction-settled'], status: 'auction' };
  database.auctions['upi-auction'] = { ...database.auctions['auction-settled'], listing: 'upi-auction-listing' };
  database.users['admin-1'] = {
    ...database.users['buyer-1'],
    name: 'Test Admin',
    email: 'admin@auction.test',
    role: 'admin'
  };
  const paidAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const refundOrders = [
    { id: 'refund-razorpay-order', number: 'TM-REFUND-RZP', amount: 15000, status: 'processing', gateway: 'razorpay', paymentId: 'refund-payment-razorpay', gatewayPaymentId: 'pay_refund_razorpay' },
    { id: 'refund-webhook-order', number: 'TM-REFUND-HOOK', amount: 9000, status: 'cancelled', gateway: 'razorpay', paymentId: 'refund-payment-webhook', gatewayPaymentId: 'pay_refund_webhook' },
    { id: 'refund-network-order', number: 'TM-REFUND-NETWORK', amount: 8000, status: 'processing', gateway: 'razorpay', paymentId: 'refund-payment-network', gatewayPaymentId: 'pay_refund_network' },
    { id: 'refund-upi-order', number: 'TM-REFUND-UPI', amount: 2400, status: 'processing', gateway: 'upi', paymentId: 'refund-payment-upi', gatewayPaymentId: null },
    { id: 'refund-upi-second-order', number: 'TM-REFUND-UPI-SECOND', amount: 1200, status: 'processing', gateway: 'upi', paymentId: 'refund-payment-upi-second', gatewayPaymentId: null },
    { id: 'refund-delivered-order', number: 'TM-REFUND-DELIVERED', amount: 1800, status: 'delivered', gateway: 'upi', paymentId: 'refund-payment-delivered', gatewayPaymentId: null },
    { id: 'refund-demo-order', number: 'TM-REFUND-DEMO', amount: 1000, status: 'processing', gateway: 'upi', paymentId: 'refund-payment-demo', gatewayPaymentId: null, demo: true }
  ];
  for (const fixture of refundOrders) {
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
      gateway: fixture.gateway,
      demo: Boolean(fixture.demo),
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
      gateway: fixture.gateway,
      status: 'paid',
      gatewayPaymentId: fixture.gatewayPaymentId,
      paidAt,
      verifiedAt: paidAt,
      demo: Boolean(fixture.demo)
    };
  }
  fs.writeFileSync(databasePath, JSON.stringify(database, null, 2));

  nock.disableNetConnect();
  nock.enableNetConnect(/127\.0\.0\.1/);
  [1_500_000, 1_500_000, 1_500_000, 720_000, 720_000, 1_500_000, 1_500_000, 1_500_000, 1_500_000, 1_500_000].forEach((amount, index) => {
    const id = `order_test_${index + 1}`;
    gatewayOrders.set(id, amount);
    nock(gatewayOrigin)
      .post('/v1/orders', body => {
        razorpayOrderRequests.push(body);
        return true;
      })
      .reply(200, { id, amount, currency: 'INR' });
  });

  const { startServer } = await import('../src/index.js');
  serverHandle = await startServer({ port: 0, sweepIntervalMs: 60_000 });
  baseUrl = `http://127.0.0.1:${serverHandle.server.address().port}`;
});

after(async () => {
  await serverHandle?.close();
  nock.cleanAll();
  nock.enableNetConnect();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('checkout verifies and captures a test payment, then duplicate verification stays paid', async () => {
  const token = await login('buyer-1@auction.test');
  const practicePurchase = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { listingId: 'practice-listing' }
  });
  assert.equal(practicePurchase.response.status, 409);
  assert.match(practicePurchase.data.message, /Practice listings cannot be purchased/);
  const practiceOrderPayment = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { orderId: 'practice-order' }
  });
  assert.equal(practiceOrderPayment.response.status, 409);
  assert.match(practiceOrderPayment.data.message, /Practice listings cannot be purchased/);
  const practiceUpiPurchase = await api('/payments/upi/orders', {
    token,
    method: 'POST',
    body: { listingId: 'practice-listing' }
  });
  assert.equal(practiceUpiPurchase.response.status, 409);
  assert.match(practiceUpiPurchase.data.message, /Practice listings cannot be purchased/);

  const unauthenticated = await api('/payments/razorpay/orders', {
    method: 'POST',
    body: { listingId: 'fixed-listing' }
  });
  assert.equal(unauthenticated.response.status, 401);
  const invalidSelectors = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { listingId: 'fixed-listing', auctionId: 'auction-closed' }
  });
  assert.equal(invalidSelectors.response.status, 400);
  const fishermanToken = await login('fisherman@auction.test');
  const wrongRole = await api('/payments/razorpay/orders', {
    token: fishermanToken,
    method: 'POST',
    body: { listingId: 'fixed-listing' }
  });
  assert.equal(wrongRole.response.status, 403);

  const checkout = await createPayment(token, 'fixed-listing', 1_500_000, { amount: 0.01 });
  assert.equal(checkout.keyId, 'rzp_test_fixture');
  const gatewayRequest = razorpayOrderRequests[razorpayOrderRequests.length - 1];
  assert.equal(gatewayRequest.amount, 1_500_000);
  assert.equal(gatewayRequest.currency, 'INR');
  assert.equal(gatewayRequest.notes.tideMarketOrder, JSON.parse(fs.readFileSync(databasePath, 'utf8')).payments[checkout.transactionId].order);
  configureGatewayPayment('pay_authorized', checkout.gatewayOrderId, { status: 'authorized' });

  const secondBuyerToken = await login('buyer-2@auction.test');
  const applicationOrderId = JSON.parse(fs.readFileSync(databasePath, 'utf8')).payments[checkout.transactionId].order;
  const wrongOwnerOrder = await api('/payments/razorpay/orders', {
    token: secondBuyerToken,
    method: 'POST',
    body: { orderId: applicationOrderId }
  });
  assert.equal(wrongOwnerOrder.response.status, 404);
  const unauthorized = await api('/payments/razorpay/orders', {
    token: secondBuyerToken,
    method: 'POST',
    body: { listingId: 'fixed-listing' }
  });
  assert.equal(unauthorized.response.status, 409);
  const duplicateAttempt = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { listingId: 'fixed-listing' }
  });
  assert.equal(duplicateAttempt.response.status, 200);
  assert.equal(duplicateAttempt.data.transactionId, checkout.transactionId);
  assert.equal(duplicateAttempt.data.gatewayOrderId, checkout.gatewayOrderId);
  const hiddenStatus = await api(`/payments/${checkout.transactionId}/status`, { token: secondBuyerToken });
  assert.equal(hiddenStatus.response.status, 404);

  const verified = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_authorized',
      razorpay_signature: razorpaySignature(checkout.gatewayOrderId, 'pay_authorized')
    }
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.data.status, 'paid');

  const duplicate = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_authorized',
      razorpay_signature: razorpaySignature(checkout.gatewayOrderId, 'pay_authorized')
    }
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.data.status, 'paid');
  const status = await api(`/payments/${checkout.transactionId}/status`, { token });
  assert.equal(status.response.status, 200);
  assert.equal(status.data.status, 'paid');
  assert.equal(status.data.amount, 15_000);
  assert.ok(status.data.createdAt);
  assert.ok(status.data.verifiedAt);
  assert.equal(Object.hasOwn(status.data, 'keySecret'), false);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const [paidOrderId, paidOrder] = Object.entries(database.orders).find(([, order]) => order.listing === 'fixed-listing') || [];
  const paidAttempt = Object.values(database.payments).find(payment => payment.order === paidOrderId);
  assert.ok(paidOrder);
  assert.equal(paidAttempt.status, 'paid');
  assert.ok(paidAttempt.verifiedAt);
  assert.equal(paidAttempt.order, paidOrderId);
  assert.equal(paidAttempt.buyer, 'buyer-1');
  assert.equal(paidAttempt.amount, 15_000);
  assert.equal(paidAttempt.gatewayOrderId, checkout.gatewayOrderId);
  assert.equal(paidAttempt.gatewayPaymentId, 'pay_authorized');
  assert.equal(database.listings['fixed-listing'].status, 'sold');
  assert.equal(Object.values(database.orders).filter(order => order.listing === 'fixed-listing').length, 1);
  assert.equal(Object.values(database.payments).filter(payment => payment.order === paidOrderId).length, 1);
  const unavailableListing = await api('/payments/razorpay/orders', {
    token: secondBuyerToken,
    method: 'POST',
    body: { listingId: 'fixed-listing' }
  });
  assert.equal(unavailableListing.response.status, 409);

  const orders = await api('/orders', { token });
  assert.equal(orders.response.status, 200);
  assert.equal(orders.data.filter(order => order.listing === 'fixed-listing').length, 1);
  assert.equal(orders.data.find(order => order.listing === 'fixed-listing').paymentStatus, 'paid');
});

test('invalid checkout signatures remain pending until Razorpay confirms the payment', async () => {
  const token = await login('buyer-2@auction.test');
  const checkout = await createPayment(token, 'payment-invalid');
  const wrongOrder = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: 'order_not_for_this_attempt',
      razorpay_payment_id: 'pay_invalid',
      razorpay_signature: razorpaySignature('order_not_for_this_attempt', 'pay_invalid')
    }
  });
  assert.equal(wrongOrder.response.status, 409);
  const result = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_invalid',
      razorpay_signature: 'invalid'
    }
  });
  assert.equal(result.response.status, 400);
  assert.match(result.data.message, /signature/i);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const [orderId, order] = Object.entries(database.orders).find(([, item]) => item.listing === 'payment-invalid') || [];
  const payment = Object.values(database.payments).find(item => item.order === orderId);
  assert.equal(order.paymentStatus, 'pending');
  assert.equal(payment.status, 'pending');
  assert.equal(database.listings['payment-invalid'].status, 'reserved');
});

test('checkout dismissal does not mark a payment failed; a confirmed gateway failure is owner-only and idempotent', async () => {
  const buyerToken = await login('buyer-4@auction.test');
  const otherBuyerToken = await login('buyer-5@auction.test');
  const checkout = await createPayment(buyerToken, 'payment-cancelled');
  configureGatewayPayment('pay_cancelled', checkout.gatewayOrderId, {
    status: 'failed',
    error_description: 'Payment declined'
  });

  const unauthorized = await api('/payments/razorpay/failure', {
    token: otherBuyerToken,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_cancelled'
    }
  });
  assert.equal(unauthorized.response.status, 404);

  let database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  assert.equal(database.payments[checkout.transactionId].status, 'pending');
  assert.equal(database.listings['payment-cancelled'].status, 'reserved');

  const failed = await api('/payments/razorpay/failure', {
    token: buyerToken,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_cancelled'
    }
  });
  assert.equal(failed.response.status, 200);
  assert.equal(failed.data.status, 'failed');
  const duplicate = await api('/payments/razorpay/failure', {
    token: buyerToken,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_cancelled'
    }
  });
  assert.equal(duplicate.response.status, 200);

  database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const order = Object.values(database.orders).find(item => item.listing === 'payment-cancelled');
  const payment = database.payments[checkout.transactionId];
  assert.equal(order.paymentStatus, 'failed');
  assert.equal(order.orderStatus, 'payment-failed');
  assert.equal(payment.status, 'failed');
  assert.equal(payment.failureReason, 'Payment declined');
  assert.equal(database.listings['payment-cancelled'].status, 'available');
  assert.equal(Object.values(database.orders).filter(item => item.listing === 'payment-cancelled').length, 1);
  const buyerOrders = await api('/orders', { token: buyerToken });
  assert.equal(buyerOrders.data.find(item => item.listing === 'payment-cancelled').paymentStatus, 'failed');
});

test('auction checkout is restricted to the winner and charges the settled winning amount', async () => {
  const winnerToken = await login('buyer-2@auction.test');
  const losingBidderToken = await login('buyer-1@auction.test');
  const denied = await api('/payments/razorpay/orders', {
    token: losingBidderToken,
    method: 'POST',
    body: { auctionId: 'auction-closed' }
  });
  assert.equal(denied.response.status, 403);

  const { response, data: checkout } = await api('/payments/razorpay/orders', {
    token: winnerToken,
    method: 'POST',
    body: { auctionId: 'auction-closed', amount: 0.01 }
  });
  assert.equal(response.status, 201, JSON.stringify(checkout));
  assert.equal(checkout.amount, 720_000);
  assert.equal(razorpayOrderRequests[razorpayOrderRequests.length - 1].amount, 720_000);
  const duplicateCheckout = await api('/payments/razorpay/orders', {
    token: winnerToken,
    method: 'POST',
    body: { auctionId: 'auction-closed' }
  });
  assert.equal(duplicateCheckout.response.status, 200);
  assert.equal(duplicateCheckout.data.transactionId, checkout.transactionId);
  assert.equal(duplicateCheckout.data.gatewayOrderId, checkout.gatewayOrderId);
  configureGatewayPayment('pay_auction', checkout.gatewayOrderId);
  const verified = await api('/payments/razorpay/verify', {
    token: winnerToken,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_auction',
      razorpay_signature: razorpaySignature(checkout.gatewayOrderId, 'pay_auction')
    }
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.data.status, 'paid');
  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const order = database.orders[database.payments[checkout.transactionId].order];
  assert.equal(order.purchaseType, 'auction');
  assert.equal(order.amount, 7_200);
});

test('live auction bids settle to one winner whose Razorpay payment completes the order', async () => {
  const firstBuyerToken = await login('buyer-1@auction.test');
  const winningBuyerToken = await login('buyer-2@auction.test');
  const firstBid = await api('/auctions/auction-live/bids', {
    token: firstBuyerToken,
    method: 'POST',
    body: { amount: 550, requestId: 'razorpay-live-bid-1' }
  });
  assert.equal(firstBid.response.status, 201);
  const winningBid = await api('/auctions/auction-live/bids', {
    token: winningBuyerToken,
    method: 'POST',
    body: { amount: 600, requestId: 'razorpay-live-bid-2' }
  });
  assert.equal(winningBid.response.status, 201);
  assert.equal(winningBid.data.auction.currentPrice, 600);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  database.auctions['auction-live'].endTime = new Date(Date.now() - 1_000).toISOString();
  fs.writeFileSync(databasePath, JSON.stringify(database, null, 2));

  const losingBuyer = await api('/payments/razorpay/orders', {
    token: firstBuyerToken,
    method: 'POST',
    body: { auctionId: 'auction-live' }
  });
  assert.equal(losingBuyer.response.status, 403);
  const { response, data: checkout } = await api('/payments/razorpay/orders', {
    token: winningBuyerToken,
    method: 'POST',
    body: { auctionId: 'auction-live', amount: 0.01 }
  });
  assert.equal(response.status, 201, JSON.stringify(checkout));
  assert.equal(checkout.amount, 720_000);
  configureGatewayPayment('pay_live_auction', checkout.gatewayOrderId);
  const verified = await api('/payments/razorpay/verify', {
    token: winningBuyerToken,
    method: 'POST',
    body: {
      transactionId: checkout.transactionId,
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: 'pay_live_auction',
      razorpay_signature: razorpaySignature(checkout.gatewayOrderId, 'pay_live_auction')
    }
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.data.status, 'paid');

  const finalDatabase = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const auction = finalDatabase.auctions['auction-live'];
  const [orderId, order] = Object.entries(finalDatabase.orders)
    .find(([, item]) => item.auction === 'auction-live') || [];
  const payment = finalDatabase.payments[checkout.transactionId];
  assert.equal(auction.status, 'completed');
  assert.equal(auction.winner, 'buyer-2');
  assert.equal(auction.winningBid, 600);
  assert.equal(Object.values(finalDatabase.orders).filter(item => item.auction === 'auction-live').length, 1);
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.amount, 7_200);
  assert.equal(payment.order, orderId);
  assert.equal(payment.buyer, 'buyer-2');
  assert.equal(payment.amount, 7_200);
  assert.equal(payment.gatewayOrderId, checkout.gatewayOrderId);
  assert.equal(payment.gatewayPaymentId, 'pay_live_auction');
  assert.equal(finalDatabase.listings[order.listing].status, 'sold');
});

test('cancelled and expired auctions cannot start payment', async () => {
  const token = await login('buyer-1@auction.test');
  const cancelled = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { auctionId: 'payment-cancelled-auction' }
  });
  assert.equal(cancelled.response.status, 409);

  const expired = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { auctionId: 'payment-expired-auction' }
  });
  assert.ok([403, 409].includes(expired.response.status));
  assert.equal(Object.values(JSON.parse(fs.readFileSync(databasePath, 'utf8')).orders)
    .some(order => order.auction === 'payment-cancelled-auction' || order.auction === 'payment-expired-auction'), false);
});

test('amount mismatch and temporary gateway failures never mark the order paid', async () => {
  const token = await login('buyer-6@auction.test');
  const mismatchCheckout = await createPayment(token, 'payment-mismatch');
  configureGatewayPayment('pay_wrong_order', mismatchCheckout.gatewayOrderId, { order_id: 'order_wrong_gateway_order' });
  const wrongOrder = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: mismatchCheckout.transactionId,
      razorpay_order_id: mismatchCheckout.gatewayOrderId,
      razorpay_payment_id: 'pay_wrong_order',
      razorpay_signature: razorpaySignature(mismatchCheckout.gatewayOrderId, 'pay_wrong_order')
    }
  });
  assert.equal(wrongOrder.response.status, 400);
  configureGatewayPayment('pay_wrong_currency', mismatchCheckout.gatewayOrderId, { currency: 'USD' });
  const wrongCurrency = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: mismatchCheckout.transactionId,
      razorpay_order_id: mismatchCheckout.gatewayOrderId,
      razorpay_payment_id: 'pay_wrong_currency',
      razorpay_signature: razorpaySignature(mismatchCheckout.gatewayOrderId, 'pay_wrong_currency')
    }
  });
  assert.equal(wrongCurrency.response.status, 400);
  configureGatewayPayment('pay_mismatch', mismatchCheckout.gatewayOrderId, { amount: 1_499_999 });
  const mismatch = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: mismatchCheckout.transactionId,
      razorpay_order_id: mismatchCheckout.gatewayOrderId,
      razorpay_payment_id: 'pay_mismatch',
      razorpay_signature: razorpaySignature(mismatchCheckout.gatewayOrderId, 'pay_mismatch')
    }
  });
  assert.equal(mismatch.response.status, 400);
  assert.equal((await api(`/payments/${mismatchCheckout.transactionId}/status`, { token })).data.status, 'pending');

  const networkCheckout = await createPayment(token, 'payment-network');
  nock(gatewayOrigin)
    .get('/v1/payments/pay_network')
    .replyWithError('Temporary gateway outage');
  const unavailable = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: networkCheckout.transactionId,
      razorpay_order_id: networkCheckout.gatewayOrderId,
      razorpay_payment_id: 'pay_network',
      razorpay_signature: razorpaySignature(networkCheckout.gatewayOrderId, 'pay_network')
    }
  });
  assert.equal(unavailable.response.status, 502);
  configureGatewayPayment('pay_network', networkCheckout.gatewayOrderId);
  const retried = await api('/payments/razorpay/verify', {
    token,
    method: 'POST',
    body: {
      transactionId: networkCheckout.transactionId,
      razorpay_order_id: networkCheckout.gatewayOrderId,
      razorpay_payment_id: 'pay_network',
      razorpay_signature: razorpaySignature(networkCheckout.gatewayOrderId, 'pay_network')
    }
  });
  assert.equal(retried.response.status, 200);
  assert.equal(retried.data.status, 'paid');
});

test('webhook HMAC and captured payment data are checked and duplicate events are idempotent', async () => {
  const token = await login('buyer-3@auction.test');
  const checkout = await createPayment(token, 'payment-webhook');
  const event = {
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_webhook',
          order_id: checkout.gatewayOrderId,
          amount: 1_500_000,
          currency: 'INR',
          status: 'captured',
          method: 'card',
          created_at: 1_800_000_000
        }
      }
    }
  };
  const payload = JSON.stringify(event);

  const invalid = await api('/payments/razorpay/webhook', {
    method: 'POST',
    body: event,
    headers: { 'x-razorpay-signature': 'invalid' }
  });
  assert.equal(invalid.response.status, 400);
  const malformedPayload = 'not-json';
  const malformed = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-razorpay-signature': webhookSignature(malformedPayload)
    },
    body: malformedPayload
  });
  assert.equal(malformed.status, 400);

  const delivered = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(payload) },
    body: payload
  });
  assert.equal(delivered.status, 200);

  const duplicate = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(payload) },
    body: payload
  });
  assert.equal(duplicate.status, 200);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const [orderId, order] = Object.entries(database.orders).find(([, item]) => item.listing === 'payment-webhook') || [];
  const payment = Object.values(database.payments).find(item => item.order === orderId);
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.transactionRef, 'pay_webhook');
  assert.equal(payment.status, 'paid');
  assert.equal(Object.values(database.orders).filter(item => item.listing === 'payment-webhook').length, 1);

  const staleFailure = {
    event: 'payment.failed',
    payload: {
      payment: {
        entity: {
          id: 'pay_webhook_failed',
          order_id: checkout.gatewayOrderId,
          amount: 1_500_000,
          currency: 'INR',
          status: 'failed'
        }
      }
    }
  };
  const stalePayload = JSON.stringify(staleFailure);
  const staleEvent = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(stalePayload) },
    body: stalePayload
  });
  assert.equal(staleEvent.status, 200);
  const stillPaid = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  assert.equal(stillPaid.payments[checkout.transactionId].status, 'paid');
  assert.equal(stillPaid.listings['payment-webhook'].status, 'sold');

  const failedCheckout = await createPayment(token, 'payment-webhook-failure');
  configureGatewayPayment('pay_webhook_failure', failedCheckout.gatewayOrderId, {
    status: 'failed',
    error_description: 'Payment declined'
  });
  const failedEvent = {
    event: 'payment.failed',
    payload: {
      payment: {
        entity: {
          id: 'pay_webhook_failure',
          order_id: failedCheckout.gatewayOrderId,
          amount: 1_500_000,
          currency: 'INR',
          status: 'failed'
        }
      }
    }
  };
  const failedPayload = JSON.stringify(failedEvent);
  const failedDelivery = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(failedPayload) },
    body: failedPayload
  });
  assert.equal(failedDelivery.status, 200);
  const failedDuplicate = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(failedPayload) },
    body: failedPayload
  });
  assert.equal(failedDuplicate.status, 200);
  const finalDatabase = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  assert.equal(finalDatabase.payments[failedCheckout.transactionId].status, 'failed');
  assert.equal(finalDatabase.listings['payment-webhook-failure'].status, 'available');
});

test('order.paid webhook reconciles a matching captured payment and ignores mismatching amounts', async () => {
  const token = await login('buyer-3@auction.test');
  const checkout = await createPayment(token, 'payment-webhook-order-paid');
  const capturedPayment = {
    id: 'pay_order_paid',
    order_id: checkout.gatewayOrderId,
    amount: 1_500_000,
    currency: 'INR',
    status: 'captured',
    method: 'upi'
  };
  nock(gatewayOrigin)
    .get(`/v1/orders/${encodeURIComponent(checkout.gatewayOrderId)}/payments`)
    .reply(200, { items: [{ ...capturedPayment, amount: 1_499_999 }] });
  nock(gatewayOrigin)
    .get(`/v1/orders/${encodeURIComponent(checkout.gatewayOrderId)}/payments`)
    .reply(200, { items: [capturedPayment] });
  const event = {
    event: 'order.paid',
    payload: { order: { entity: { id: checkout.gatewayOrderId, status: 'paid' } } }
  };
  const payload = JSON.stringify(event);
  const deliver = () => fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-razorpay-signature': webhookSignature(payload)
    },
    body: payload
  });

  const mismatching = await deliver();
  assert.equal(mismatching.status, 502);
  assert.equal(JSON.parse(fs.readFileSync(databasePath, 'utf8')).payments[checkout.transactionId].status, 'pending');

  const reconciled = await deliver();
  assert.equal(reconciled.status, 200);
  const duplicate = await deliver();
  assert.equal(duplicate.status, 200);
  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const payment = database.payments[checkout.transactionId];
  assert.equal(payment.status, 'paid');
  assert.equal(payment.gatewayPaymentId, capturedPayment.id);
  assert.equal(database.orders[payment.order].paymentStatus, 'paid');
});

test('UPI checkout uses the server-calculated fixed-price amount and a unique payment reference', async () => {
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
  assert.ok(payment.transactionId);
  const duplicateAttempt = await api('/payments/upi/orders', {
    token,
    method: 'POST',
    body: { listingId: 'upi-fixed' }
  });
  assert.equal(duplicateAttempt.response.status, 200);
  assert.equal(duplicateAttempt.data.transactionId, payment.transactionId);
});

test('UPI checkout supports the winning auction order and exact winning bill', async () => {
  const token = await login('buyer-1@auction.test');
  const payment = await createUpiPayment(token, { auctionId: 'upi-auction', amount: 1 });
  assert.equal(payment.amount, 8400);
  const uri = new URL(payment.paymentUri.replace('upi://pay?', 'https://upi.invalid/?'));
  assert.equal(uri.searchParams.get('pa'), 'itssupriyak1@okaxis');
  assert.equal(uri.searchParams.get('am'), '8400.00');
  assert.equal(uri.searchParams.get('tr'), payment.upiPaymentReference);
});

test('UPI references remain pending until admin approval and duplicate references are rejected', async () => {
  const buyerToken = await login('buyer-1@auction.test');
  const otherBuyerToken = await login('buyer-2@auction.test');
  const adminToken = await login('admin@auction.test');
  const first = await createUpiPayment(buyerToken, { listingId: 'upi-fixed' });
  const second = await createUpiPayment(otherBuyerToken, { listingId: 'upi-second' });

  const buyerOrder = (await api('/orders', { token: otherBuyerToken })).data
    .find(order => order.orderNumber === second.orderNumber);
  const wrongOwnerOrder = await api('/payments/upi/orders', {
    token: buyerToken,
    method: 'POST',
    body: { orderId: buyerOrder.id, amount: 1 }
  });
  assert.equal(wrongOwnerOrder.response.status, 404);
  const wrongOwnerReference = await api('/payments/upi/submit-reference', {
    token: otherBuyerToken,
    method: 'POST',
    body: { transactionId: first.transactionId, utr: 'UPI12345678' }
  });
  assert.equal(wrongOwnerReference.response.status, 404);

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

  let database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const firstOrder = database.orders[database.payments[first.transactionId].order];
  assert.equal(database.payments[first.transactionId].status, 'pending_verification');
  assert.equal(firstOrder.paymentStatus, 'pending');
  assert.notEqual(firstOrder.orderStatus, 'processing');
  assert.equal(database.listings['upi-fixed'].status, 'reserved');

  const duplicateUtr = await api('/payments/upi/submit-reference', {
    token: otherBuyerToken,
    method: 'POST',
    body: { transactionId: second.transactionId, utr: 'upi12345678' }
  });
  assert.equal(duplicateUtr.response.status, 409);

  const buyerAdminQueue = await api('/admin/payments/pending', { token: buyerToken });
  assert.equal(buyerAdminQueue.response.status, 403);
  const adminQueue = await api('/admin/payments/pending', { token: adminToken });
  assert.equal(adminQueue.response.status, 200);
  assert.deepEqual(adminQueue.data.map(item => item.id), [first.transactionId]);
  assert.equal(adminQueue.data[0].buyer.name, 'Test Buyer 1');
  assert.equal(adminQueue.data[0].fisherman.name, 'Test Fisherman');
  assert.equal(adminQueue.data[0].fishType, 'Prawns');
  const buyerRejection = await api(`/admin/payments/${first.transactionId}/reject`, {
    token: buyerToken,
    method: 'PATCH'
  });
  assert.equal(buyerRejection.response.status, 403);
  const buyerStatus = await api(`/payments/upi/${first.transactionId}/status`, { token: buyerToken });
  assert.equal(buyerStatus.response.status, 200);
  assert.equal(buyerStatus.data.status, 'pending_verification');
  const priorReputation = await api('/admin/fishermen/fisherman-1', { token: adminToken });
  assert.equal(priorReputation.response.status, 200);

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

  database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const paidOrder = database.orders[database.payments[first.transactionId].order];
  assert.equal(database.payments[first.transactionId].status, 'paid');
  assert.equal(database.payments[first.transactionId].verificationStatus, 'verified');
  assert.equal(database.payments[first.transactionId].verifiedBy, 'admin-1');
  assert.equal(paidOrder.paymentStatus, 'paid');
  assert.equal(paidOrder.orderStatus, 'processing');
  assert.equal(paidOrder.transactionRef, 'UPI12345678');
  assert.equal(database.listings['upi-fixed'].status, 'sold');
  const updatedReputation = await api('/admin/fishermen/fisherman-1', { token: adminToken });
  assert.equal(updatedReputation.response.status, 200);
  assert.equal(updatedReputation.data.reputation.verifiedOrderCount, priorReputation.data.reputation.verifiedOrderCount + 1);
  const fishermanToken = await login('fisherman@auction.test');
  const fishermanTransactions = await api('/transactions', { token: fishermanToken });
  const fishermanPayment = fishermanTransactions.data.find(item => item.id === first.transactionId);
  assert.ok(fishermanPayment);
  assert.equal(Object.hasOwn(fishermanPayment, 'upiUtr'), false);
  assert.equal(Object.hasOwn(fishermanPayment, 'upiRecipientId'), false);
  assert.equal(Object.hasOwn(fishermanPayment, 'upiPaymentReference'), false);
  const fishermanOrders = await api('/fisherman/sales', { token: fishermanToken });
  const fishermanOrder = fishermanOrders.data.find(item => item.orderNumber === first.orderNumber);
  assert.equal(fishermanOrder.verifiedPayment, true);
  assert.equal(Object.hasOwn(fishermanOrder, 'transactionRef'), false);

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
  const duplicateRejection = await api(`/admin/payments/${second.transactionId}/reject`, {
    token: adminToken,
    method: 'PATCH'
  });
  assert.equal(duplicateRejection.response.status, 409);
  database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const unpaidOrder = database.orders[database.payments[second.transactionId].order];
  assert.equal(database.payments[second.transactionId].status, 'rejected');
  assert.equal(unpaidOrder.paymentStatus, 'failed');
  assert.notEqual(unpaidOrder.paymentStatus, 'paid');
  assert.equal(database.listings['upi-second'].status, 'available');

  const history = await api('/transactions', { token: otherBuyerToken });
  assert.equal(history.response.status, 200);
  assert.equal(history.data.find(item => item.id === second.transactionId).status, 'rejected');
});

test('admin refunds are full, authorized, reconciled, and idempotent', async () => {
  const adminToken = await login('admin@auction.test');
  const buyerToken = await login('buyer-1@auction.test');
  const otherBuyerToken = await login('buyer-2@auction.test');
  const denied = await api('/admin/refunds/refund-payment-razorpay', {
    token: buyerToken,
    method: 'POST'
  });
  assert.equal(denied.response.status, 403);

  const delivered = await api('/admin/refunds/refund-payment-delivered', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREF12345' }
  });
  assert.equal(delivered.response.status, 409);

  nock(gatewayOrigin)
    .post('/v1/payments/pay_refund_razorpay/refund', body => body.amount === 1_500_000)
    .reply(200, {
      id: 'rfnd_immediate',
      payment_id: 'pay_refund_razorpay',
      amount: 1_500_000,
      currency: 'INR',
      status: 'processed'
    });
  const razorpayRefund = await api('/admin/refunds/refund-payment-razorpay', {
    token: adminToken,
    method: 'POST',
    body: { reason: 'Order cancelled before delivery' }
  });
  assert.equal(razorpayRefund.response.status, 200);
  assert.equal(razorpayRefund.data.refund.status, 'refunded');
  const duplicateRefund = await api('/admin/refunds/refund-payment-razorpay', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(duplicateRefund.response.status, 409);

  const ownerInvoice = await fetch(`${baseUrl}/api/orders/refund-razorpay-order/invoice`, {
    headers: { Authorization: `Bearer ${buyerToken}` }
  });
  assert.equal(ownerInvoice.status, 200);
  assert.match(ownerInvoice.headers.get('content-type'), /application\/pdf/);
  const receipt = new TextDecoder().decode(new Uint8Array(await ownerInvoice.arrayBuffer()));
  assert.ok(receipt.startsWith('%PDF-1.4'));
  assert.match(receipt, /REFUNDED/);
  assert.match(receipt, /does not represent a GST or tax invoice/);
  const otherBuyerInvoice = await fetch(`${baseUrl}/api/orders/refund-razorpay-order/invoice`, {
    headers: { Authorization: `Bearer ${otherBuyerToken}` }
  });
  assert.equal(otherBuyerInvoice.status, 404);

  nock(gatewayOrigin)
    .post('/v1/payments/pay_refund_webhook/refund', body => body.amount === 900_000)
    .reply(200, {
      id: 'rfnd_pending',
      payment_id: 'pay_refund_webhook',
      amount: 900_000,
      currency: 'INR',
      status: 'pending'
    });
  const pendingRefund = await api('/admin/refunds/refund-payment-webhook', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(pendingRefund.response.status, 202);
  let database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  assert.ok(database.notifications['payment_refund-payment-webhook_refund_pending_buyer-1']);
  const fishermanToken = await login('fisherman@auction.test');
  const deliveryDuringRefund = await api('/orders/refund-webhook-order/status', {
    token: fishermanToken,
    method: 'PATCH',
    body: { status: 'delivered' }
  });
  assert.equal(deliveryDuringRefund.response.status, 409);
  const webhook = {
    event: 'refund.processed',
    payload: {
      refund: {
        entity: {
          id: 'rfnd_pending',
          payment_id: 'pay_refund_webhook',
          amount: 900_000,
          currency: 'INR',
          status: 'processed',
          notes: { tidemarket_order_id: 'refund-webhook-order' }
        }
      }
    }
  };
  const webhookPayload = JSON.stringify(webhook);
  const refundWebhook = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(webhookPayload) },
    body: webhookPayload
  });
  assert.equal(refundWebhook.status, 200);
  const duplicateWebhook = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': webhookSignature(webhookPayload) },
    body: webhookPayload
  });
  assert.equal(duplicateWebhook.status, 202);

  nock(gatewayOrigin)
    .post('/v1/payments/pay_refund_network/refund')
    .replyWithError('Gateway timed out after accepting the refund');
  const uncertainRefund = await api('/admin/refunds/refund-payment-network', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(uncertainRefund.response.status, 502);
  assert.equal(uncertainRefund.data.refundId, 'refund_refund-payment-network');
  nock(gatewayOrigin)
    .get('/v1/payments/pay_refund_network/refunds')
    .query({ count: '100' })
    .reply(200, {
      items: [{
        id: 'rfnd_reconciled',
        payment_id: 'pay_refund_network',
        amount: 800_000,
        currency: 'INR',
        status: 'processed',
        notes: { tidemarket_order_id: 'refund-network-order' }
      }]
    });
  const reconciledRefund = await api('/admin/refunds/refund-payment-network/reconcile', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(reconciledRefund.response.status, 200);
  assert.equal(reconciledRefund.data.refund.status, 'refunded');

  const missingUpiReference = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST'
  });
  assert.equal(missingUpiReference.response.status, 400);
  const upiRefund = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456' }
  });
  assert.equal(upiRefund.response.status, 200);
  assert.equal(upiRefund.data.refund.reference, 'UPIREFUND123456');
  const upiDuplicate = await api('/admin/refunds/refund-payment-upi', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'UPIREFUND123456' }
  });
  assert.equal(upiDuplicate.response.status, 409);
  const duplicateUpiReference = await api('/admin/refunds/refund-payment-upi-second', {
    token: adminToken,
    method: 'POST',
    body: { reference: 'upiRefund123456' }
  });
  assert.equal(duplicateUpiReference.response.status, 409);

  database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  assert.equal(database.orders['refund-razorpay-order'].paymentStatus, 'refunded');
  assert.equal(database.orders['refund-razorpay-order'].orderStatus, 'cancelled');
  assert.equal(database.payments['refund-payment-razorpay'].status, 'refunded');
  assert.equal(database.refunds['refund_refund-payment-razorpay'].gatewayRefundId, 'rfnd_immediate');
  assert.equal(database.orders['refund-webhook-order'].orderStatus, 'cancelled');
  assert.equal(database.payments['refund-payment-webhook'].status, 'refunded');
  assert.equal(database.orders['refund-upi-order'].paymentStatus, 'refunded');
  assert.equal(database.payments['refund-payment-upi'].status, 'refunded');
  assert.ok(database.notifications['payment_refund-payment-razorpay_refunded_buyer-1']);
  assert.ok(database.notifications['payment_refund-payment-razorpay_refunded_fisherman-1']);

  const revenue = await api('/admin/revenue', { token: adminToken });
  assert.equal(revenue.response.status, 200);
  assert.equal(revenue.data.summary.netRevenue, Number((revenue.data.summary.grossPaid - revenue.data.summary.refunded).toFixed(2)));
  assert.ok(revenue.data.summary.refunded >= 26_400);
  assert.equal(revenue.data.refunds.find(item => item.paymentId === 'refund-payment-demo'), undefined);
  const buyerRevenue = await api('/admin/revenue', { token: buyerToken });
  assert.equal(buyerRevenue.response.status, 403);
});

test('Razorpay order creation failures are surfaced and leave no paid order behind', async () => {
  const token = await login('buyer-1@auction.test');
  nock(gatewayOrigin)
    .post('/v1/orders')
    .replyWithError('Gateway unavailable during order creation');
  const failed = await api('/payments/razorpay/orders', {
    token,
    method: 'POST',
    body: { listingId: 'payment-order-error' }
  });
  assert.equal(failed.response.status, 502);
  assert.match(failed.data.message, /could not start payment/i);

  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const [orderId, order] = Object.entries(database.orders)
    .find(([, item]) => item.listing === 'payment-order-error') || [];
  const payment = Object.values(database.payments).find(item => item.order === orderId);
  assert.ok(order);
  assert.equal(order.paymentStatus, 'failed');
  assert.equal(payment.status, 'failed');
  assert.equal(database.listings['payment-order-error'].status, 'available');
});
