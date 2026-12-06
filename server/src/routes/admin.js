import express from 'express';
import bcrypt from 'bcryptjs';
import { beginFullRefund, finalizeFullRefund, get, insert, list, update, transact, where, sortNewest, sanitizeUser, makeId, reviewFishermanRegistration, reviewUpiPayment } from '../db.js';
import { allow, requireAuth } from '../auth.js';
import { getFishermanReputation, listFishermanReputations, refreshFishermanReputation } from '../reputation.js';
import { evaluatePriceModels, MIN_VERIFIED_SALES_FOR_MODEL, verifiedSaleObservations } from '../pricePrediction.js';
import { buildDemandInsights, DEMAND_CATEGORIES, evaluateDemandForecast, fishCategory } from '../demandForecast.js';
import { buildAuctionAnalytics } from '../auctionInsights.js';
import { createRazorpayRefund, getRazorpayPaymentRefunds, getRazorpayRefund, razorpayConfigured } from '../payments.js';
import { notifyPaymentStatus } from '../paymentNotifications.js';
const router = express.Router();
router.use(requireAuth, allow('admin'));
router.get('/registration-requests', async (req, res) => res.json(sortNewest(
  (await list('registrationRequests'))
    .filter(item => item.role === 'fisherman' && item.status === 'pending')
    .map(({ passwordHash, ...item }) => item)
)));
router.patch('/registration-requests/:id/accept', async (req, res) => {
  const result = await reviewFishermanRegistration({
    requestId: req.params.id,
    action: 'approve',
    adminId: req.user.id,
    userId: makeId('user')
  });
  if (result.status === 'not_found') return res.status(404).json({ message: 'Pending fisherman registration not found' });
  if (result.status === 'duplicate') return res.status(409).json({ message: 'Email or phone number is already registered' });
  return res.json({ message: 'Fisherman account approved', user: sanitizeUser(result.user) });
});
router.patch('/registration-requests/:id/reject', async (req, res) => {
  const result = await reviewFishermanRegistration({
    requestId: req.params.id,
    action: 'reject',
    adminId: req.user.id,
    userId: makeId('user')
  });
  if (result.status === 'not_found') return res.status(404).json({ message: 'Pending fisherman registration not found' });
  return res.json({ status: result.status, message: 'Fisherman registration rejected' });
});
router.get('/payments/pending', async (req, res) => {
  const pending = sortNewest((await list('payments')).filter(item =>
    item.gateway === 'upi' && item.status === 'pending_verification'));
  const [orders, listings, users] = await Promise.all(['orders', 'listings', 'users'].map(list));
  const orderById = new Map(orders.map(item => [item.id, item]));
  const listingById = new Map(listings.map(item => [item.id, item]));
  const userById = new Map(users.map(item => [item.id, item]));
  res.json(pending.map(payment => {
    const order = orderById.get(payment.order);
    const listing = order?.listing ? listingById.get(order.listing) : null;
    return {
      id: payment.id,
      orderId: payment.order,
      orderNumber: payment.orderNumber || order?.orderNumber,
      buyer: sanitizeUser(userById.get(payment.buyer)),
      fisherman: sanitizeUser(userById.get(payment.fisherman)),
      fishType: listing?.fishType || 'Fish order',
      amount: Number(payment.amount),
      upiRecipientId: payment.upiRecipientId,
      upiUtr: payment.upiUtr,
      referenceSubmittedAt: payment.referenceSubmittedAt,
      status: payment.status,
      verificationStatus: payment.verificationStatus,
      demo: Boolean(payment.demo)
    };
  }));
});
router.patch('/payments/:id/verify', async (req, res) => {
  const result = await reviewUpiPayment({
    transactionId: req.params.id,
    action: 'verify',
    adminId: req.user.id,
    now: new Date().toISOString()
  });
  if (result.status === 'not_found') return res.status(404).json({ message: 'Pending UPI payment not found' });
  if (result.status === 'already_reviewed') return res.status(409).json({ message: 'This payment has already been reviewed' });
  if (result.status !== 'verified') return res.status(409).json({ message: 'Payment or order details are no longer eligible for verification' });
  if (result.fishermanId) await refreshFishermanReputation(result.fishermanId);
  await notifyPaymentStatus(result.payment, 'paid', result.order);
  res.json({ message: `Payment verified. Order ${result.order.orderNumber} is being processed.`, payment: result.payment });
});
router.patch('/payments/:id/reject', async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
  const result = await reviewUpiPayment({
    transactionId: req.params.id,
    action: 'reject',
    adminId: req.user.id,
    reason,
    now: new Date().toISOString()
  });
  if (result.status === 'not_found') return res.status(404).json({ message: 'Pending UPI payment not found' });
  if (result.status === 'already_reviewed') return res.status(409).json({ message: 'This payment has already been reviewed' });
  if (result.status !== 'rejected') return res.status(409).json({ message: 'Payment or order details are no longer eligible for rejection' });
  await notifyPaymentStatus(result.payment, 'rejected', result.order);
  res.json({ message: `Payment reference rejected for order ${result.order.orderNumber}.`, payment: result.payment });
});
router.get('/revenue', async (req, res) => {
  const [payments, orders, refunds, users, listings] = await Promise.all(
    ['payments', 'orders', 'refunds', 'users', 'listings'].map(list)
  );
  const orderById = new Map(orders.map(order => [order.id, order]));
  const userById = new Map(users.map(user => [user.id, sanitizeUser(user)]));
  const listingById = new Map(listings.map(listing => [listing.id, listing]));
  const refundByPayment = new Map(refunds.map(refund => [refund.payment, refund]));
  const verifiedPayments = payments.filter(payment => {
    const order = orderById.get(payment.order);
    return ['paid', 'refunded'].includes(payment.status)
      && ['upi', 'razorpay'].includes(payment.gateway)
      && !payment.demo && !order?.demo
      && ['paid', 'refunded'].includes(order?.paymentStatus)
      && Number(payment.amount) === Number(order?.amount);
  });
  const grossPaid = verifiedPayments.reduce((total, payment) => total + Number(payment.amount || 0), 0);
  const refunded = refunds.filter(refund => refund.status === 'refunded' && !refund.demo)
    .reduce((total, refund) => total + Number(refund.amount || 0), 0);
  const summary = {
    grossPaid: Number(grossPaid.toFixed(2)),
    refunded: Number(refunded.toFixed(2)),
    netRevenue: Number((grossPaid - refunded).toFixed(2)),
    paidTransactionCount: verifiedPayments.length,
    refundedTransactionCount: verifiedPayments.filter(payment => payment.status === 'refunded').length
  };
  const gatewayTotals = new Map();
  const monthlyTotals = new Map();
  for (const payment of verifiedPayments) {
    const amount = Number(payment.amount || 0);
    const gateway = payment.gateway;
    const totals = gatewayTotals.get(gateway) || { gateway, grossPaid: 0, refunded: 0, transactions: 0 };
    totals.grossPaid += amount;
    totals.transactions += 1;
    if (payment.status === 'refunded') totals.refunded += amount;
    gatewayTotals.set(gateway, totals);
    const date = Date.parse(payment.paidAt || payment.verifiedAt || payment.createdAt || '');
    if (Number.isFinite(date)) {
      const month = new Date(date).toISOString().slice(0, 7);
      const monthly = monthlyTotals.get(month) || { month, grossPaid: 0, refunded: 0 };
      monthly.grossPaid += amount;
      if (payment.status === 'refunded') monthly.refunded += amount;
      monthlyTotals.set(month, monthly);
    }
  }
  const byGateway = [...gatewayTotals.values()].map(item => ({
    ...item,
    netRevenue: Number((item.grossPaid - item.refunded).toFixed(2))
  }));
  const monthly = [...monthlyTotals.values()].sort((left, right) => left.month.localeCompare(right.month)).slice(-6)
    .map(item => ({
      ...item,
      netRevenue: Number((item.grossPaid - item.refunded).toFixed(2))
    }));
  const refundCases = verifiedPayments.map(payment => {
    const order = orderById.get(payment.order);
    const refund = refundByPayment.get(payment.id) || null;
    const listing = listingById.get(order?.listing);
    return {
      paymentId: payment.id,
      orderId: order.id,
      orderNumber: order.orderNumber || order.id,
      buyer: userById.get(order.buyer),
      fisherman: userById.get(order.fisherman),
      fishType: listing?.fishType || 'Fish order',
      amount: Number(payment.amount),
      gateway: payment.gateway,
      paymentStatus: payment.status,
      orderStatus: order.orderStatus,
      refund,
      canRefund: payment.status === 'paid' && !refund
        && !['delivered', 'completed', 'refund-pending'].includes(order.orderStatus)
    };
  }).sort((left, right) => Date.parse(right.refund?.createdAt || 0) - Date.parse(left.refund?.createdAt || 0));
  res.json({ summary, byGateway, monthly, refunds: refundCases });
});
router.post('/refunds/:paymentId', async (req, res) => {
  const payment = await get('payments', req.params.paymentId);
  if (!payment || !['upi', 'razorpay'].includes(payment.gateway)) {
    return res.status(404).json({ message: 'Eligible payment not found' });
  }
  if (typeof req.body?.reason === 'string' && req.body.reason.trim().length > 300) {
    return res.status(400).json({ message: 'Reason must be 300 characters or fewer' });
  }
  const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim().toUpperCase() : '';
  if (payment.gateway === 'upi' && !/^[A-Z\d]{6,40}$/.test(reference)) {
    return res.status(400).json({ message: 'Enter the completed UPI refund reference (6–40 letters or numbers)' });
  }
  if (payment.gateway === 'razorpay' && !razorpayConfigured()) {
    return res.status(503).json({ message: 'Razorpay credentials are not configured for this environment' });
  }
  if (payment.gateway === 'razorpay' && !payment.gatewayPaymentId) {
    return res.status(409).json({ message: 'This payment has no verified Razorpay payment ID' });
  }
  const refundId = `refund_${payment.id}`;
  const attempt = await beginFullRefund({
    refundId,
    paymentId: payment.id,
    adminId: req.user.id,
    reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : '',
    reference,
    now: new Date().toISOString()
  });
  if (attempt.status === 'ineligible') return res.status(409).json({ message: 'Only verified paid orders not yet delivered or completed can be refunded' });
  if (attempt.status === 'invalid_amount') return res.status(409).json({ message: 'The payment amount is not eligible for a full refund' });
  if (attempt.status === 'invalid_reference') return res.status(400).json({ message: 'A valid UPI refund reference is required' });
  if (attempt.status === 'duplicate_reference') return res.status(409).json({ message: 'This UPI refund reference has already been recorded' });
  if (attempt.status === 'already_exists') return res.status(409).json({ message: `A refund already exists with status ${attempt.refund.status}` });
  if (attempt.status !== 'created') return res.status(409).json({ message: 'The refund could not be started' });

  if (payment.gateway === 'upi') {
    const result = await finalizeFullRefund({
      refundId,
      providerStatus: 'processed',
      reference,
      now: new Date().toISOString()
    });
    if (result.status !== 'refunded') return res.status(409).json({ message: 'The manual refund could not be finalized' });
    await notifyPaymentStatus(result.payment, 'refunded', result.order);
    return res.json({ message: 'UPI refund recorded as completed.', refund: result.refund });
  }

  try {
    const providerRefund = await createRazorpayRefund(payment.gatewayPaymentId, {
      amount: Math.round(Number(payment.amount) * 100),
      notes: { tidemarket_order_id: payment.order, tidemarket_refund_id: refundId }
    });
    if (providerRefund.payment_id !== payment.gatewayPaymentId
      || Number(providerRefund.amount) !== Math.round(Number(payment.amount) * 100)
      || providerRefund.currency !== 'INR') {
      await update('refunds', refundId, {
        gatewayRefundId: providerRefund.id || null,
        gatewayError: 'Provider refund details did not match the application payment'
      });
      return res.status(502).json({ message: 'Razorpay returned mismatching refund details; reconcile this refund before taking further action' });
    }
    if (!['processed', 'pending', 'failed'].includes(providerRefund.status)) {
      await update('refunds', refundId, {
        gatewayRefundId: providerRefund.id || null,
        gatewayError: `Unexpected Razorpay refund status: ${String(providerRefund.status || 'unknown').slice(0, 80)}`
      });
      return res.status(502).json({ message: 'Razorpay returned an unknown refund status; reconcile this refund before taking further action' });
    }
    const result = await finalizeFullRefund({
      refundId,
      providerStatus: providerRefund.status,
      gatewayRefundId: providerRefund.id,
      now: new Date().toISOString()
    });
    if (result.status === 'refunded') await notifyPaymentStatus(result.payment, 'refunded', result.order);
    if (result.status === 'pending') await notifyPaymentStatus(payment, 'refund_pending', await get('orders', payment.order));
    if (result.status === 'failed') {
      await notifyPaymentStatus(payment, 'refund_failed', await get('orders', payment.order));
      return res.status(502).json({ message: 'Razorpay could not complete this refund', refund: result.refund });
    }
    return res.status(result.status === 'pending' ? 202 : 200).json({ message: result.status === 'pending' ? 'Razorpay refund is processing.' : 'Razorpay refund completed.', refund: result.refund });
  } catch (error) {
    console.error(`Razorpay refund request failed for ${refundId}:`, error.message);
    await update('refunds', refundId, { gatewayError: String(error.message || 'Gateway request failed').slice(0, 200) });
    await notifyPaymentStatus(payment, 'refund_pending', await get('orders', attempt.refund.order));
    return res.status(502).json({
      message: 'Razorpay refund status could not be confirmed. Reconcile this refund before taking further action.',
      refundId
    });
  }
});
router.post('/refunds/:paymentId/reconcile', async (req, res) => {
  const payment = await get('payments', req.params.paymentId);
  const refund = (await list('refunds')).find(item => item.payment === req.params.paymentId);
  if (!payment || payment.gateway !== 'razorpay' || !refund || !['processing', 'pending'].includes(refund.status)) {
    return res.status(404).json({ message: 'Unresolved Razorpay refund not found' });
  }
  let providerRefund;
  try {
    if (refund.gatewayRefundId) {
      providerRefund = await getRazorpayRefund(payment.gatewayPaymentId, refund.gatewayRefundId);
    } else {
      const result = await getRazorpayPaymentRefunds(payment.gatewayPaymentId);
      const matches = (result.items || []).filter(item =>
        item.payment_id === payment.gatewayPaymentId
        && Number(item.amount) === Math.round(Number(refund.amount) * 100)
        && item.notes?.tidemarket_order_id === refund.order);
      if (matches.length !== 1) {
        return res.status(409).json({ message: matches.length ? 'Multiple matching Razorpay refunds require manual review' : 'No matching Razorpay refund was found; do not retry it automatically' });
      }
      [providerRefund] = matches;
    }
  } catch (error) {
    console.error(`Razorpay refund reconciliation failed for ${refund.id}:`, error.message);
    return res.status(502).json({ message: 'Could not reconcile this refund with Razorpay' });
  }
  if (providerRefund.payment_id !== payment.gatewayPaymentId
    || Number(providerRefund.amount) !== Math.round(Number(refund.amount) * 100)
    || !['processed', 'pending', 'failed'].includes(providerRefund.status)) {
    return res.status(409).json({ message: 'Razorpay refund details do not match this full refund' });
  }
  const result = await finalizeFullRefund({
    refundId: refund.id,
    providerStatus: providerRefund.status,
    gatewayRefundId: providerRefund.id,
    now: new Date().toISOString()
  });
  if (result.status === 'refunded') await notifyPaymentStatus(result.payment, 'refunded', result.order);
  if (result.status === 'failed') await notifyPaymentStatus(payment, 'refund_failed', await get('orders', refund.order));
  if (result.status === 'pending') await notifyPaymentStatus(payment, 'refund_pending', await get('orders', refund.order));
  return res.status(result.status === 'pending' ? 202 : 200).json({ refund: result.refund });
});
router.post('/fishermen', async (req, res) => {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!name || name.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || password.length < 8 || password.length > 128) {
      return res.status(400).json({ message: 'Use a valid name and email, and a password between 8 and 128 characters' });
    }
    const existing = (await list('users')).find(user => user.email === email);
    if (existing) return res.status(400).json({ message: 'Email is already registered' });
    const fishermanData = {
      name,
      email,
      passwordHash: await bcrypt.hash(password, 12),
      role: 'fisherman',
      verificationStatus: 'verified'
    };
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    const location = typeof req.body.location === 'string' ? req.body.location.trim().slice(0, 120) : '';
    if (phone) fishermanData.phone = phone;
    if (location) fishermanData.location = location;
    const fisherman = await insert('users', fishermanData);
    res.status(201).json(sanitizeUser(fisherman));
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});
router.get('/fishermen/:id', async (req, res) => { const fisherman = await get('users', req.params.id); if (!fisherman || fisherman.role !== 'fisherman') return res.status(404).json({ message: 'Fisherman not found' }); const listings = (await list('listings')).filter(item => item.fisherman === fisherman.id); const auctions = await list('auctions'); const bids = await list('bids'); const orders = (await list('orders')).filter(item => item.fisherman === fisherman.id); const paidOrders = orders.filter(order => order.paymentStatus === 'paid' && ['razorpay', 'upi'].includes(order.gateway)); const fish = listings.map(listing => { const auction = auctions.find(item => item.listing === listing.id); const fishBids = auction ? bids.filter(item => item.auction === auction.id) : []; const sale = orders.find(item => item.listing === listing.id); const paidSale = paidOrders.find(item => item.listing === listing.id); return { ...listing, auction: auction || null, bids: fishBids.length, highestBid: Math.max(0, ...fishBids.map(item => Number(item.amount || 0))), saleAmount: Number(paidSale?.amount || 0), saleStatus: sale ? `${sale.orderStatus} · payment ${sale.paymentStatus}` : listing.status }; }); res.json({ fisherman: sanitizeUser(fisherman), reputation: await getFishermanReputation(fisherman.id), listings: fish, orders, totalGained: paidOrders.reduce((total, order) => total + Number(order.amount || 0), 0) }); });
router.get('/reputation', async (req, res) => res.json(await listFishermanReputations()));
router.get('/reviews', async (req, res) => res.json(sortNewest(await list('reviews'))));
router.patch('/reviews/:id/moderation', async (req, res) => {
  const review = await get('reviews', req.params.id);
  if (!review) return res.status(404).json({ message: 'Review not found' });
  const status = req.body.status;
  const moderationNote = typeof req.body.moderationNote === 'string' ? req.body.moderationNote.trim().slice(0, 500) : '';
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ message: 'Review status must be approved or rejected' });
  const moderated = await update('reviews', review.id, {
    status,
    moderationNote,
    moderatedBy: req.user.id,
    moderatedAt: new Date().toISOString()
  });
  await refreshFishermanReputation(review.fisherman);
  res.json(moderated);
});
router.get('/disputes', async (req, res) => res.json(sortNewest(await list('disputes'))));
router.patch('/disputes/:id/review', async (req, res) => {
  const dispute = await get('disputes', req.params.id);
  if (!dispute) return res.status(404).json({ message: 'Complaint not found' });
  const finding = req.body.finding;
  const adminNote = typeof req.body.adminNote === 'string' ? req.body.adminNote.trim().slice(0, 1000) : '';
  if (!['confirmed', 'not_confirmed'].includes(finding)) return res.status(400).json({ message: 'Choose confirmed or not confirmed' });
  const reviewed = await update('disputes', dispute.id, {
    finding,
    status: 'reviewed',
    adminNote,
    reviewedBy: req.user.id,
    reviewedAt: new Date().toISOString()
  });
  await refreshFishermanReputation(dispute.fisherman);
  res.json(reviewed);
});
router.get('/auction-analytics', async (req, res) => {
  const [allAuctions, listings, bids] = await Promise.all(['auctions', 'listings', 'bids'].map(list));
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const from = req.query.from ? Date.parse(`${req.query.from}T00:00:00.000Z`) : null;
  const to = req.query.to ? Date.parse(`${req.query.to}T23:59:59.999Z`) : null;
  if ((req.query.from && (!datePattern.test(req.query.from) || !Number.isFinite(from)))
    || (req.query.to && (!datePattern.test(req.query.to) || !Number.isFinite(to)))
    || (from !== null && to !== null && from > to)) {
    return res.status(400).json({ message: 'Provide a valid date range using YYYY-MM-DD' });
  }
  const listingById = new Map(listings.map(listing => [listing.id, listing]));
  const allowedStatuses = ['scheduled', 'active', 'completed', 'cancelled'];
  if (req.query.category && !DEMAND_CATEGORIES.includes(req.query.category)) {
    return res.status(400).json({ message: 'Category filter is invalid' });
  }
  if (req.query.status && !allowedStatuses.includes(req.query.status)) {
    return res.status(400).json({ message: 'Status filter is invalid' });
  }
  const filtered = allAuctions.filter(auction => {
    const listing = listingById.get(auction.listing);
    const createdAt = Date.parse(auction.createdAt || '');
    return (!req.query.fishType || listing?.fishType === req.query.fishType)
      && (!req.query.category || fishCategory(listing?.fishType) === req.query.category)
      && (!req.query.location || String(listing?.location || '').toLowerCase() === String(req.query.location).trim().toLowerCase())
      && (!req.query.status || auction.status === req.query.status)
      && (from === null || (Number.isFinite(createdAt) && createdAt >= from))
      && (to === null || (Number.isFinite(createdAt) && createdAt <= to));
  });
  res.json(buildAuctionAnalytics({ auctions: filtered, listings, bids }));
});
router.get('/auction-chat/reports', async (req, res) => {
  const [reports, messages, users] = await Promise.all(['auctionMessageReports', 'auctionMessages', 'users'].map(list));
  const messageById = new Map(messages.map(message => [message.id, message]));
  const userById = new Map(users.map(user => [user.id, sanitizeUser(user)]));
  res.json(sortNewest(reports.filter(report => report.status === 'pending').map(report => {
    const message = messageById.get(report.message);
    return {
      ...report,
      message: message ? {
        id: message.id,
        auction: message.auction,
        content: message.content,
        authorName: userById.get(message.author)?.name || 'Marketplace member',
        status: message.status || 'published'
      } : null,
      reporterName: userById.get(report.reporter)?.name || 'Marketplace member'
    };
  })));
});
router.patch('/auction-chat/:id/moderation', async (req, res) => {
  const message = await get('auctionMessages', req.params.id);
  if (!message) return res.status(404).json({ message: 'Auction message not found' });
  const status = req.body.status;
  if (!['published', 'hidden'].includes(status)) return res.status(400).json({ message: 'Status must be published or hidden' });
  const moderationNote = typeof req.body.moderationNote === 'string' ? req.body.moderationNote.trim().slice(0, 500) : '';
  const moderated = await update('auctionMessages', message.id, {
    status,
    moderationNote,
    moderatedBy: req.user.id,
    moderatedAt: new Date().toISOString()
  });
  const reports = (await list('auctionMessageReports')).filter(report => report.message === message.id && report.status === 'pending');
  await Promise.all(reports.map(report => update('auctionMessageReports', report.id, {
    status: 'reviewed',
    reviewedBy: req.user.id,
    reviewedAt: new Date().toISOString()
  })));
  res.json(moderated);
});
router.patch('/fishermen/:id/verification', async (req, res) => {
  const fisherman = await get('users', req.params.id);
  if (!fisherman || fisherman.role !== 'fisherman') return res.status(404).json({ message: 'Fisherman not found' });
  if (typeof req.body.verified !== 'boolean') return res.status(400).json({ message: 'verified must be true or false' });
  const status = req.body.verified ? 'verified' : 'unverified';
  const updated = await update('users', fisherman.id, {
    verificationStatus: status,
    verificationUpdatedAt: new Date().toISOString(),
    verificationUpdatedBy: req.user.id
  });
  await insert('verificationHistory', {
    fisherman: fisherman.id,
    status,
    admin: req.user.id,
    previousStatus: fisherman.verificationStatus || 'unverified'
  });
  const reputation = await refreshFishermanReputation(fisherman.id);
  res.json({ fisherman: sanitizeUser(updated), reputation });
});
router.get('/price-analytics', async (req, res) => {
  const [orders, listings, predictions, activeModel, evaluations] = await Promise.all([
    list('orders'), list('listings'), list('pricePredictions'), get('priceModels', 'active'), list('priceModelEvaluations')
  ]);
  const observations = verifiedSaleObservations(orders, listings);
  const groups = new Map();
  for (const sale of observations) {
    const group = groups.get(sale.fishType) || { fishType: sale.fishType, observations: 0, total: 0, prices: [] };
    group.observations += 1;
    group.total += sale.pricePerKg;
    group.prices.push(sale.pricePerKg);
    groups.set(sale.fishType, group);
  }
  const species = [...groups.values()].map(group => ({
    fishType: group.fishType,
    observations: group.observations,
    averagePricePerKg: Number((group.total / group.observations).toFixed(2)),
    minimumPricePerKg: Number(Math.min(...group.prices).toFixed(2)),
    maximumPricePerKg: Number(Math.max(...group.prices).toFixed(2))
  })).sort((left, right) => right.observations - left.observations);
  res.json({
    dataAvailability: {
      verifiedSaleCount: observations.length,
      requiredSampleCount: MIN_VERIFIED_SALES_FOR_MODEL,
      canEvaluateModel: observations.length >= MIN_VERIFIED_SALES_FOR_MODEL
    },
    model: activeModel || { model: 'rule_baseline', status: 'preliminary' },
    predictionUsageCount: predictions.length,
    species,
    mostFrequentlySold: species.slice(0, 5),
    evaluations: sortNewest(evaluations).slice(0, 10)
  });
});
router.post('/price-model/evaluate', async (req, res) => {
  const [orders, listings] = await Promise.all([list('orders'), list('listings')]);
  const observations = verifiedSaleObservations(orders, listings);
  const evaluation = evaluatePriceModels(observations);
  const record = await insert('priceModelEvaluations', {
    ...evaluation,
    requestedBy: req.user.id,
    evaluatedAt: new Date().toISOString()
  });
  if (evaluation.status === 'evaluated') {
    const model = evaluation.selectedModel === 'linear_regression' ? {
      model: 'linear_regression',
      status: 'validated',
      intercept: evaluation.coefficients.intercept,
      slope: evaluation.coefficients.slope,
      trainingSampleCount: evaluation.trainingCount,
      validation: {
        split: evaluation.split,
        testCount: evaluation.testCount,
        metrics: evaluation.linearRegression
      },
      evaluationId: record.id,
      trainedAt: record.evaluatedAt
    } : {
      model: 'rule_baseline',
      status: 'evaluated',
      trainingSampleCount: evaluation.trainingCount,
      validation: {
        split: evaluation.split,
        testCount: evaluation.testCount,
        metrics: evaluation.baseline
      },
      evaluationId: record.id,
      trainedAt: record.evaluatedAt
    };
    await transact('priceModels', 'active', () => model);
  }
  res.status(evaluation.status === 'insufficient_data' ? 409 : 200).json({ ...evaluation, evaluationId: record.id });
});
router.get('/demand/analytics', async (req, res) => {
  try {
    const [orders, listings, auctions, bids] = await Promise.all([
      list('orders'), list('listings'), list('auctions'), list('bids')
    ]);
    res.json(buildDemandInsights({
      orders,
      listings,
      auctions,
      bids,
      filters: {
        from: req.query.from,
        to: req.query.to,
        fishType: req.query.fishType,
        category: req.query.category,
        location: req.query.location
      },
      now: Date.now()
    }));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    throw error;
  }
});
router.get('/demand/performance', async (req, res) => {
  const [orders, listings] = await Promise.all([list('orders'), list('listings')]);
  res.json({
    asOf: new Date().toISOString(),
    ...evaluateDemandForecast({ orders, listings })
  });
});
router.get('/listings', async (req, res) => {
  const [listings, users, auctions, bids] = await Promise.all(['listings', 'users', 'auctions', 'bids'].map(list));
  const usersById = new Map(users.map(user => [user.id, sanitizeUser(user)]));
  const auctionByListing = new Map(auctions.map(auction => [auction.listing, auction]));
  const bidCounts = bids.reduce((counts, bid) => {
    counts[bid.auction] = (counts[bid.auction] || 0) + 1;
    return counts;
  }, {});
  res.json(sortNewest(listings).map(item => {
    const auction = auctionByListing.get(item.id);
    return {
      ...item,
      fisherman: usersById.get(item.fisherman) || null,
      auction: auction ? { ...auction, bidCount: bidCounts[auction.id] || 0 } : null
    };
  }));
});
router.delete('/listings/:id', async (req, res) => {
  const listing = await get('listings', req.params.id);
  if (!listing || listing.status === 'removed') return res.status(404).json({ message: 'Marketplace listing not found' });
  const auction = (await list('auctions')).find(item => item.listing === listing.id);
  if (auction && auction.status !== 'completed' && auction.status !== 'cancelled') {
    await update('auctions', auction.id, { status: 'cancelled', endTime: new Date().toISOString(), cancelledBy: req.user.id });
  }
  const removedListing = await update('listings', listing.id, {
    status: 'removed',
    removedAt: new Date().toISOString(),
    removedBy: req.user.id
  });
  res.json({ message: `${listing.fishType || 'Listing'} removed from the marketplace`, listing: removedListing });
});
router.get('/overview', async (req, res) => { const [users, listings, auctions, bids, orders] = await Promise.all(['users', 'listings', 'auctions', 'bids', 'orders'].map(list)); const paidTotal = orders.filter(order => order.paymentStatus === 'paid' && ['razorpay', 'upi'].includes(order.gateway)).reduce((total, order) => total + Number(order.amount || 0), 0); res.json({ counts: { users: users.length, listings: listings.filter(item => ['available', 'auction'].includes(item.status)).length, auctions: auctions.length, bids: bids.length, orders: orders.length }, paidTotal, recentOrders: sortNewest(orders).slice(0, 8) }); });
router.get('/users', async (req, res) => res.json(sortNewest((await list('users')).map(sanitizeUser))));
export default router;
