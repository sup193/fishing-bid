import express from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { get, insert, list, update, remove, createAuctionForListing, createBuyoutOrder, createRazorpayPaymentAttempt, createUpiPaymentAttempt, submitUpiPaymentReference, markPaymentPaid as persistPaymentPaid, markPaymentFailed as persistPaymentFailed, finalizeFullRefund, updateOrderUnlessRefundPending, transact, uploadFishImage, getPendingRegistration, getLatestFishermanRegistrationRequest, consumePendingRegistration, issuePasswordResetOtp, consumePasswordResetOtp, resetPasswordWithToken, initSupabase, where, sortNewest, sortAmount, sortEnd, sanitizeUser, makeId } from '../db.js';
import { buildMarketTrendPoints } from '../marketTrends.js';
import { buildDemandInsights } from '../demandForecast.js';
import { allow, requireAuth, signUser } from '../auth.js';
import { FISH_TYPES, QUALITIES, SIZES, assessBidRisk, predictPrice, refreshAuction } from '../utils.js';
import { getFishermanReputation, getPublicReputationSummaries, isVerifiedPaidOrder, refreshFishermanReputation } from '../reputation.js';
import { makePricePrediction, normalizePredictionInput } from '../pricePrediction.js';
import { analyzeAuctionActivity, buildAuctionInsights } from '../auctionInsights.js';
import { applyAuctionOffer, auctionBidderIds, minimumBidFor, publicAuction, recalculateAuctionOffers } from '../auctionBidding.js';
import { captureRazorpayPayment, createRazorpayOrder, createUpiPaymentUri, getRazorpayOrderPayments, getRazorpayPayment, razorpayConfigured, razorpayMode, UPI_RECIPIENT_ID, verifyRazorpaySignature, verifyRazorpayWebhookSignature } from '../payments.js';
import { sendOtpEmail } from '../emailService.js';
import { notifyPaymentStatus } from '../paymentNotifications.js';
import { createPaymentReceiptPdf } from '../pdfInvoice.js';

const router = express.Router();
function fishermanOrderView(order, listing) {
  const safeOrder = { ...order, verifiedPayment: isVerifiedPaidOrder(order, listing) };
  delete safeOrder.transactionRef;
  delete safeOrder.gatewayOrderId;
  return safeOrder;
}
const execFileAsync = promisify(execFile);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, callback) => callback(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype))
});
const imageUpload = (req, res, next) => upload.single('image')(req, res, error => {
  if (!error) return next();
  if (error instanceof multer.MulterError) {
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ message: error.code === 'LIMIT_FILE_SIZE' ? 'Fish image must be 5 MB or smaller' : 'Could not upload fish image' });
  }
  next(error);
});
const detectionAttempts = new Map();
const limitFishDetection = (req, res, next) => {
  const now = Date.now();
  const key = req.ip;
  const attempt = detectionAttempts.get(key);
  if (attempt && attempt.resetAt > now && attempt.count >= 12) {
    res.set('Retry-After', String(Math.ceil((attempt.resetAt - now) / 1000)));
    return res.status(429).json({ message: 'Too many photo searches. Please try again in a few minutes.' });
  }
  if (!attempt || attempt.resetAt <= now) detectionAttempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
  else attempt.count += 1;
  for (const [ip, value] of detectionAttempts) if (value.resetAt <= now) detectionAttempts.delete(ip);
  next();
};
const validMoney = value => Number.isFinite(value) && value > 0
  && Number.isSafeInteger(Math.round(value * 100))
  && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7;
async function isPracticeOrder(order) {
  if (order?.demo) return true;
  if (!order?.listing) return false;
  return Boolean((await get('listings', order.listing))?.demo);
}
const publicUser = user => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role
});

const otpRateLimits = new Map();
const otpIpLimits = new Map();
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const PASSWORD_RESET_TOKEN_TTL_MS = 10 * 60 * 1000;
const PASSWORD_RESET_RESPONSE = 'If an account exists for this email, a verification code has been sent.';
const PASSWORD_RESET_RATE_WINDOW_MS = 15 * 60 * 1000;
const passwordResetRequestLimits = new Map();
const passwordResetVerifyLimits = new Map();
const passwordResetCompletionLimits = new Map();
const loginAttemptLimits = new Map();
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_EMAIL_ATTEMPT_LIMIT = 10;
const LOGIN_IP_ATTEMPT_LIMIT = 60;

function normalizeOtpEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function otpSecret() {
  if (process.env.OTP_HASH_SECRET) return process.env.OTP_HASH_SECRET;
  if (process.env.NODE_ENV === 'production') throw new Error('OTP_HASH_SECRET is required in production');
  return 'dev-only-otp-secret-change-before-production';
}

function hashOtp(email, otp) {
  return createHmac('sha256', otpSecret()).update(`${normalizeOtpEmail(email)}:${otp}`).digest('hex');
}

function hashPasswordResetOtp(email, otp) {
  return createHmac('sha256', otpSecret())
    .update(`password-reset-otp:${normalizeOtpEmail(email)}:${otp}`)
    .digest('hex');
}

function hashPasswordResetToken(token) {
  return createHmac('sha256', otpSecret())
    .update(`password-reset-token:${token}`)
    .digest('hex');
}

function consumePasswordResetLimit(limits, key, maxCount) {
  const now = Date.now();
  const current = limits.get(key);
  if (current && current.resetAt > now && current.count >= maxCount) return false;
  if (!current || current.resetAt <= now) {
    limits.set(key, { count: 1, resetAt: now + PASSWORD_RESET_RATE_WINDOW_MS });
  } else {
    current.count += 1;
  }
  for (const [limitKey, value] of limits) {
    if (value.resetAt <= now) limits.delete(limitKey);
  }
  return true;
}

function loginAttemptKeys(req, email) {
  const emailHash = createHash('sha256').update(normalizeOtpEmail(email)).digest('hex');
  return [
    { key: `email:${emailHash}`, limit: LOGIN_EMAIL_ATTEMPT_LIMIT },
    { key: `ip:${req.ip || 'unknown'}`, limit: LOGIN_IP_ATTEMPT_LIMIT }
  ];
}

function pruneLoginAttemptLimits(now) {
  for (const [key, value] of loginAttemptLimits) {
    if (value.resetAt <= now) loginAttemptLimits.delete(key);
  }
  while (loginAttemptLimits.size > 10_000) {
    loginAttemptLimits.delete(loginAttemptLimits.keys().next().value);
  }
}

function beginLoginAttempt(req, email, res) {
  const now = Date.now();
  pruneLoginAttemptLimits(now);
  const keys = loginAttemptKeys(req, email);
  const blocked = keys
    .map(({ key, limit }) => ({ value: loginAttemptLimits.get(key), limit }))
    .filter(({ value, limit }) => value && value.resetAt > now && value.count >= limit);
  if (blocked.length) {
    const resetAt = Math.max(...blocked.map(({ value }) => value.resetAt));
    res.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
    res.status(429).json({ message: 'Too many sign-in attempts. Please wait before trying again.' });
    return false;
  }
  for (const { key } of keys) {
    const current = loginAttemptLimits.get(key);
    if (!current || current.resetAt <= now) {
      loginAttemptLimits.set(key, { count: 1, resetAt: now + LOGIN_ATTEMPT_WINDOW_MS });
    } else {
      current.count += 1;
    }
  }
  pruneLoginAttemptLimits(now);
  return true;
}

function decrementLoginAttempt(key) {
  const current = loginAttemptLimits.get(key);
  if (!current) return;
  if (current.count <= 1) loginAttemptLimits.delete(key);
  else current.count -= 1;
}

function releaseLoginAttempt(req, email, { successful = false } = {}) {
  const [emailAttempt, ipAttempt] = loginAttemptKeys(req, email);
  if (successful) loginAttemptLimits.delete(emailAttempt.key);
  else decrementLoginAttempt(emailAttempt.key);
  decrementLoginAttempt(ipAttempt.key);
}

function allowPasswordResetRequest(req, email) {
  const normalizedEmail = normalizeOtpEmail(email) || 'invalid';
  return consumePasswordResetLimit(passwordResetRequestLimits, `email:${normalizedEmail}`, 5)
    && consumePasswordResetLimit(passwordResetRequestLimits, `ip:${req.ip || 'unknown'}`, 20);
}

function allowPasswordResetVerification(req, email) {
  const normalizedEmail = normalizeOtpEmail(email) || 'invalid';
  return consumePasswordResetLimit(passwordResetVerifyLimits, `email:${normalizedEmail}`, 10)
    && consumePasswordResetLimit(passwordResetVerifyLimits, `ip:${req.ip || 'unknown'}`, 30);
}

function generateOtp() {
  if (process.env.NODE_ENV === 'test') {
    globalThis.__tidemarketOtpSequence =
      globalThis.__tidemarketOtpSequence === 123456
        ? 654321
        : 123456;

    return String(globalThis.__tidemarketOtpSequence);
  }

  return String(randomInt(100000, 1000000));
}

function checkOtpRateLimit(req, email) {
  const now = Date.now();
  const emailKey = normalizeOtpEmail(email);
  const emailLimit = otpRateLimits.get(emailKey);
  if (emailLimit && emailLimit.resetAt > now && emailLimit.count >= 5) {
    const error = new Error('Too many registration attempts for this email. Try again later.');
    error.status = 429;
    throw error;
  }
  if (!emailLimit || emailLimit.resetAt <= now) otpRateLimits.set(emailKey, { count: 1, resetAt: now + 15 * 60 * 1000 });
  else emailLimit.count += 1;

  const ip = req.ip || 'unknown';
  const ipLimit = otpIpLimits.get(ip);
  if (ipLimit && ipLimit.resetAt > now && ipLimit.count >= 20) {
    const error = new Error('Too many registration attempts from this network. Try again later.');
    error.status = 429;
    throw error;
  }
  if (!ipLimit || ipLimit.resetAt <= now) otpIpLimits.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  else ipLimit.count += 1;
}


const fishermanFor = async id => sanitizeUser(await get('users', id));
const listingView = async (listing, reputation = undefined) => {
  const auction = (await list('auctions')).find(item => item.listing === listing.id) || null;
  const bids = auction ? sortAmount(where(await list('bids'), { auction: auction.id })) : [];
  const currentPrice = Number(auction?.currentPrice || bids[0]?.amount || auction?.startPrice || listing.salePrice || listing.expectedPrice);
  const guide = predictPrice(listing.fishType, Number(listing.quantity), listing.quality, listing.size);
  const storedLow = Number(listing.predictedLow);
  const storedHigh = Number(listing.predictedHigh);
  const hasStoredGuide = Number.isFinite(storedLow) && storedLow > 0 && Number.isFinite(storedHigh) && storedHigh >= storedLow;
  const fisherman = await fishermanFor(listing.fisherman);
  return {
    ...listing,
    predictedLow: hasStoredGuide ? storedLow : guide.low,
    predictedHigh: hasStoredGuide ? storedHigh : guide.high,
    pricePrediction: listing.pricePrediction || {
      reliability: 'preliminary',
      model: { name: 'Transparent rule baseline', status: 'preliminary' },
      disclaimer: 'An estimate for guidance only, not a guaranteed sale price or live market quote.'
    },
    fisherman: fisherman ? { ...fisherman, ...(reputation ? { reputation } : {}) } : null,
    ...(reputation ? { reputation } : {}),
    auction: auction ? {
      ...publicAuction(auction),
      bidCount: Number(auction.bidCount || bids.length),
      currentPrice,
      priceIncreasePercent: auction.startPrice ? +(((currentPrice - auction.startPrice) / auction.startPrice) * 100).toFixed(2) : 0
    } : null
  };
};

async function demandSnapshot(req, { fisherman = false, buyer = false } = {}) {
  const [orders, listings, auctions, bids] = await Promise.all([
    list('orders'), list('listings'), list('auctions'), list('bids')
  ]);
  return buildDemandInsights({
    orders,
    listings,
    auctions,
    bids,
    filters: {
      from: req.query.from,
      to: req.query.to,
      fishType: req.query.fishType,
      category: req.query.category,
      location: req.query.location || req.user.location || ''
    },
    fishermanId: fisherman ? req.user.id : null,
    buyerLocation: buyer ? req.user.location || '' : '',
    now: Date.now()
  });
}

function legacyAuctionState(auction, bids) {
  if (auction.bidHistory) return auction;
  const bidderOffers = {};
  const bidHistory = {};
  const chronologicalBids = [...bids].sort((left, right) => Date.parse(left.createdAt || 0) - Date.parse(right.createdAt || 0));
  let offerSequence = 0;
  for (const bid of chronologicalBids) {
    bidHistory[bid.id] = { ...bid, type: bid.type || 'manual' };
    const previous = bidderOffers[bid.buyer];
    if (!previous || Number(bid.amount) > Number(previous.amount)) {
      offerSequence += 1;
      bidderOffers[bid.buyer] = {
        amount: Number(bid.amount),
        source: 'manual',
        sequence: offerSequence,
        createdAt: bid.createdAt || ''
      };
    }
  }
  const high = sortAmount(bids)[0];
  return {
    ...auction,
    currentPrice: Number(auction.currentPrice || high?.amount || auction.startPrice),
    currentBidder: auction.currentBidder || high?.buyer || null,
    bidCount: Number(auction.bidCount || bids.length),
    bidderOffers: auction.bidderOffers || bidderOffers,
    offerSequence: Number(auction.offerSequence || offerSequence),
    bidHistory,
    autoBids: auction.autoBids || {},
    processedRequests: auction.processedRequests || {}
  };
}

async function notifyBidParticipants({ auction, bid, previousBidder, actorId, legacyBids, extended }) {
  if (!bid) return;
  const recipients = auctionBidderIds(auction, legacyBids);
  const messages = new Map();
  if (previousBidder && previousBidder !== auction.currentBidder) {
    messages.set(previousBidder, {
      type: 'outbid',
      title: 'You have been outbid',
      message: `The current bid is now ₹${Number(auction.currentPrice).toLocaleString()}/kg.`
    });
  }
  for (const recipient of recipients) {
    if (recipient !== auction.currentBidder && recipient !== actorId && !messages.has(recipient)) {
      messages.set(recipient, {
        type: 'new_higher_bid',
        title: 'A higher bid was placed',
        message: `The current bid is now ₹${Number(auction.currentPrice).toLocaleString()}/kg.`
      });
    }
  }
  const listing = await get('listings', auction.listing);
  if (listing?.fisherman && listing.fisherman !== actorId) {
    messages.set(listing.fisherman, {
      type: 'new_auction_bid',
      title: 'New bid on your catch',
      message: `A buyer placed a bid. The current price is now ₹${Number(auction.currentPrice).toLocaleString()}/kg.`
    });
  }
  if (auction.currentBidder) {
    messages.set(auction.currentBidder, {
      type: 'highest_bidder',
      title: 'You are the highest bidder',
      message: `You are currently leading at ₹${Number(auction.currentPrice).toLocaleString()}/kg.`
    });
  }
  if (extended && auction.currentBidder) {
    const existing = messages.get(auction.currentBidder);
    messages.set(auction.currentBidder, {
      type: existing?.type || 'auction_extended',
      title: existing?.title || 'Auction timer extended',
      message: `A valid bid in the final 30 seconds extended the auction by 30 seconds.`
    });
  }
  for (const [recipient, notification] of messages) {
    const id = `bid_${bid.id}_${recipient}_${notification.type}`;
    await insert('notifications', { ...notification, user: recipient, auction: auction.id, bid: bid.id, read: false }, id);
  }
}

async function submitAuctionOffer({ auction, amount, totalBudget, buyerId, mode, requestId }) {
  const legacyBids = where(await list('bids'), { auction: auction.id });
  const bidId = randomUUID();
  const now = Date.now();
  let failure = null;
  let operation = null;
  const result = await transact('auctions', auction.id, current => {
    if (!current) {
      failure = 'Auction not found';
      return;
    }
    operation = applyAuctionOffer(legacyAuctionState(current, legacyBids), {
      buyerId,
      amount,
      totalBudget,
      mode,
      bidId,
      requestId,
      now
    });
    if (operation.error) {
      failure = operation.error;
      return;
    }
    return operation.auction;
  });
  if (!result.committed && !operation?.duplicate) return { error: failure || 'Auction changed while placing your bid. Please try again.' };
  const updatedAuction = result.value;
  const bid = updatedAuction.bidHistory?.[bidId] || operation?.bid || null;
  if (bid && !operation?.duplicate) {
    const existing = legacyBids.find(item => item.id === bid.id);
    if (!existing) {
      const risk = assessBidRisk(bid, [...legacyBids, bid], updatedAuction);
      try {
        await insert('bids', {
          ...bid,
          riskReviewNeeded: risk.reviewNeeded,
          riskFlags: risk.flags
        }, bid.id);
      } catch (error) {
        console.error(`Bid history mirror failed for ${bid.id}:`, error);
      }
    }
    try {
      await notifyBidParticipants({
        auction: updatedAuction,
        bid,
        previousBidder: operation.previousBidder,
        actorId: buyerId,
        legacyBids,
        extended: operation.extended
      });
    } catch (error) {
      console.error(`Bid notification delivery failed for ${bid.id}:`, error);
    }
  }
  return {
    response: {
      message: operation?.duplicate ? 'This bid was already processed' : 'Bid accepted',
      bid,
      auction: publicAuction(updatedAuction),
      activeBidderCount: auctionBidderIds(updatedAuction, legacyBids).length,
      extended: Boolean(operation?.extended),
      duplicate: Boolean(operation?.duplicate)
    }
  };
}

async function beginRazorpayPayment(order, address) {
  const amount = Math.round(Number(order.amount) * 100);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    const error = new Error('Order amount is invalid');
    error.status = 400;
    throw error;
  }
  if (address) await update('orders', order.id, { address });
  const attempt = await createRazorpayPaymentAttempt({
    orderId: order.id,
    buyerId: order.buyer,
    paymentId: makeId('payment'),
    mode: razorpayMode()
  });
  if (attempt.status !== 'created' && attempt.status !== 'existing') {
    const statusCode = attempt.status === 'not_found' ? 404 : attempt.status === 'invalid_amount' ? 400 : 409;
    const messages = {
      not_found: 'Order not found',
      already_paid: 'This order has already been paid',
      invalid_amount: 'Order amount is invalid',
      active_other_payment: 'Another payment attempt is still active for this order.',
      ineligible: 'This order is no longer eligible for payment'
    };
    throw Object.assign(new Error(messages[attempt.status] || messages.ineligible), { status: statusCode });
  }
  const transaction = attempt.payment;
  if (attempt.status === 'existing') {
    return {
      keyId: process.env.RAZORPAY_KEY_ID,
      gatewayOrderId: transaction.gatewayOrderId,
      transactionId: transaction.id,
      orderNumber: transaction.orderNumber,
      amount: Math.round(Number(transaction.amount) * 100),
      currency: transaction.currency || 'INR',
      name: 'TideMarket',
      description: `Payment for ${transaction.orderNumber}`,
      reused: true
    };
  }

  try {
    const gatewayOrder = await createRazorpayOrder({
      amount,
      receipt: String(order.orderNumber).slice(0, 40),
      notes: { tideMarketOrder: order.id }
    });
    if (!gatewayOrder?.id || Number(gatewayOrder.amount) !== amount || gatewayOrder.currency !== 'INR') {
      throw new Error('Razorpay returned an order that does not match the application order');
    }
    await update('payments', transaction.id, {
      gatewayOrderId: gatewayOrder.id,
      status: 'pending'
    });
    await update('orders', order.id, {
      paymentStatus: 'pending',
      orderStatus: 'awaiting-payment',
      paymentMethod: 'razorpay',
      gateway: 'razorpay',
      gatewayOrderId: gatewayOrder.id
    });
    return {
      keyId: process.env.RAZORPAY_KEY_ID,
      gatewayOrderId: gatewayOrder.id,
      transactionId: transaction.id,
      orderNumber: order.orderNumber,
      amount: gatewayOrder.amount,
      currency: gatewayOrder.currency,
      name: 'TideMarket',
      description: `Payment for ${order.orderNumber}`,
      reused: false
    };
  } catch (error) {
    await failPayment(transaction, 'Could not create a payment session');
    console.error('Razorpay order creation failed:', error.message);
    throw Object.assign(new Error('Could not start payment. Check the Razorpay test credentials and try again.'), { status: 502 });
  }
}

async function failPayment(transaction, reason) {
  const failedPayment = await persistPaymentFailed(transaction, reason);
  if (failedPayment?.status === 'failed') {
    const order = await get('orders', failedPayment.order);
    await notifyPaymentStatus(failedPayment, 'failed', order);
  }
}

async function markPaymentPaid(transaction, payment) {
  const order = await get('orders', transaction.order);
  if (!order) return null;
  const paidAt = payment.created_at ? new Date(payment.created_at * 1000).toISOString() : new Date().toISOString();
  const verifiedAt = new Date().toISOString();
  const paidTransaction = await persistPaymentPaid(transaction, payment, paidAt, verifiedAt);
  if (!paidTransaction) return null;
  await notifyPaymentStatus(paidTransaction, 'paid', order);
  if (order.fisherman) await refreshFishermanReputation(order.fisherman);
  return paidTransaction;
}

router.post('/auth/register', async (req, res) => {
  try {
    checkOtpRateLimit(req, req.body.email);
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = normalizeOtpEmail(req.body.email);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role === 'fisherman' ? 'fisherman' : req.body.role === 'buyer' ? 'buyer' : '';
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    const location = typeof req.body.location === 'string' ? req.body.location.trim().slice(0, 120) : '';
    if (!name || name.length > 100
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || password.length < 8 || password.length > 128
      || !role) {
      return res.status(400).json({ message: 'Use a valid name and email, role, and password between 8 and 128 characters' });
    }
    const users = await list('users');
    const existingUser = users.find(user => normalizeOtpEmail(user.email) === email);
    const latestFishermanRequest = role === 'fisherman'
      ? await getLatestFishermanRegistrationRequest(email)
      : null;
    const isRejectedFishermanResubmission = role === 'fisherman'
      && existingUser?.role === 'fisherman'
      && latestFishermanRequest?.status === 'rejected';
    if (existingUser && !isRejectedFishermanResubmission) {
      return res.status(409).json({ message: 'Email is already registered' });
    }
    if (phone && users.some(user =>
      user.id !== (isRejectedFishermanResubmission ? existingUser.id : null)
      && String(user.phone || '').trim() === phone)) {
      return res.status(409).json({ message: 'Phone number is already registered' });
    }
    const pendingRequests = role === 'fisherman'
      ? (await list('registrationRequests')).filter(request => request.role === 'fisherman' && request.status === 'pending')
      : [];
    if (pendingRequests.some(request => normalizeOtpEmail(request.email) === email)) {
      return res.status(409).json({ message: 'A registration request is already pending for this email.', status: 'pending' });
    }
    if (phone && pendingRequests.some(request => String(request.phone || '').trim() === phone)) {
      return res.status(409).json({ message: 'Phone number is already used by a pending registration.' });
    }
    const existingPending = await getPendingRegistration(email);
    if (existingPending) {
      if (existingPending.role !== role) {
        return res.status(409).json({ message: 'A different account role already has an email verification in progress.' });
      }
      const elapsed = Date.now() - Date.parse(existingPending.lastSentAt || 0);
      const retryAfter = elapsed >= OTP_RESEND_COOLDOWN_MS ? 0 : Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      return res.status(202).json({
        status: 'pending',
        message: retryAfter > 0
          ? 'Continue with the pending verification. A resend will be available shortly.'
          : 'Continue with the pending verification or resend the code.',
        email,
        role,
        expiresAt: existingPending.expiresAt,
        resendAvailableIn: retryAfter
      });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const otp = generateOtp();
    const now = new Date();
    const pendingId = `pending_${randomUUID()}`;
    try {
      await insert('pendingRegistrations', {
        name,
        email,
        phone,
        location,
        passwordHash,
        role,
        otpHash: hashOtp(email, otp),
        expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
        attempts: 0,
        lastSentAt: now.toISOString()
      }, pendingId);
      await sendOtpEmail({ name, email, otp });
    } catch (error) {
      await remove('pendingRegistrations', pendingId);
      throw error.status ? error : Object.assign(new Error('Could not send the verification email'), { status: 502 });
    }
    return res.status(202).json({
      status: 'pending',
      message: 'Verification code sent.',
      email,
      role,
      expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString()
    });
  } catch (error) {
    if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    res.status(error.status || 400).json({ message: error.message });
  }
});
router.post('/auth/verify-otp', async (req, res) => {
  try {
    const email = normalizeOtpEmail(req.body.email);
    const otp = typeof req.body.otp === 'string' ? req.body.otp.trim() : '';
    if (!email || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ message: 'Provide a valid email and six-digit verification code' });
    }
    const pending = await getPendingRegistration(email);
    if (!pending) return res.status(404).json({ message: 'No pending registration found' });
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      return res.status(410).json({ message: 'Verification code has expired. Request a new code.' });
    }
    if (Number(pending.attempts || 0) >= 5) {
      return res.status(429).json({ message: 'Maximum verification attempts reached. Request a new code.' });
    }
    const result = await consumePendingRegistration({
      email,
      otpHash: hashOtp(email, otp),
      userId: `user_${randomUUID()}`
    });
    if (result.status === 'expired') return res.status(410).json({ message: 'Verification code has expired. Request a new code.' });
    if (result.status === 'locked') return res.status(429).json({ message: 'Maximum verification attempts reached. Request a new code.' });
    if (result.status === 'incorrect') return res.status(400).json({ message: 'Incorrect verification code', remainingAttempts: result.remainingAttempts });
    if (result.status === 'duplicate') return res.status(409).json({ message: 'Email or phone number is already registered or awaiting approval' });
    if (result.status === 'pending_admin') {
      return res.status(202).json({
        status: 'pending_admin',
        role: 'fisherman',
        message: 'Your email has been verified successfully. Your fisherman registration is awaiting admin approval. You will be able to log in once your account is approved.',
        email: result.email || email
      });
    }
    if (result.status !== 'verified') return res.status(400).json({ message: 'Verification could not be completed' });
    const user = await get('users', result.userId);
    if (!user) return res.status(500).json({ message: 'Account creation could not be completed' });
    return res.status(201).json({ token: signUser(user), user: publicUser(user) });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message });
  }
});
router.post('/auth/resend-otp', async (req, res) => {
  try {
    checkOtpRateLimit(req, req.body.email);
    const email = normalizeOtpEmail(req.body.email);
    const pending = await getPendingRegistration(email);
    if (!pending) return res.status(404).json({ message: 'No pending registration found' });
    const elapsed = Date.now() - Date.parse(pending.lastSentAt || 0);
    if (elapsed < OTP_RESEND_COOLDOWN_MS) {
      const retryAfter = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ message: 'Please wait before requesting another code.', retryAfter });
    }
    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();
    const updates = {
      otpHash: hashOtp(email, otp),
      expiresAt,
      attempts: 0,
      lastSentAt: new Date().toISOString(),
      verifiedAt: null,
      consumedAt: null
    };
    if (process.env.TIDEMARKET_DATABASE === 'local' || (!process.env.SUPABASE_URL && !process.env.SUPABASE_SECRET_KEY)) {
      await update('pendingRegistrations', pending.id, updates);
    } else {
      const { error } = await initSupabase().from('pending_registrations')
        .update(updates)
        .eq('id', pending.id);
      if (error) throw error;
    }
    try {
      await sendOtpEmail({ name: pending.name, email, otp });
    } catch (error) {
      if (process.env.TIDEMARKET_DATABASE === 'local' || (!process.env.SUPABASE_URL && !process.env.SUPABASE_SECRET_KEY)) {
        await update('pendingRegistrations', pending.id, { otpHash: pending.otpHash, expiresAt: pending.expiresAt, attempts: pending.attempts, lastSentAt: pending.lastSentAt });
      } else {
        await initSupabase().from('pending_registrations')
          .update({ otpHash: pending.otpHash, expiresAt: pending.expiresAt, attempts: pending.attempts, lastSentAt: pending.lastSentAt })
          .eq('id', pending.id);
      }
      throw error;
    }
    return res.json({ status: 'pending', message: 'A new verification code was sent.', email, expiresAt });
  } catch (error) {
    if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    res.status(error.status || 500).json({ message: error.message });
  }
});
router.post('/auth/forgot-password', async (req, res) => {
  const email = normalizeOtpEmail(req.body?.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  }
  if (!allowPasswordResetRequest(req, email)) {
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  }

  const now = new Date();
  const otp = String(process.env.NODE_ENV === 'test' ? 123456 : randomInt(100000, 1000000));
  const otpId = `password_reset_otp_${randomUUID()}`;
  try {
    const issued = await issuePasswordResetOtp({
      email,
      otpId,
      otpHash: hashPasswordResetOtp(email, otp),
      expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
      now: now.toISOString()
    });
    if (issued.status === 'issued') {
      try {
        await sendOtpEmail({
          name: issued.name || 'there',
          email: issued.email,
          otp,
          purpose: 'password_reset'
        });
      } catch (error) {
        console.error('Password reset email delivery failed:', error.message);
      }
    }
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  } catch (error) {
    console.error('Password reset request failed:', error.message);
    return res.status(503).json({ message: 'Password reset is temporarily unavailable. Please try again later.' });
  }
});

router.post('/auth/resend-reset-otp', async (req, res) => {
  const email = normalizeOtpEmail(req.body?.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  }
  if (!allowPasswordResetRequest(req, email)) {
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  }

  const now = new Date();
  const otp = String(process.env.NODE_ENV === 'test' ? 654321 : randomInt(100000, 1000000));
  const otpId = `password_reset_otp_${randomUUID()}`;
  try {
    const issued = await issuePasswordResetOtp({
      email,
      otpId,
      otpHash: hashPasswordResetOtp(email, otp),
      expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
      now: now.toISOString()
    });
    if (issued.status === 'issued') {
      try {
        await sendOtpEmail({
          name: issued.name || 'there',
          email: issued.email,
          otp,
          purpose: 'password_reset'
        });
      } catch (error) {
        console.error('Password reset email delivery failed:', error.message);
      }
    }
    return res.json({ message: PASSWORD_RESET_RESPONSE, resendAfter: 60 });
  } catch (error) {
    console.error('Password reset resend failed:', error.message);
    return res.status(503).json({ message: 'Password reset is temporarily unavailable. Please try again later.' });
  }
});

router.post('/auth/verify-reset-otp', async (req, res) => {
  const email = normalizeOtpEmail(req.body?.email);
  const otp = typeof req.body?.otp === 'string' ? req.body.otp.trim() : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ message: 'Enter a valid email address and six-digit verification code.' });
  }
  if (!allowPasswordResetVerification(req, email)) {
    return res.status(429).json({ message: 'Too many verification attempts. Request a new code and try again.' });
  }

  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const tokenExpiresAt = new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  try {
    const result = await consumePasswordResetOtp({
      email,
      otpHash: hashPasswordResetOtp(email, otp),
      tokenId: `password_reset_token_${randomUUID()}`,
      tokenHash: hashPasswordResetToken(token),
      tokenExpiresAt,
      now: now.toISOString()
    });
    if (result.status === 'expired') {
      return res.status(410).json({ message: 'This verification code has expired. Request a new code.' });
    }
    if (result.status === 'locked') {
      return res.status(429).json({ message: 'Maximum verification attempts reached. Request a new code.' });
    }
    if (result.status === 'incorrect') {
      return res.status(400).json({
        message: 'Invalid verification code.',
        remainingAttempts: result.remainingAttempts
      });
    }
    if (result.status !== 'verified') {
      return res.status(400).json({ message: 'Invalid or expired verification code.' });
    }
    return res.json({ resetToken: token, expiresAt: tokenExpiresAt });
  } catch (error) {
    console.error('Password reset OTP verification failed:', error.message);
    return res.status(503).json({ message: 'Password reset is temporarily unavailable. Please try again later.' });
  }
});

router.post('/auth/reset-password', async (req, res) => {
  if (!consumePasswordResetLimit(passwordResetCompletionLimits, `ip:${req.ip || 'unknown'}`, 10)) {
    return res.status(429).json({ message: 'Too many password reset attempts. Try again later.' });
  }
  const token = typeof req.body?.resetToken === 'string' ? req.body.resetToken : '';
  const password = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const confirmation = typeof req.body?.confirmNewPassword === 'string' ? req.body.confirmNewPassword : '';
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return res.status(400).json({ message: 'The password reset authorization is invalid or expired.' });
  }
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ message: 'Password must be between 8 and 128 characters.' });
  }
  if (password !== confirmation) {
    return res.status(400).json({ message: 'The passwords do not match.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await resetPasswordWithToken({
      tokenHash: hashPasswordResetToken(token),
      passwordHash,
      now: new Date().toISOString()
    });
    if (result.status === 'expired') {
      return res.status(410).json({ message: 'The password reset authorization has expired. Request a new code.' });
    }
    if (result.status !== 'updated') {
      return res.status(400).json({ message: 'The password reset authorization is invalid or already used.' });
    }
    return res.json({ message: 'Your password has been updated. Please sign in with your new password.' });
  } catch (error) {
    console.error('Password reset failed:', error.message);
    return res.status(503).json({ message: 'Password reset is temporarily unavailable. Please try again later.' });
  }
});

router.post('/auth/login', async (req, res) => {
  let email;
  let attemptReserved = false;
  try {
    email = normalizeOtpEmail(req.body?.email);
    if (!email || typeof req.body?.password !== 'string') {
      return res.status(400).json({ message: 'Email and password are required' });
    }
    if (!beginLoginAttempt(req, email, res)) return;
    attemptReserved = true;
    const user = (await list('users')).find(item => normalizeOtpEmail(item.email) === email);
    if (!user) {
      const request = await getLatestFishermanRegistrationRequest(email);
      if (request && await bcrypt.compare(req.body.password, request.passwordHash)) {
        if (request.status === 'pending') {
          return res.status(403).json({
            message: 'Your fisherman registration is awaiting admin approval.',
            status: 'pending'
          });
        }
        if (request.status === 'rejected') {
          return res.status(403).json({
            message: 'Your fisherman registration was rejected. You may submit a new registration with updated information.',
            status: 'rejected'
          });
        }
      }
      return res.status(401).json({ message: 'Invalid email or password' });
    }
    if (!(await bcrypt.compare(req.body.password, user.passwordHash))) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }
    releaseLoginAttempt(req, email, { successful: true });
    attemptReserved = false;
    if (user.role === 'fisherman') {
      const request = await getLatestFishermanRegistrationRequest(email);
      if (request?.status === 'pending') {
        return res.status(403).json({
          message: 'Your fisherman registration is awaiting admin approval.',
          status: 'pending'
        });
      }
      if (request?.status === 'rejected') {
        return res.status(403).json({
          message: 'Your fisherman registration was rejected. You may submit a new registration with updated information.',
          status: 'rejected'
        });
      }
      if (['pending', 'rejected'].includes(String(user.verificationStatus || '').toLowerCase())) {
        return res.status(403).json({
          message: 'Your fisherman account is not approved.',
          status: String(user.verificationStatus).toLowerCase()
        });
      }
    }
    return res.json({ token: signUser(user), user: publicUser(user) });
  } catch (error) {
    if (attemptReserved) releaseLoginAttempt(req, email);
    console.error('Login failed:', error.message);
    return res.status(500).json({ message: 'Login service failed' });
  }
});
router.get('/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));
router.get('/fisherman/reputation', requireAuth, allow('fisherman'), async (req, res) => {
  const reputation = await getFishermanReputation(req.user.id);
  if (!reputation) return res.status(404).json({ message: 'Fisherman profile not found' });
  res.json(reputation);
});
router.get('/fishermen/:id/reputation', async (req, res) => {
  const summaries = await getPublicReputationSummaries([req.params.id]);
  const reputation = summaries.get(req.params.id);
  if (!reputation) return res.status(404).json({ message: 'Fisherman profile not found' });
  res.json(reputation);
});
router.post('/uploads/image', requireAuth, allow('fisherman'), imageUpload, async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Upload a JPG, PNG, or WEBP fish image' });
  try {
    const uploaded = await uploadFishImage(req.file.buffer, req.file.mimetype, req.user.id);
    res.status(201).json(uploaded);
  } catch (error) {
    console.error('Fish image upload failed:', error);
    res.status(502).json({ message: 'Could not store the fish image' });
  }
});
router.post('/fish-detection', limitFishDetection, imageUpload, async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Upload a JPG, PNG, or WEBP fish image' });
  const script = resolve(projectRoot, 'predict.py');
  const model = resolve(projectRoot, 'server/models/fish_classifier.keras');
  const labels = resolve(projectRoot, 'server/models/fish_labels.json');
  const temporaryPath = path.join(os.tmpdir(), `tidemarket-detect-${randomUUID()}${req.file.mimetype === 'image/png' ? '.png' : req.file.mimetype === 'image/webp' ? '.webp' : '.jpg'}`);
  try {
    fs.writeFileSync(temporaryPath, req.file.buffer);
    const modelIsPointer = fs.existsSync(model) && fs.statSync(model).size < 256 && fs.readFileSync(model, 'utf8').startsWith('version https://git-lfs.github.com/spec/v1');
    if (!fs.existsSync(model) || modelIsPointer) {
      return res.status(503).json({ message: 'Species identification is not set up: the fish classifier model weights are missing. Install the model file and Python/TensorFlow requirements to enable photo detection.' });
    }
    const { stdout } = await execFileAsync(process.env.PYTHON_EXECUTABLE || 'python', [script, '--image', temporaryPath, '--model', model, '--labels', labels], {
      cwd: projectRoot,
      timeout: 120000,
      maxBuffer: 1024 * 1024
    });
    res.json(JSON.parse(stdout.trim()));
  } catch (error) {
    if (error.code === 'ENOENT' || /No module named ['"]?tensorflow/i.test(error.stderr || '')) {
      return res.status(503).json({ message: 'Species identification is not set up: install Python, TensorFlow, and the fish classifier model weights.' });
    }
    console.error('Fish image detection failed:', error.stderr || error.message);
    res.status(500).json({ message: 'Could not identify species from this image. Try a clear photo of one fish.' });
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
});
router.get('/market/trends', async (req, res) => {
  const requestedDays = Number(req.query.days || 7);
  if (![7, 30].includes(requestedDays)) return res.status(400).json({ message: 'Trend range must be 7 or 30 days' });

  const listings = await list('listings');
  const auctions = await list('auctions');
  const bids = await list('bids');
  const orders = await list('orders');
  const startTime = Date.now() - requestedDays * 86400000;
  const points = buildMarketTrendPoints({ listings, auctions, bids, orders, startTime });
  res.json({ days: requestedDays, generatedAt: new Date().toISOString(), points });
});
router.get('/demand/forecast', requireAuth, allow('buyer', 'fisherman'), async (req, res) => {
  try {
    res.json(await demandSnapshot(req, { fisherman: req.user.role === 'fisherman', buyer: req.user.role === 'buyer' }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.get('/demand/trending', requireAuth, allow('buyer'), async (req, res) => {
  try {
    const snapshot = await demandSnapshot(req, { buyer: true });
    res.json({
      asOf: snapshot.asOf,
      model: snapshot.model,
      dataAvailability: snapshot.dataAvailability,
      buyerLocation: snapshot.buyerLocation || '',
      trending: snapshot.mostDemanded,
      increasing: snapshot.increasing,
      decreasing: snapshot.decreasing,
      locationBreakdown: snapshot.locationBreakdown,
      disclaimer: snapshot.disclaimer
    });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.get('/demand/buyer', requireAuth, allow('buyer'), async (req, res) => {
  try {
    res.json(await demandSnapshot(req, { buyer: true }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.get('/demand/fisherman', requireAuth, allow('fisherman'), async (req, res) => {
  try {
    res.json(await demandSnapshot(req, { fisherman: true }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.post('/price-predictions/preview', requireAuth, allow('buyer', 'fisherman'), async (req, res) => {
  try {
    normalizePredictionInput(req.body);
    res.json(await makePricePrediction(req.body, { userId: req.user.id, role: req.user.role, save: false }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.post('/price-predictions', requireAuth, allow('buyer', 'fisherman'), async (req, res) => {
  try {
    normalizePredictionInput(req.body);
    res.status(201).json(await makePricePrediction(req.body, { userId: req.user.id, role: req.user.role }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.get('/price-predictions', requireAuth, allow('buyer', 'fisherman'), async (req, res) => {
  const predictions = (await list('pricePredictions'))
    .filter(item => item.requestedBy === req.user.id)
    .sort((left, right) => Date.parse(right.createdAt || 0) - Date.parse(left.createdAt || 0))
    .slice(0, 100)
    .map(({ requestedBy, ...item }) => item);
  res.json(predictions);
});
router.get('/listings', async (req, res) => {
  let items = (await list('listings')).filter(item => ['available', 'auction'].includes(item.status));
  if (req.query.quality) items = items.filter(item => item.quality === req.query.quality);
  if (req.query.fishType) items = items.filter(item => item.fishType === req.query.fishType);
  if (req.query.q) items = items.filter(item => `${item.fishType} ${item.location}`.toLowerCase().includes(req.query.q.toLowerCase()));
  items = sortNewest(items);
  const reputations = await getPublicReputationSummaries(items.map(item => item.fisherman));
  res.json(await Promise.all(items.map(item => listingView(item, reputations.get(item.fisherman)))));
});
router.get('/listings/:id', async (req, res) => {
  const item = await get('listings', req.params.id);
  if (!item || item.status === 'removed') return res.status(404).json({ message: 'Listing not found' });
  const reputations = await getPublicReputationSummaries([item.fisherman]);
  res.json(await listingView(item, reputations.get(item.fisherman)));
});
router.post('/listings', requireAuth, allow('fisherman'), async (req, res) => {
  const fishType = typeof req.body.fishType === 'string' ? req.body.fishType.trim() : '';
  const quantity = Number(req.body.quantity);
  const quality = req.body.quality || 'Good';
  const size = req.body.size || 'Medium';
  const location = typeof req.body.location === 'string' ? req.body.location.trim() : '';
  const freshness = req.body.freshness || 'fresh';
  const expectedPrice = Number(req.body.expectedPrice);
  const salePrice = Number(req.body.salePrice ?? req.body.expectedPrice);
  const saleMode = req.body.saleMode || 'sale';
  const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
  const imageUrl = typeof req.body.imageUrl === 'string' ? req.body.imageUrl : undefined;
  const imagePath = typeof req.body.storagePath === 'string' ? req.body.storagePath : undefined;
  const requestId = req.body.requestId;
  if (!FISH_TYPES.includes(fishType) || !Number.isFinite(quantity) || quantity <= 0
    || !QUALITIES.includes(quality) || !SIZES.includes(size) || !location
    || location.length > 120 || !validMoney(expectedPrice) || !validMoney(salePrice)
    || !['sale', 'bid'].includes(saleMode) || description.length > 1000) {
    return res.status(400).json({ message: 'Provide a supported fish type, positive quantity and price, quality, size, and location' });
  }
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId))) {
    return res.status(400).json({ message: 'Invalid listing request ID' });
  }

  let pricePrediction;
  try {
    pricePrediction = await makePricePrediction({
      fishType, quantity, quality, size, location, freshness
    }, { userId: req.user.id, role: req.user.role, save: false });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
  const fields = {
    fisherman: req.user.id,
    fishType,
    quantity,
    quality,
    size,
    location,
    freshness,
    expectedPrice,
    salePrice,
    saleMode,
    description,
    ...(imageUrl ? { imageUrl } : {}),
    imageVerification: 'pending',
    predictedLow: pricePrediction.minimumPerKg,
    predictedHigh: pricePrediction.maximumPerKg,
    pricePrediction: {
      estimatePerKg: pricePrediction.estimatePerKg,
      minimumPerKg: pricePrediction.minimumPerKg,
      maximumPerKg: pricePrediction.maximumPerKg,
      estimatedTotal: pricePrediction.estimatedTotal,
      reliability: pricePrediction.reliability,
      model: pricePrediction.model,
      trend: pricePrediction.trend,
      factors: pricePrediction.factors,
      asOf: pricePrediction.asOf,
      disclaimer: pricePrediction.disclaimer
    },
    status: 'available'
  };
  let listing;
  if (requestId) {
    const id = `listing_${createHash('sha256').update(`${req.user.id}:${requestId}`).digest('hex')}`;
    const now = new Date().toISOString();
    const result = await transact('listings', id, current => current ? undefined : {
      ...fields,
      createdAt: now,
      updatedAt: now
    });
    listing = result.value || await get('listings', id);
    if (!result.committed) {
      const sameRequest = listing?.fisherman === req.user.id
        && ['fishType', 'quantity', 'quality', 'size', 'location', 'freshness', 'expectedPrice', 'salePrice', 'saleMode', 'description']
          .every(key => listing[key] === fields[key])
        && (listing.imageUrl || undefined) === fields.imageUrl;
      if (!sameRequest) return res.status(409).json({ message: 'This listing request ID was already used' });
      return res.status(200).json({ ...listing, duplicate: true });
    }
    listing = { id, ...listing };
  } else {
    listing = await insert('listings', fields);
  }
  if (imageUrl && imagePath) {
    await insert('listingImages', {
      listing: listing.id,
      storagePath: imagePath,
      imageUrl,
      position: 0,
      contentType: 'image',
      isPrimary: true
    });
  }
  res.status(201).json(listing);
});
router.get('/fisherman/listings', requireAuth, allow('fisherman'), async (req, res) => {
  const listings = sortNewest(where(await list('listings'), { fisherman: req.user.id }));
  const reputations = await getPublicReputationSummaries([req.user.id]);
  res.json(await Promise.all(listings.map(item => listingView(item, reputations.get(req.user.id)))));
});
router.get('/fisherman/sales', requireAuth, allow('fisherman'), async (req, res) => { const orders = sortNewest(where(await list('orders'), { fisherman: req.user.id })); const listings = await list('listings'); res.json(orders.map(order => ({ ...fishermanOrderView(order, listings.find(item => item.id === order.listing) || null), listingDetails: listings.find(item => item.id === order.listing) || null }))); });
router.patch('/listings/:id', requireAuth, allow('fisherman'), async (req, res) => {
  const listing = await get('listings', req.params.id);
  if (!listing || listing.fisherman !== req.user.id) return res.status(404).json({ message: 'Listing not found' });
  const hasPrice = Object.hasOwn(req.body, 'price');
  const hasQuantity = Object.hasOwn(req.body, 'quantity');
  const hasFreshness = Object.hasOwn(req.body, 'freshness');
  if (!hasPrice && !hasQuantity && !hasFreshness || Object.keys(req.body).some(key => !['price', 'quantity', 'freshness'].includes(key))) {
    return res.status(400).json({ message: 'Update only the listing price, quantity, or reported freshness' });
  }
  if (listing.status !== 'available' || listing.saleMode === 'bid'
    || (await list('auctions')).some(auction => auction.listing === listing.id)) {
    return res.status(409).json({ message: 'Only available fixed-price listings can be changed' });
  }
  const changes = {};
  if (hasPrice) {
    const price = Number(req.body.price);
    if (!validMoney(price)) return res.status(400).json({ message: 'Price must be a positive amount with at most two decimal places' });
    changes.expectedPrice = price;
    changes.salePrice = price;
  }
  if (hasQuantity) {
    const quantity = Number(req.body.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ message: 'Quantity must be greater than zero' });
    changes.quantity = quantity;
  }
  if (hasFreshness) {
    if (typeof req.body.freshness !== 'string') return res.status(400).json({ message: 'Choose a supported freshness level' });
    try {
      normalizePredictionInput({ ...listing, ...changes, freshness: req.body.freshness });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ message: error.message });
      throw error;
    }
    changes.freshness = req.body.freshness;
  }
  if (hasQuantity || hasFreshness) {
    const prediction = await makePricePrediction({
      ...listing,
      ...changes,
      fishType: listing.fishType,
      location: listing.location,
      quantity: changes.quantity ?? listing.quantity,
      freshness: changes.freshness ?? listing.freshness ?? 'fresh'
    }, { userId: req.user.id, role: req.user.role, save: false });
    changes.predictedLow = prediction.minimumPerKg;
    changes.predictedHigh = prediction.maximumPerKg;
    changes.pricePrediction = {
      estimatePerKg: prediction.estimatePerKg,
      minimumPerKg: prediction.minimumPerKg,
      maximumPerKg: prediction.maximumPerKg,
      estimatedTotal: prediction.estimatedTotal,
      reliability: prediction.reliability,
      model: prediction.model,
      trend: prediction.trend,
      factors: prediction.factors,
      asOf: prediction.asOf,
      disclaimer: prediction.disclaimer
    };
  }
  res.json(await update('listings', listing.id, changes));
});
router.delete('/listings/:id', requireAuth, allow('fisherman'), async (req, res) => { const listing = await get('listings', req.params.id); if (!listing || listing.fisherman !== req.user.id) return res.status(404).json({ message: 'Listing not found' }); const linkedOrder = (await list('orders')).find(order => order.listing === listing.id); if (linkedOrder || ['sold', 'auction'].includes(listing.status)) return res.status(409).json({ message: 'This listing cannot be deleted because it has an active bid or sale record.' }); const auction = (await list('auctions')).find(item => item.listing === listing.id); if (auction) await remove('auctions', auction.id); await remove('listings', listing.id); res.json({ message: 'Listing deleted' }); });
router.post('/listings/:id/auction', requireAuth, allow('fisherman'), async (req, res) => {
  const listing = await get('listings', req.params.id);
  if (!listing || listing.fisherman !== req.user.id || listing.status !== 'available') return res.status(400).json({ message: 'Listing is unavailable' });
  const startPrice = Number(req.body.startPrice);
  const minimumIncrement = Number(req.body.minimumIncrement || 10);
  const startTime = Date.parse(req.body.startTime);
  const endTime = Date.parse(req.body.endTime);
  if (!Number.isFinite(startPrice) || startPrice <= 0 || !Number.isSafeInteger(Math.round(startPrice * 100))
    || Math.abs(startPrice * 100 - Math.round(startPrice * 100)) >= 1e-7
    || !Number.isFinite(minimumIncrement) || minimumIncrement <= 0
    || !Number.isSafeInteger(Math.round(minimumIncrement * 100))
    || Math.abs(minimumIncrement * 100 - Math.round(minimumIncrement * 100)) >= 1e-7) {
    return res.status(400).json({ message: 'Starting price and minimum increment must be positive amounts with at most two decimal places' });
  }
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime < Date.now() - 60_000 || endTime <= Date.now() || endTime <= startTime) {
    return res.status(400).json({ message: 'Auction start and end times are invalid' });
  }
  const auction = await createAuctionForListing(listing.id, {
    listing: listing.id,
    startPrice,
    currentPrice: startPrice,
    currentBidder: null,
    bidCount: 0,
    minimumIncrement,
    startTime: new Date(startTime).toISOString(),
    endTime: new Date(endTime).toISOString(),
    status: 'scheduled',
    bidderOffers: {},
    autoBids: {},
    offerSequence: 0,
    bidHistory: {},
    processedRequests: {}
  });
  if (!auction) return res.status(409).json({ message: 'Listing is no longer available for auction' });
  res.status(201).json(publicAuction(auction));
});
router.get('/auctions/:id', async (req, res) => {
  let auction = await get('auctions', req.params.id);
  if (!auction) return res.status(404).json({ message: 'Auction not found' });
  auction = await refreshAuction(auction);
  const listing = await get('listings', auction.listing);
  if (!listing || listing.status === 'removed') return res.status(404).json({ message: 'This listing is no longer available' });
  const legacyBids = sortAmount(where(await list('bids'), { auction: auction.id }));
  const sourceBids = Object.values(auction.bidHistory || {}).length
    ? Object.values(auction.bidHistory)
    : legacyBids;
  const bidders = new Map();
  for (const bid of sourceBids) {
    const buyer = await get('users', bid.buyer);
    bidders.set(bid.buyer, buyer ? { id: buyer.id, name: buyer.name || 'Buyer' } : { id: bid.buyer, name: 'Buyer' });
  }
  const bids = [...sourceBids]
    .map(bid => ({ ...bid, buyer: bidders.get(bid.buyer) }))
    .sort((left, right) => Date.parse(right.createdAt || 0) - Date.parse(left.createdAt || 0));
  const leader = auction.currentBidder ? bidders.get(auction.currentBidder) || await get('users', auction.currentBidder) : null;
  const reputations = await getPublicReputationSummaries([listing.fisherman]);
  res.json({
    auction: {
      ...publicAuction(auction),
      currentBidder: leader ? { id: leader.id, name: leader.name } : null,
      minimumBid: minimumBidFor(auction)
    },
    listing: await listingView(listing, reputations.get(listing.fisherman)),
    bids,
    activeBidderCount: auctionBidderIds(auction, legacyBids).length
  });
});
router.get('/auctions/:id/insights', requireAuth, allow('buyer'), async (req, res) => {
  const auction = await get('auctions', req.params.id);
  if (!auction) return res.status(404).json({ message: 'Auction not found' });
  const listing = await get('listings', auction.listing);
  if (!listing || listing.status === 'removed') return res.status(404).json({ message: 'This listing is no longer available' });
  const [auctions, listings, bids, orders] = await Promise.all(['auctions', 'listings', 'bids', 'orders'].map(list));
  const listingById = new Map(listings.map(item => [item.id, item]));
  const auctionsById = new Map(auctions.map(item => [item.id, item]));
  const verifiedSales = orders.flatMap(order => {
    const soldListing = listingById.get(order.listing);
    const soldAuction = auctionsById.get(order.auction);
    const quantity = Number(order.quantity || soldListing?.quantity);
    const amount = Number(order.amount);
    if (!isVerifiedPaidOrder(order, soldListing) || !soldAuction || soldAuction.status !== 'completed'
      || !soldListing || !Number.isFinite(quantity) || quantity <= 0
      || !Number.isFinite(amount) || amount <= 0) return [];
    return [{
      auctionId: soldAuction.id,
      fishType: soldListing.fishType,
      pricePerKg: amount / quantity
    }];
  });
  const auctionBids = Object.values(auction.bidHistory || {}).length
    ? Object.values(auction.bidHistory)
    : where(bids, { auction: auction.id });
  const insights = buildAuctionInsights({ auction, listing, bids: auctionBids, verifiedSales });
  const [priceEstimate, demandSnapshot] = await Promise.all([
    makePricePrediction({
      fishType: listing.fishType,
      quantity: listing.quantity,
      quality: listing.quality || 'Good',
      size: listing.size || 'Medium',
      freshness: listing.freshness || 'fresh',
      location: listing.location || ''
    }, { save: false }),
    Promise.resolve(buildDemandInsights({
      orders,
      listings,
      auctions,
      bids,
      filters: { fishType: listing.fishType, location: listing.location || '' }
    }))
  ]);
  const speciesDemand = demandSnapshot.species.find(item => item.fishType === listing.fishType) || null;
  res.json({
    ...insights,
    priceEstimate: {
      estimatePerKg: priceEstimate.estimatePerKg,
      minimumPerKg: priceEstimate.minimumPerKg,
      maximumPerKg: priceEstimate.maximumPerKg,
      reliability: priceEstimate.reliability,
      confidence: priceEstimate.confidence,
      disclaimer: priceEstimate.disclaimer
    },
    demand: speciesDemand ? {
      trend: speciesDemand.trend,
      next7Days: speciesDemand.forecast.next7Days,
      dataAvailability: demandSnapshot.dataAvailability.status,
      disclaimer: demandSnapshot.disclaimer
    } : {
      trend: null,
      next7Days: null,
      dataAvailability: 'insufficient_data',
      disclaimer: demandSnapshot.disclaimer
    }
  });
});
router.get('/auctions/:id/chat', requireAuth, async (req, res) => {
  const auction = await get('auctions', req.params.id);
  const listing = auction && await get('listings', auction.listing);
  if (!auction || !listing || listing.status === 'removed') return res.status(404).json({ message: 'Auction not found' });
  if (req.user.role !== 'buyer' && !(req.user.role === 'fisherman' && listing.fisherman === req.user.id)) {
    return res.status(403).json({ message: 'Only buyers and the listing fisherman can view auction chat' });
  }
  const messages = sortNewest((await list('auctionMessages')).filter(message =>
    message.auction === auction.id && message.status !== 'hidden')).slice(0, 100);
  const authors = new Map();
  for (const id of new Set(messages.map(message => message.author))) {
    const user = await get('users', id);
    authors.set(id, user?.name || 'Marketplace member');
  }
  res.json(messages.reverse().map(message => ({
    id: message.id,
    authorName: authors.get(message.author),
    authorRole: message.authorRole,
    content: message.content,
    createdAt: message.createdAt,
    isMine: message.author === req.user.id
  })));
});
router.post('/auctions/:id/chat', requireAuth, async (req, res) => {
  const auction = await get('auctions', req.params.id);
  const listing = auction && await get('listings', auction.listing);
  if (!auction || !listing || listing.status === 'removed') return res.status(404).json({ message: 'Auction not found' });
  if (req.user.role !== 'buyer' && !(req.user.role === 'fisherman' && listing.fisherman === req.user.id)) {
    return res.status(403).json({ message: 'Only buyers and the listing fisherman can post in auction chat' });
  }
  if (['completed', 'cancelled'].includes(auction.status) || Date.parse(auction.endTime) <= Date.now()) {
    return res.status(409).json({ message: 'Auction chat is closed' });
  }
  const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  if (!content || content.length > 500 || /[\w.+-]+@[\w.-]+\.[A-Z]{2,}/i.test(content)
    || content.replace(/\D/g, '').length >= 10) {
    return res.status(400).json({ message: 'Enter a message up to 500 characters. Contact details are not allowed.' });
  }
  const rateKey = createHash('sha256').update(`${auction.id}:${req.user.id}`).digest('hex');
  const now = Date.now();
  const rateLimit = await transact('auctionChatRateLimits', rateKey, current => {
    if (current && now - Number(current.lastMessageAt || 0) < 1500) return current;
    return { lastMessageAt: now };
  });
  if (!rateLimit.committed) return res.status(429).json({ message: 'Please wait a moment before sending another message' });
  const message = await insert('auctionMessages', {
    auction: auction.id,
    author: req.user.id,
    authorRole: req.user.role,
    content,
    status: 'published'
  });
  res.status(201).json({
    id: message.id,
    authorName: req.user.name || 'Marketplace member',
    authorRole: req.user.role,
    content: message.content,
    createdAt: message.createdAt,
    isMine: true
  });
});
router.post('/auctions/:id/chat/:messageId/report', requireAuth, allow('buyer'), async (req, res) => {
  const message = await get('auctionMessages', req.params.messageId);
  if (!message || message.auction !== req.params.id || message.author === req.user.id) {
    return res.status(404).json({ message: 'Message not found' });
  }
  const reportId = createHash('sha256').update(`${message.id}:${req.user.id}`).digest('hex');
  const result = await transact('auctionMessageReports', reportId, current => current || {
    auction: message.auction,
    message: message.id,
    reporter: req.user.id,
    reason: typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '',
    status: 'pending'
  });
  if (!result.committed) return res.status(409).json({ message: 'You already reported this message' });
  res.status(201).json({ message: 'Report submitted for admin review' });
});
router.post('/auctions/:id/bids', requireAuth, allow('buyer'), async (req, res) => {
  const auction = await get('auctions', req.params.id);
  if (!auction) return res.status(404).json({ message: 'Auction not found' });
  const listing = await get('listings', auction.listing);
  if (!listing || listing.status === 'removed') return res.status(404).json({ message: 'This listing is no longer available' });
  const amount = Number(req.body.amount);
  if (listing.fisherman === req.user.id) return res.status(403).json({ message: 'You cannot bid on your own listing' });
  const requestId = typeof req.body.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(req.body.requestId) ? req.body.requestId : randomUUID();
  const result = await submitAuctionOffer({ auction, amount, buyerId: req.user.id, mode: 'manual', requestId });
  if (result.error) return res.status(400).json({ message: result.error });
  res.status(201).json(result.response);
});
router.post('/auctions/:id/automatic-bidding', requireAuth, allow('buyer'), async (req, res) => {
  const auction = await get('auctions', req.params.id);
  if (!auction) return res.status(404).json({ message: 'Auction not found' });
  const listing = await get('listings', auction.listing);
  if (!listing || listing.status === 'removed') return res.status(404).json({ message: 'This listing is no longer available' });
  if (listing.fisherman === req.user.id) return res.status(403).json({ message: 'You cannot bid on your own listing' });
  const quantity = Number(listing.quantity);
  const hasBudget = req.body.totalBudget !== undefined && req.body.totalBudget !== '';
  const totalBudget = hasBudget ? Number(req.body.totalBudget) : null;
  const budgetIsValid = Number.isFinite(totalBudget) && totalBudget > 0
    && Number.isSafeInteger(Math.round(totalBudget * 100))
    && Math.abs(totalBudget * 100 - Math.round(totalBudget * 100)) < 1e-7;
  if (hasBudget && (!budgetIsValid || !Number.isFinite(quantity) || quantity <= 0)) {
    return res.status(400).json({ message: 'Enter a valid total budget for this listing' });
  }
  const maxByBudget = hasBudget ? Math.floor(totalBudget / quantity * 100) / 100 : null;
  const requestedMax = req.body.maxAmount === undefined || req.body.maxAmount === ''
    ? maxByBudget
    : Number(req.body.maxAmount);
  if (!Number.isFinite(requestedMax) || requestedMax <= 0) {
    return res.status(400).json({ message: 'Enter a valid maximum bid per kg or a total budget' });
  }
  const maxAmount = hasBudget ? Math.min(requestedMax, maxByBudget) : requestedMax;
  if (hasBudget && maxAmount * quantity > totalBudget + 1e-7) {
    return res.status(400).json({ message: 'Maximum bid exceeds the total budget' });
  }
  const requestId = typeof req.body.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(req.body.requestId) ? req.body.requestId : randomUUID();
  const result = await submitAuctionOffer({ auction, amount: maxAmount, totalBudget, buyerId: req.user.id, mode: 'automatic', requestId });
  if (result.error) return res.status(400).json({ message: result.error });
  if (!result.response.duplicate) {
    try {
      await insert('notifications', {
        user: req.user.id,
        auction: auction.id,
        type: 'automatic_bidding_activated',
        title: 'Automatic bidding activated',
        message: hasBudget
          ? `Automatic bidding is active within your private total budget of ₹${totalBudget.toLocaleString()} (up to ₹${maxAmount.toLocaleString()}/kg).`
          : `Automatic bidding is active up to your private limit of ₹${maxAmount.toLocaleString()}/kg.`,
        read: false
      }, `automatic_${requestId}_${req.user.id}`);
    } catch (error) {
      console.error(`Automatic-bidding notification failed for ${req.user.id}:`, error);
    }
  }
  res.status(201).json(result.response);
});
router.get('/auctions/:id/automatic-bidding', requireAuth, allow('buyer'), async (req, res) => {
  const auction = await get('auctions', req.params.id);
  if (!auction) return res.status(404).json({ message: 'Auction not found' });
  const automaticBid = auction.autoBids?.[req.user.id];
  res.json({
    enabled: Boolean(automaticBid),
    maxAmount: automaticBid?.amount || null,
    ...(automaticBid?.totalBudget ? { totalBudget: automaticBid.totalBudget } : {})
  });
});
router.delete('/auctions/:id/automatic-bidding', requireAuth, allow('buyer'), async (req, res) => {
  const initialAuction = await get('auctions', req.params.id);
  if (!initialAuction) return res.status(404).json({ message: 'Auction not found' });
  const legacyBids = where(await list('bids'), { auction: req.params.id });
  const bidId = randomUUID();
  let operation = null;
  let closed = false;
  const result = await transact('auctions', req.params.id, current => {
    if (!current) return;
    if (['completed', 'cancelled'].includes(current.status) || Date.parse(current.endTime) <= Date.now()) {
      closed = true;
      return;
    }
    const state = legacyAuctionState(current, legacyBids);
    const autoBids = { ...(state.autoBids || {}) };
    const bidderOffers = { ...(state.bidderOffers || {}) };
    const existing = autoBids[req.user.id];
    if (!existing) return state;
    delete autoBids[req.user.id];
    bidderOffers[req.user.id] = {
      amount: Number(state.currentPrice || state.startPrice),
      source: 'manual',
      sequence: bidderOffers[req.user.id]?.sequence || Number(state.offerSequence || 0) + 1,
      createdAt: bidderOffers[req.user.id]?.createdAt || existing.createdAt
    };
    operation = recalculateAuctionOffers({ ...state, autoBids, bidderOffers }, bidId);
    return operation.auction;
  });
  if (closed) return res.status(409).json({ message: 'Automatic bidding cannot be changed after this auction closes' });
  if (!result.value) return res.status(404).json({ message: 'Auction not found' });
  const removedBid = operation?.bid;
  if (removedBid) {
    const risk = assessBidRisk(removedBid, [...legacyBids, removedBid], result.value);
    try {
      await insert('bids', { ...removedBid, riskReviewNeeded: risk.reviewNeeded, riskFlags: risk.flags }, removedBid.id);
      await notifyBidParticipants({
        auction: result.value,
        bid: removedBid,
        previousBidder: operation.previousBidder,
        actorId: req.user.id,
        legacyBids,
        extended: false
      });
    } catch (error) {
      console.error(`Automatic-bidding shutdown update failed for ${removedBid.id}:`, error);
    }
  }
  res.json({ enabled: false, ...(removedBid ? { bid: removedBid } : {}) });
});
router.patch('/auctions/:id/close', requireAuth, allow('fisherman'), async (req, res) => {
  const auction = await get('auctions', req.params.id);
  const listing = auction && await get('listings', auction.listing);
  if (!auction || !listing || listing.fisherman !== req.user.id) return res.status(404).json({ message: 'Auction not found' });
  if (['completed', 'cancelled'].includes(auction.status)) return res.json(await refreshAuction(auction));
  const endTime = new Date().toISOString();
  await transact('auctions', auction.id, current => {
    if (!current || ['completed', 'cancelled'].includes(current.status)) return;
    return { ...current, endTime };
  });
  const completedAuction = await refreshAuction({ ...auction, endTime });
  const winner = completedAuction.winner ? await get('users', completedAuction.winner) : null;
  res.json({ ...publicAuction(completedAuction), winnerName: winner?.name || null });
});
router.get('/bid-monitoring', requireAuth, allow('fisherman', 'admin'), async (req, res) => {
  const [auctions, listings, bids, users] = await Promise.all(['auctions', 'listings', 'bids', 'users'].map(list));
  const listingById = new Map(listings.map(item => [item.id, item]));
  const userById = new Map(users.map(item => [item.id, sanitizeUser(item)]));
  const visibleAuctions = auctions.filter(auction => {
    const listing = listingById.get(auction.listing);
    return req.user.role === 'admin' || listing?.fisherman === req.user.id;
  });
  res.json(visibleAuctions.map(auction => {
    const auctionBids = where(bids, { auction: auction.id });
    const listing = listingById.get(auction.listing);
    return {
      id: auction.id,
      status: auction.status,
      endTime: auction.endTime,
      winner: auction.winner || null,
      winnerName: userById.get(auction.winner)?.name || null,
      winningBid: Number(auction.winningBid || 0),
      listing: listing ? {
        id: listing.id,
        fishType: listing.fishType,
        quantity: Number(listing.quantity || 0),
        location: listing.location
      } : null,
      activity: analyzeAuctionActivity(auctionBids),
      bids: sortNewest(auctionBids).map(bid => {
        const risk = assessBidRisk(bid, auctionBids, auction);
        const flags = bid.riskFlags?.length ? bid.riskFlags : risk.flags;
        return {
          ...bid,
          buyer: userById.get(bid.buyer) ? { id: bid.buyer, name: userById.get(bid.buyer).name } : { id: bid.buyer, name: 'Unknown buyer' },
          riskReviewNeeded: Boolean(bid.riskReviewNeeded || risk.reviewNeeded),
          riskFlags: flags
        };
      })
    };
  }).sort((a, b) => new Date(b.endTime || 0) - new Date(a.endTime || 0)));
});
router.get('/orders', requireAuth, async (req, res) => { const key = req.user.role === 'buyer' ? 'buyer' : req.user.role === 'fisherman' ? 'fisherman' : null; const orders = key ? where(await list('orders'), { [key]: req.user.id }) : await list('orders'); if (req.user.role !== 'fisherman') return res.json(sortNewest(orders)); const listings = await list('listings'); res.json(sortNewest(orders).map(order => fishermanOrderView(order, listings.find(item => item.id === order.listing) || null))); });
router.get('/orders/:id/invoice', requireAuth, allow('buyer', 'admin'), async (req, res) => {
  const order = await get('orders', req.params.id);
  if (!order || (req.user.role === 'buyer' && order.buyer !== req.user.id)) {
    return res.status(404).json({ message: 'Order not found' });
  }
  if (order.demo) return res.status(409).json({ message: 'Practice orders do not have payment receipts' });
  if (!['paid', 'refunded'].includes(order.paymentStatus)) {
    return res.status(409).json({ message: 'A receipt is available only for a verified payment' });
  }
  const payment = (await list('payments')).find(item => item.order === order.id
    && ['paid', 'refunded'].includes(item.status)
    && ['upi', 'razorpay'].includes(item.gateway)
    && !item.demo
    && Number(item.amount) === Number(order.amount));
  if (!payment) return res.status(409).json({ message: 'A receipt is available only for a verified payment' });
  const [buyer, fisherman, listing] = await Promise.all([
    get('users', order.buyer),
    get('users', order.fisherman),
    get('listings', order.listing)
  ]);
  const pdf = createPaymentReceiptPdf({ order, payment, buyer, fisherman, listing });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="TideMarket-Receipt-${order.id.replace(/[^A-Za-z0-9_-]/g, '_')}.pdf"`,
    'Content-Length': pdf.length,
    'Cache-Control': 'private, no-store'
  });
  res.send(pdf);
});
function paymentStatusView(payment) {
  return {
    transactionId: payment.id,
    orderNumber: payment.orderNumber,
    amount: Number(payment.amount),
    currency: payment.currency || 'INR',
    gateway: payment.gateway,
    status: payment.status,
    paymentMethod: payment.paymentMethod || null,
    createdAt: payment.createdAt || null,
    paidAt: payment.paidAt || null,
    verifiedAt: payment.verifiedAt || null,
    failureReason: payment.failureReason || null
  };
}

function razorpayPaymentMatchesOrder(transaction, payment) {
  return payment?.order_id === transaction.gatewayOrderId
    && Number(payment.amount) === Math.round(Number(transaction.amount) * 100)
    && payment.currency === 'INR';
}

async function validateRazorpayOrder(order, buyerId) {
  if (!order || order.buyer !== buyerId) return { status: 'not_found' };
  if (order.paymentStatus === 'paid') return { status: 'already_paid' };
  if (!['pending', 'failed'].includes(order.paymentStatus || 'pending')
    || ['cancelled', 'canceled', 'expired'].includes(order.orderStatus)) {
    return { status: 'ineligible' };
  }
  if (order.purchaseType === 'buyout') {
    const listing = await get('listings', order.listing);
    return listing?.saleMode === 'sale' && listing.status === 'reserved' && listing.reservedBy === buyerId
      ? { status: 'eligible' }
      : { status: 'ineligible' };
  }
  if (order.purchaseType === 'auction') {
    const auction = await get('auctions', order.auction);
    if (!auction) return { status: 'ineligible' };
    const settled = await refreshAuction(auction);
    return settled.status === 'completed' && settled.winner === buyerId
      ? { status: 'eligible' }
      : { status: 'ineligible' };
  }
  return { status: 'ineligible' };
}

router.post('/payments/razorpay/webhook', async (req, res) => {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) return res.status(503).json({ message: 'Razorpay webhook secret is not configured' });
  const signature = req.get('x-razorpay-signature');
  if (!verifyRazorpayWebhookSignature(req.body, signature)) return res.status(400).json({ message: 'Razorpay webhook signature could not be verified' });

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ message: 'Invalid Razorpay webhook payload' });
  }
  if (['refund.processed', 'refund.failed'].includes(event.event)) {
    const refundEvent = event.payload?.refund?.entity;
    if (!refundEvent?.id || !refundEvent.payment_id) {
      return res.status(400).json({ message: 'Razorpay refund event is missing its payment or refund ID' });
    }
    const refunds = await list('refunds');
    let refund = refunds.find(item => item.gatewayRefundId === refundEvent.id
      || item.id === refundEvent.notes?.tidemarket_refund_id);
    if (!refund) {
      const payment = (await list('payments')).find(item => item.gatewayPaymentId === refundEvent.payment_id);
      refund = refunds.find(item => item.payment === payment?.id && ['processing', 'pending'].includes(item.status));
    }
    if (!refund || !['processing', 'pending'].includes(refund.status)) {
      return res.status(202).json({ received: true, ignored: true });
    }
    const payment = await get('payments', refund.payment);
    const expectedStatus = event.event === 'refund.processed' ? 'processed' : 'failed';
    const expectedAmount = Math.round(Number(refund.amount) * 100);
    if (!payment || payment.gatewayPaymentId !== refundEvent.payment_id
      || Number(refundEvent.amount) !== expectedAmount
      || (refundEvent.currency && refundEvent.currency !== 'INR')
      || refundEvent.status !== expectedStatus) {
      return res.status(400).json({ message: 'Razorpay refund does not match the recorded full refund' });
    }
    const result = await finalizeFullRefund({
      refundId: refund.id,
      providerStatus: expectedStatus,
      gatewayRefundId: refundEvent.id,
      now: new Date().toISOString()
    });
    if (result.status === 'refunded') await notifyPaymentStatus(result.payment, 'refunded', result.order);
    if (result.status === 'failed') {
      await notifyPaymentStatus(payment, 'refund_failed', await get('orders', refund.order));
    }
    return res.json({ received: true, status: result.status });
  }
  if (!['payment.captured', 'order.paid', 'payment.failed'].includes(event.event)) return res.json({ received: true });

  let payment = event.payload?.payment?.entity || null;
  const orderEntity = event.payload?.order?.entity || null;
  const gatewayOrderId = payment?.order_id || orderEntity?.id;
  if (!gatewayOrderId) return res.status(400).json({ message: 'Razorpay event is missing its payment order' });
  const transaction = (await list('payments')).find(item => item.gatewayOrderId === gatewayOrderId);
  if (!transaction) {
    console.warn('Ignoring Razorpay webhook for an unknown order:', gatewayOrderId);
    return res.status(202).json({ received: true, ignored: true });
  }
  if (transaction.status === 'paid') return res.json({ received: true });
  if (transaction.status !== 'pending') return res.json({ received: true, ignored: true });

  if (event.event === 'payment.failed') {
    if (!payment?.id) return res.status(400).json({ message: 'Razorpay event is missing its payment ID' });
    let confirmedPayment;
    try {
      confirmedPayment = await getRazorpayPayment(payment.id);
    } catch (error) {
      console.error('Razorpay webhook payment lookup failed:', error.message);
      return res.status(502).json({ message: 'Could not reconcile the Razorpay payment event' });
    }
    if (!razorpayPaymentMatchesOrder(transaction, confirmedPayment)) {
      return res.status(400).json({ message: 'Razorpay payment does not match the recorded order' });
    }
    if (confirmedPayment.status === 'captured') {
      if (!await markPaymentPaid(transaction, confirmedPayment)) {
        return res.status(409).json({ message: 'Payment could not be finalized for this order' });
      }
      return res.json({ received: true });
    }
    if (confirmedPayment.status !== 'failed') return res.status(202).json({ received: true, ignored: true });
    await failPayment(transaction, confirmedPayment.error_description || 'Razorpay payment failed');
    return res.json({ received: true });
  }

  if (event.event === 'order.paid' && !payment?.id) {
    let orderPayments;
    try {
      orderPayments = await getRazorpayOrderPayments(gatewayOrderId);
    } catch (error) {
      console.error('Razorpay order payment lookup failed:', error.message);
      return res.status(502).json({ message: 'Could not reconcile the paid Razorpay order' });
    }
    payment = (orderPayments.items || []).find(item => item.status === 'captured'
      && razorpayPaymentMatchesOrder(transaction, item));
    if (!payment) return res.status(502).json({ message: 'No matching captured payment was found for the paid Razorpay order' });
  }
  if (!payment?.id || !razorpayPaymentMatchesOrder(transaction, payment) || payment.status !== 'captured') {
    console.error('Razorpay captured payment does not match its transaction:', transaction.id);
    return res.status(400).json({ message: 'Razorpay payment does not match the recorded order' });
  }
  if (!await markPaymentPaid(transaction, payment)) return res.status(409).json({ message: 'Payment could not be finalized for this order' });
  res.json({ received: true });
});
router.post('/payments/razorpay/orders', requireAuth, allow('buyer'), async (req, res) => {
  if (!razorpayConfigured()) return res.status(503).json({ message: 'Razorpay credentials are not configured for this environment' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ message: 'Provide a valid payment request' });
  }
  const selectors = ['orderId', 'auctionId', 'listingId'].filter(key => req.body[key] !== undefined);
  if (selectors.length !== 1 || selectors.some(key => typeof req.body[key] !== 'string' || !req.body[key].trim())) {
    return res.status(400).json({ message: 'Provide exactly one valid orderId, auctionId, or listingId' });
  }
  if (req.body.address !== undefined
    && (typeof req.body.address !== 'string' || req.body.address.trim().length > 500)) {
    return res.status(400).json({ message: 'Address must be 500 characters or fewer' });
  }
  let order;
  if (req.body.orderId) {
    order = await get('orders', req.body.orderId);
    if (!order || order.buyer !== req.user.id) return res.status(404).json({ message: 'Order not found' });
  } else if (req.body.auctionId) {
    const auction = await get('auctions', req.body.auctionId);
    if (!auction) return res.status(404).json({ message: 'Auction not found' });
    const refreshed = await refreshAuction(auction);
    if (refreshed.status === 'cancelled') return res.status(409).json({ message: 'Cancelled auctions cannot be paid' });
    if (refreshed.status !== 'completed' || refreshed.winner !== req.user.id) return res.status(403).json({ message: 'Only the winning buyer can checkout this completed bid' });
    order = (await list('orders')).find(item => item.auction === auction.id);
    if (!order) return res.status(404).json({ message: 'Winning order not found' });
  } else if (req.body.listingId) {
    const listing = await get('listings', req.body.listingId);
    if (!listing || listing.saleMode !== 'sale') return res.status(400).json({ message: 'This fish is not available for direct purchase' });
    if (listing.demo) return res.status(409).json({ message: 'Practice listings cannot be purchased' });
    const existing = (await list('orders')).find(item => item.listing === listing.id && item.purchaseType === 'buyout' && item.paymentStatus === 'pending');
    if (existing && existing.buyer !== req.user.id) return res.status(409).json({ message: 'This fish is currently reserved for another buyer’s payment' });
    if (existing) {
      order = existing;
    } else {
      order = await createBuyoutOrder({ listing, buyerId: req.user.id, address: req.body.address });
      if (!order) return res.status(409).json({ message: 'This fish is no longer available' });
    }
  } else {
    return res.status(400).json({ message: 'Provide a listingId, auctionId, or orderId' });
  }
  if (await isPracticeOrder(order)) return res.status(409).json({ message: 'Practice listings cannot be purchased' });
  const eligibility = await validateRazorpayOrder(order, req.user.id);
  if (eligibility.status !== 'eligible') {
    const statusCode = eligibility.status === 'not_found' ? 404 : 409;
    const message = eligibility.status === 'already_paid'
      ? 'This order has already been paid'
      : 'This order is no longer eligible for payment';
    return res.status(statusCode).json({ message });
  }
  try {
    const payment = await beginRazorpayPayment(order, req.body.address);
    res.status(payment.reused ? 200 : 201).json(payment);
  } catch (error) {
    res.status(error.status || 502).json({ message: error.message });
  }
});
router.post('/payments/razorpay/verify', requireAuth, allow('buyer'), async (req, res) => {
  if (!razorpayConfigured()) return res.status(503).json({ message: 'Razorpay credentials are not configured for this environment' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ message: 'Payment verification details are required' });
  }
  const { transactionId, razorpay_order_id: gatewayOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
  if (![transactionId, gatewayOrderId, paymentId, signature].every(value => typeof value === 'string' && value.trim())) {
    return res.status(400).json({ message: 'Payment verification details are incomplete' });
  }
  const transaction = await get('payments', transactionId);
  if (!transaction || transaction.buyer !== req.user.id) return res.status(404).json({ message: 'Payment attempt not found' });
  if (transaction.status === 'paid') {
    if (transaction.gatewayOrderId === gatewayOrderId && transaction.gatewayPaymentId === paymentId) {
      return res.json(paymentStatusView(transaction));
    }
    return res.status(409).json({ message: 'Payment attempt was already completed with another payment' });
  }
  if (transaction.status !== 'pending' || transaction.gatewayOrderId !== gatewayOrderId) {
    return res.status(409).json({ message: 'Payment attempt is no longer pending' });
  }
  if (!verifyRazorpaySignature(gatewayOrderId, paymentId, signature)) {
    return res.status(400).json({ message: 'Payment signature could not be verified' });
  }

  const expectedAmount = Math.round(Number(transaction.amount) * 100);
  let payment;
  try {
    payment = await getRazorpayPayment(paymentId);
  } catch (error) {
    console.error('Razorpay payment verification failed:', error.message);
    return res.status(502).json({ message: 'Payment verification is temporarily unavailable. Check transaction history before retrying.' });
  }
  if (!razorpayPaymentMatchesOrder(transaction, payment) || Number(payment.amount) !== expectedAmount) {
    return res.status(400).json({ message: 'Payment details do not match this order' });
  }
  if (payment.status === 'authorized') {
    try {
      payment = await captureRazorpayPayment(paymentId, expectedAmount);
    } catch (error) {
      console.error('Razorpay payment capture failed:', error.message);
      return res.status(502).json({ message: 'Razorpay authorized the payment but capture could not be confirmed. Check transaction history before retrying.' });
    }
  }
  if (payment.status === 'failed') {
    await failPayment(transaction, payment.error_description || 'Razorpay payment failed');
    return res.status(402).json({ message: 'Razorpay did not capture this payment' });
  }
  if (payment.status !== 'captured') {
    return res.status(402).json({ message: 'Payment was not captured by Razorpay' });
  }

  const paidTransaction = await markPaymentPaid(transaction, payment);
  if (!paidTransaction) return res.status(409).json({ message: 'Payment could not be finalized for this order' });
  res.json(paymentStatusView(paidTransaction));
});
router.post('/payments/razorpay/failure', requireAuth, allow('buyer'), async (req, res) => {
  if (!razorpayConfigured()) return res.status(503).json({ message: 'Razorpay credentials are not configured for this environment' });
  if (!req.body || typeof req.body.transactionId !== 'string'
    || typeof req.body.razorpay_payment_id !== 'string'
    || typeof req.body.razorpay_order_id !== 'string') {
    return res.status(400).json({ message: 'A Razorpay payment ID and order ID are required to confirm a failed payment' });
  }
  const transaction = await get('payments', req.body.transactionId);
  if (!transaction || transaction.buyer !== req.user.id) return res.status(404).json({ message: 'Payment attempt not found' });
  if (transaction.status === 'paid') return res.json(paymentStatusView(transaction));
  if (transaction.status === 'failed') return res.json(paymentStatusView(transaction));
  if (transaction.status !== 'pending' || transaction.gatewayOrderId !== req.body.razorpay_order_id) {
    return res.status(409).json({ message: 'Payment attempt is no longer pending' });
  }
  let payment;
  try {
    payment = await getRazorpayPayment(req.body.razorpay_payment_id);
  } catch (error) {
    console.error('Razorpay payment failure lookup failed:', error.message);
    return res.status(502).json({ message: 'Could not confirm the Razorpay payment status' });
  }
  if (!razorpayPaymentMatchesOrder(transaction, payment)) {
    return res.status(400).json({ message: 'Razorpay payment does not match the recorded order' });
  }
  if (payment.status === 'captured') {
    const paidTransaction = await markPaymentPaid(transaction, payment);
    if (!paidTransaction) return res.status(409).json({ message: 'Payment could not be finalized for this order' });
    return res.json(paymentStatusView(paidTransaction));
  }
  if (payment.status !== 'failed') return res.status(409).json({ message: 'Razorpay has not confirmed that this payment failed' });
  await failPayment(transaction, payment.error_description || 'Razorpay payment failed');
  const failedPayment = await get('payments', transaction.id);
  res.json(paymentStatusView(failedPayment));
});
router.get('/payments/:transactionId/status', requireAuth, allow('buyer'), async (req, res) => {
  const payment = await get('payments', req.params.transactionId);
  if (!payment || payment.buyer !== req.user.id) return res.status(404).json({ message: 'Payment attempt not found' });
  res.json(paymentStatusView(payment));
});
router.post('/payments/upi/orders', requireAuth, allow('buyer'), async (req, res) => {
  let order;
  if (req.body.orderId) {
    order = await get('orders', req.body.orderId);
    if (!order || order.buyer !== req.user.id) return res.status(404).json({ message: 'Order not found' });
  } else if (req.body.auctionId) {
    const auction = await get('auctions', req.body.auctionId);
    if (!auction) return res.status(404).json({ message: 'Auction not found' });
    const refreshed = await refreshAuction(auction);
    if (refreshed.status !== 'completed' || refreshed.winner !== req.user.id) {
      return res.status(403).json({ message: 'Only the winning buyer can checkout this completed bid' });
    }
    order = (await list('orders')).find(item => item.auction === auction.id);
    if (!order) return res.status(404).json({ message: 'Winning order not found' });
  } else if (req.body.listingId) {
    const listing = await get('listings', req.body.listingId);
    if (!listing || listing.saleMode !== 'sale') return res.status(400).json({ message: 'This fish is not available for direct purchase' });
    if (listing.demo) return res.status(409).json({ message: 'Practice listings cannot be purchased' });
    const existing = (await list('orders')).find(item => item.listing === listing.id
      && item.purchaseType === 'buyout' && item.paymentStatus === 'pending');
    if (existing && existing.buyer !== req.user.id) {
      return res.status(409).json({ message: 'This fish is currently reserved for another buyer’s payment' });
    }
    order = existing || await createBuyoutOrder({ listing, buyerId: req.user.id, address: req.body.address });
    if (!order) return res.status(409).json({ message: 'This fish is no longer available' });
  } else {
    return res.status(400).json({ message: 'Provide a listingId, auctionId, or orderId' });
  }
  if (await isPracticeOrder(order)) return res.status(409).json({ message: 'Practice listings cannot be purchased' });

  if (typeof req.body.address === 'string' && req.body.address.trim()) {
    await update('orders', order.id, { address: req.body.address.trim().slice(0, 500) });
  }
  const attempt = await createUpiPaymentAttempt({
    orderId: order.id,
    buyerId: req.user.id,
    paymentId: makeId('payment'),
    upiPaymentReference: `TM${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`,
    upiRecipientId: UPI_RECIPIENT_ID,
    now: new Date().toISOString()
  });
  if (attempt.status === 'not_found') return res.status(404).json({ message: 'Order not found' });
  if (attempt.status === 'already_paid') return res.status(409).json({ message: 'This order has already been paid' });
  if (attempt.status === 'active_other_payment') {
    return res.status(409).json({ message: 'Another payment attempt is still active for this order. Check transaction history before retrying.' });
  }
  if (attempt.status === 'invalid_amount') return res.status(400).json({ message: 'Order amount is invalid' });
  if (attempt.status === 'ineligible') return res.status(409).json({ message: 'This order is no longer eligible for payment' });
  const payment = attempt.payment;
  if (!payment || !['created', 'existing'].includes(attempt.status)) {
    return res.status(409).json({ message: 'Could not create a payment attempt for this order' });
  }
  const response = {
    transactionId: payment.id,
    orderNumber: payment.orderNumber || order.orderNumber,
    amount: Number(payment.amount),
    currency: payment.currency || 'INR',
    upiRecipientId: payment.upiRecipientId || UPI_RECIPIENT_ID,
    upiPaymentReference: payment.upiPaymentReference,
    paymentUri: createUpiPaymentUri({
      amount: payment.amount,
      orderNumber: payment.orderNumber || order.orderNumber,
      transactionReference: payment.upiPaymentReference
    }),
    status: payment.status,
    verificationStatus: payment.verificationStatus,
    referenceSubmittedAt: payment.referenceSubmittedAt || null,
    upiUtr: payment.upiUtr || null
  };
  res.status(attempt.status === 'created' ? 201 : 200).json(response);
});
router.post('/payments/upi/submit-reference', requireAuth, allow('buyer'), async (req, res) => {
  const transactionId = typeof req.body.transactionId === 'string' ? req.body.transactionId : '';
  const utr = typeof req.body.utr === 'string' ? req.body.utr.trim() : '';
  if (!transactionId || !/^[a-z\d]{6,40}$/i.test(utr)) {
    return res.status(400).json({ message: 'Enter a valid UTR/reference between 6 and 40 letters or numbers' });
  }
  const result = await submitUpiPaymentReference({
    transactionId,
    buyerId: req.user.id,
    utr,
    now: new Date().toISOString()
  });
  if (result.status === 'not_found') return res.status(404).json({ message: 'Payment attempt not found' });
  if (result.status === 'invalid_status') return res.status(409).json({ message: 'This payment attempt is no longer awaiting a UTR/reference' });
  if (result.status === 'duplicate_reference') return res.status(409).json({ message: 'This UTR/reference has already been submitted' });
  if (result.status === 'invalid_reference') return res.status(400).json({ message: 'Enter a valid UTR/reference' });
  if (result.status !== 'submitted') return res.status(409).json({ message: 'This payment is no longer eligible for verification' });

  // Notify every administrator when a buyer submits a UPI reference.
  // The unique notification ID makes retries safe and avoids duplicate alerts.
  const [admins, order] = await Promise.all([list('users'), get('orders', result.payment.order)]);
  const adminUsers = admins.filter(user => user.role === 'admin');
  await Promise.all(adminUsers.map(admin => insert('notifications', {
    user: admin.id,
    type: 'upi_payment_submitted',
    title: 'New UPI payment submitted',
    message: `${req.user.name || 'A buyer'} submitted UTR ${result.payment.upiUtr} for order ${order?.orderNumber || result.payment.orderNumber || result.payment.order}. Amount: ₹${Number(result.payment.amount).toFixed(2)}. Verify the credit in your bank/UPI app before approving.`,
    payment: result.payment.id,
    read: false
  }, `upi_payment_${result.payment.id}_${admin.id}`)));

  res.status(202).json({
    transactionId: result.payment.id,
    orderNumber: result.payment.orderNumber || order?.orderNumber,
    amount: Number(result.payment.amount),
    status: result.payment.status,
    verificationStatus: result.payment.verificationStatus,
    referenceSubmittedAt: result.payment.referenceSubmittedAt,
    message: 'Payment reference submitted. Your order will remain unpaid until an administrator verifies the payment.'
  });
});
router.get('/payments/upi/:transactionId/status', requireAuth, allow('buyer'), async (req, res) => {
  const payment = await get('payments', req.params.transactionId);
  if (!payment || payment.buyer !== req.user.id || payment.gateway !== 'upi') {
    return res.status(404).json({ message: 'Payment attempt not found' });
  }
  res.json({
    transactionId: payment.id,
    orderNumber: payment.orderNumber,
    amount: Number(payment.amount),
    status: payment.status,
    verificationStatus: payment.verificationStatus,
    referenceSubmittedAt: payment.referenceSubmittedAt || null,
    upiUtr: payment.upiUtr || null,
    rejectionReason: payment.rejectionReason || null,
    paidAt: payment.paidAt || null
  });
});
router.get('/notifications', requireAuth, async (req, res) => {
  const notifications = where(await list('notifications'), { user: req.user.id });
  res.json(sortNewest(notifications).slice(0, 40));
});
router.patch('/notifications/:id/read', requireAuth, async (req, res) => {
  const notification = await get('notifications', req.params.id);
  if (!notification || notification.user !== req.user.id) return res.status(404).json({ message: 'Notification not found' });
  res.json(await update('notifications', notification.id, { read: true }));
});
router.get('/transactions', requireAuth, async (req, res) => {
  const transactions = sortNewest(await list('payments'));
  const visible = req.user.role === 'admin'
    ? transactions
    : transactions.filter(item => item[req.user.role === 'buyer' ? 'buyer' : 'fisherman'] === req.user.id);
  res.json(await Promise.all(visible.map(async item => {
    const order = await get('orders', item.order);
    const listing = order?.listing ? await get('listings', order.listing) : null;
    const visiblePayment = { ...item };
    delete visiblePayment.upiPaymentReference;
    delete visiblePayment.verifiedBy;
    const transaction = req.user.role === 'admin'
      ? item
      : req.user.role === 'buyer'
        ? visiblePayment
        : {
          ...visiblePayment,
          upiUtr: undefined,
          upiRecipientId: undefined,
          referenceSubmittedAt: undefined,
          rejectionReason: undefined
        };
    return {
      ...transaction,
      fishType: listing?.fishType || 'Fish order',
      quantity: order?.quantity || 0,
      orderStatus: order?.orderStatus || 'unknown'
    };
  })));
});
router.get('/buyer/history', requireAuth, allow('buyer'), async (req, res) => {
  const [bids, auctions, listings, orders, payments, users, reviews, disputes] = await Promise.all([
    list('bids'),
    list('auctions'),
    list('listings'),
    list('orders'),
    list('payments'),
    list('users'),
    list('reviews'),
    list('disputes')
  ]);
  const buyerBids = bids.filter(bid => bid.buyer === req.user.id);
  const buyerOrders = sortNewest(orders.filter(order => order.buyer === req.user.id));
  const buyerPayments = sortNewest(payments.filter(payment => payment.buyer === req.user.id));
  const buyerReviewOrders = new Set(reviews.filter(review => review.buyer === req.user.id).map(review => review.order));
  const buyerDisputeOrders = new Set(disputes.filter(dispute => dispute.buyer === req.user.id).map(dispute => dispute.order));
  const usersById = new Map(users.map(item => [item.id, item]));
  const bidHistory = buyerBids.map(bid => {
    const auction = auctions.find(item => item.id === bid.auction);
    const listing = auction && listings.find(item => item.id === auction.listing);
    const auctionBids = auction ? sortAmount(bids.filter(item => item.auction === auction.id)) : [];
    const endsAt = auction?.endTime ? new Date(auction.endTime) : null;
    const completed = auction?.status === 'completed' || (endsAt && endsAt <= new Date());
    const winningBid = auctionBids[0];
    return {
      id: bid.id,
      auctionId: auction?.id,
      fishType: listing?.fishType || 'Fish auction',
      quantity: Number(listing?.quantity || 0),
      amount: Number(bid.amount || 0),
      createdAt: bid.createdAt,
      auctionStatus: completed ? 'completed' : auction?.status || 'unknown',
      bidStatus: completed
        ? winningBid?.buyer === req.user.id && winningBid?.id === bid.id ? 'won' : 'ended'
        : winningBid?.id === bid.id ? 'leading' : 'outbid',
      highestBid: Number(winningBid?.amount || 0),
      endTime: auction?.endTime || null,
      demo: Boolean(bid.demo || listing?.demo)
    };
  });
  const orderHistory = buyerOrders.map(order => {
    const listing = listings.find(item => item.id === order.listing);
    const transactions = buyerPayments.filter(payment => payment.order === order.id);
    const verifiedPaid = isVerifiedPaidOrder(order, listing);
    return {
      id: order.id,
      orderNumber: order.orderNumber || order.id,
      fishType: listing?.fishType || 'Fish order',
      fisherman: usersById.get(order.fisherman)?.name || 'Fisherman',
      fishermanId: order.fisherman,
      quantity: Number(order.quantity || listing?.quantity || 0),
      amount: Number(order.amount || 0),
      createdAt: order.createdAt,
      orderStatus: order.orderStatus || 'pending',
      paymentStatus: verifiedPaid ? 'paid' : order.paymentStatus === 'paid' ? 'unverified-demo' : order.paymentStatus || 'pending',
      paymentMethod: order.paymentMethod || null,
      canReview: verifiedPaid && order.orderStatus === 'completed' && !buyerReviewOrders.has(order.id),
      reviewSubmitted: buyerReviewOrders.has(order.id),
      canReport: verifiedPaid && !buyerDisputeOrders.has(order.id),
      demo: Boolean(order.demo),
      transactionIds: transactions.map(payment => payment.id)
    };
  });
  const paymentHistory = await Promise.all(buyerPayments.map(async payment => {
    const order = buyerOrders.find(item => item.id === payment.order);
    const listing = order && listings.find(item => item.id === order.listing);
    return {
      ...payment,
      orderNumber: order?.orderNumber || payment.orderNumber || payment.order,
      fishType: listing?.fishType || 'Fish order',
      quantity: Number(order?.quantity || listing?.quantity || 0)
    };
  }));
  res.json({ bids: sortNewest(bidHistory), orders: orderHistory, payments: paymentHistory });
});
router.get('/buyer/reviews', requireAuth, allow('buyer'), async (req, res) => {
  res.json(sortNewest(where(await list('reviews'), { buyer: req.user.id })));
});
router.post('/orders/:id/reviews', requireAuth, allow('buyer'), async (req, res) => {
  const order = await get('orders', req.params.id);
  if (!order || order.buyer !== req.user.id) return res.status(404).json({ message: 'Order not found' });
  const listing = await get('listings', order.listing);
  if (!isVerifiedPaidOrder(order, listing) || order.orderStatus !== 'completed') {
    return res.status(409).json({ message: 'Reviews are available only for verified paid orders marked completed' });
  }
  const rating = Number(req.body.rating);
  const comment = typeof req.body.comment === 'string' ? req.body.comment.trim() : '';
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1000) {
    return res.status(400).json({ message: 'Choose a 1–5 star rating and keep feedback under 1,000 characters' });
  }
  const review = {
    order: order.id,
    fisherman: order.fisherman,
    buyer: req.user.id,
    listing: listing.id,
    rating,
    comment,
    status: 'pending',
    moderatedBy: null,
    moderatedAt: null
  };
  const result = await transact('reviews', `order_${order.id}`, current => current ? undefined : review);
  if (!result.committed) return res.status(409).json({ message: 'A review has already been submitted for this order' });
  await refreshFishermanReputation(order.fisherman);
  res.status(201).json({ id: `order_${order.id}`, ...review });
});
router.post('/orders/:id/disputes', requireAuth, allow('buyer'), async (req, res) => {
  const order = await get('orders', req.params.id);
  if (!order || order.buyer !== req.user.id) return res.status(404).json({ message: 'Order not found' });
  const listing = await get('listings', order.listing);
  if (!isVerifiedPaidOrder(order, listing)) return res.status(409).json({ message: 'A complaint requires a verified paid order' });
  const complaint = typeof req.body.complaint === 'string' ? req.body.complaint.trim() : '';
  if (complaint.length < 10 || complaint.length > 2000) {
    return res.status(400).json({ message: 'Describe the issue in 10–2,000 characters' });
  }
  const dispute = {
    order: order.id,
    fisherman: order.fisherman,
    buyer: req.user.id,
    listing: listing.id,
    complaint,
    status: 'open',
    finding: 'unreviewed',
    adminNote: ''
  };
  const result = await transact('disputes', `order_${order.id}`, current => current ? undefined : dispute);
  if (!result.committed) return res.status(409).json({ message: 'A complaint has already been submitted for this order' });
  res.status(201).json({ id: `order_${order.id}`, ...dispute });
});
router.patch('/orders/:id/delivery-schedule', requireAuth, allow('fisherman'), async (req, res) => {
  const order = await get('orders', req.params.id);
  if (!order || order.fisherman !== req.user.id) return res.status(404).json({ message: 'Order not found' });
  const listing = await get('listings', order.listing);
  if (!isVerifiedPaidOrder(order, listing) || ['completed', 'cancelled'].includes(order.orderStatus)) {
    return res.status(409).json({ message: 'A delivery date can be set only for an active, verified paid order' });
  }
  const expectedAt = Date.parse(req.body.expectedDeliveryAt || '');
  if (!Number.isFinite(expectedAt) || expectedAt < Date.now() || expectedAt > Date.now() + 90 * 86400000) {
    return res.status(400).json({ message: 'Choose an expected delivery date within the next 90 days' });
  }
  const updatedOrder = await update('orders', order.id, { expectedDeliveryAt: new Date(expectedAt).toISOString() });
  res.json(fishermanOrderView(updatedOrder, listing));
});
router.patch('/orders/:id/status', requireAuth, allow('fisherman', 'admin'), async (req, res) => {
  const order = await get('orders', req.params.id);
  if (!order || (req.user.role === 'fisherman' && order.fisherman !== req.user.id)) return res.status(404).json({ message: 'Order not found' });
  if (order.orderStatus === 'refund-pending') return res.status(409).json({ message: 'Order updates are paused while its refund is being reconciled' });
  if (typeof req.body.status !== 'string' || !req.body.status) return res.status(400).json({ message: 'Choose an order status' });
  const changes = { orderStatus: req.body.status };
  if (req.user.role === 'fisherman') {
    if (!['delivered', 'completed', 'cancelled'].includes(req.body.status)) {
      return res.status(400).json({ message: 'Fishermen may mark verified orders delivered, completed, or cancelled' });
    }
    const listing = await get('listings', order.listing);
    if (!isVerifiedPaidOrder(order, listing)) return res.status(409).json({ message: 'Only verified paid orders can be progressed' });
    if (req.body.status === 'delivered' && order.orderStatus !== 'processing') {
      return res.status(409).json({ message: 'Only processing orders can be marked delivered' });
    }
    if (req.body.status === 'completed' && order.orderStatus !== 'delivered') {
      return res.status(409).json({ message: 'Mark the order delivered before completing it' });
    }
    if (req.body.status === 'cancelled' && ['completed', 'delivered'].includes(order.orderStatus)) {
      return res.status(409).json({ message: 'Delivered or completed orders cannot be cancelled' });
    }
    if (req.body.status === 'delivered') changes.deliveredAt = new Date().toISOString();
    if (req.body.status === 'completed') changes.completedAt = new Date().toISOString();
    if (req.body.status === 'cancelled') changes.cancellationActor = 'fisherman';
  }
  const updateResult = await updateOrderUnlessRefundPending(order.id, changes);
  if (updateResult.status === 'refund_pending') return res.status(409).json({ message: 'Order updates are paused while its refund is being reconciled' });
  if (updateResult.status === 'not_found') return res.status(404).json({ message: 'Order not found' });
  const updatedOrder = updateResult.order;
  if (order.fisherman) await refreshFishermanReputation(order.fisherman);
  if (req.user.role === 'fisherman') {
    const listing = await get('listings', order.listing);
    return res.json(fishermanOrderView(updatedOrder, listing));
  }
  res.json(updatedOrder);
});
router.get('/recommendations', requireAuth, allow('buyer'), async (req, res) => {
  const bids = where(await list('bids'), { buyer: req.user.id });
  const auctionList = await list('auctions');
  const listingIds = auctionList.filter(auction => bids.some(bid => bid.auction === auction.id)).map(auction => auction.listing);
  const items = sortNewest((await list('listings')).filter(item => !listingIds.length || listingIds.includes(item.id))).slice(0, 12);
  const reputations = await getPublicReputationSummaries(items.map(item => item.fisherman));
  res.json(await Promise.all(items.map(item => listingView(item, reputations.get(item.fisherman)))));
});
router.get('/meta', (req, res) => res.json({ fishTypes: FISH_TYPES, qualities: QUALITIES, sizes: SIZES }));
export default router;
