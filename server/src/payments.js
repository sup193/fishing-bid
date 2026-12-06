import { createHmac, timingSafeEqual } from 'node:crypto';
import Razorpay from 'razorpay';

export const UPI_RECIPIENT_ID = 'itssupriyak1@okaxis';

let razorpayClient;

export function createUpiPaymentUri({ amount, orderNumber, transactionReference }) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0
    || Math.abs(numericAmount * 100 - Math.round(numericAmount * 100)) > 1e-7) {
    throw new Error('Order amount is invalid');
  }
  const parameters = new URLSearchParams({
    pa: UPI_RECIPIENT_ID,
    pn: 'Supriya',
    am: numericAmount.toFixed(2),
    cu: 'INR',
    tn: String(orderNumber || ''),
    tr: String(transactionReference || '')
  });
  return `upi://pay?${parameters.toString()}`;
}

export function razorpayMode(env = process.env) {
  return env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'live' : 'test';
}

export function razorpayConfigured(env = process.env) {
  const keyId = String(env.RAZORPAY_KEY_ID || '');
  const expectedPrefix = env.NODE_ENV === 'production' ? 'rzp_live_' : 'rzp_test_';
  return keyId.startsWith(expectedPrefix)
    && Boolean(String(env.RAZORPAY_KEY_SECRET || '').trim())
    && !/replace-with|your_|placeholder/i.test(env.RAZORPAY_KEY_SECRET || '');
}

function getRazorpayClient() {
  if (!razorpayConfigured()) throw new Error('Razorpay credentials are not configured for this environment');
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!razorpayClient || razorpayClient.key_id !== keyId || razorpayClient.key_secret !== keySecret) {
    razorpayClient = new Razorpay({ key_id: keyId, key_secret: keySecret });
  }
  return razorpayClient;
}

async function callRazorpay(operation) {
  try {
    return await operation(getRazorpayClient());
  } catch (error) {
    const sdkNetworkError = error instanceof TypeError && /Cannot read properties of undefined/.test(error.message);
    const message = error?.error?.description
      || (sdkNetworkError ? 'Razorpay request failed because the gateway could not be reached' : error?.message)
      || 'Razorpay request failed';
    const normalized = new Error(message);
    normalized.status = Number(error?.statusCode) || undefined;
    throw normalized;
  }
}

export function createRazorpayOrder({ amount, receipt, notes }) {
  return callRazorpay(client => client.orders.create({ amount, currency: 'INR', receipt, notes }));
}

export function getRazorpayPayment(paymentId) {
  return callRazorpay(client => client.payments.fetch(paymentId));
}

export function getRazorpayOrderPayments(orderId) {
  return callRazorpay(client => client.orders.fetchPayments(orderId));
}

export function captureRazorpayPayment(paymentId, amount) {
  return callRazorpay(client => client.payments.capture(paymentId, amount, 'INR'));
}

export function createRazorpayRefund(paymentId, { amount, notes }) {
  return callRazorpay(client => client.payments.refund(paymentId, { amount, notes }));
}

export function getRazorpayRefund(paymentId, refundId) {
  return callRazorpay(client => client.payments.fetchRefund(paymentId, refundId));
}

export function getRazorpayPaymentRefunds(paymentId) {
  return callRazorpay(client => client.payments.fetchMultipleRefund(paymentId, { count: 100 }));
}

export function verifyRazorpaySignature(orderId, paymentId, signature) {
  if (!process.env.RAZORPAY_KEY_SECRET || !/^[a-f\d]{64}$/i.test(signature || '')) return false;
  const expected = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest();
  const received = Buffer.from(signature, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function verifyRazorpayWebhookSignature(body, signature) {
  if (!Buffer.isBuffer(body) || !process.env.RAZORPAY_WEBHOOK_SECRET
    || !/^[a-f\d]{64}$/i.test(signature || '')) return false;
  const expected = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest();
  const received = Buffer.from(signature, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
