const API = (
  import.meta.env.VITE_API_URL || '/api'
).replace(/\/$/, '');

const queryString = values => {
  const search = new URLSearchParams(
    Object.entries(values || {}).filter(([, value]) => value !== undefined && value !== null && value !== '')
  );
  return search.size ? `?${search}` : '';
};

export async function request(path, options = {}) {
  const token = localStorage.getItem('tide_token');
  const isForm = options.body instanceof FormData;
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      ...(isForm ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'Request failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

export const api = {
  detectFish: file => { const form = new FormData(); form.append('image', file); return request('/fish-detection', { method: 'POST', body: form }); },
  uploadFishImage: file => { const form = new FormData(); form.append('image', file); return request('/uploads/image', { method: 'POST', body: form }); },
  listings: (params = '') => request(`/listings${params}`),
  marketTrends: (days = 7) => request(`/market/trends?days=${encodeURIComponent(days)}`),
  demandForecast: (filters = {}) => request(`/demand/forecast${queryString(filters)}`),
  buyerDemand: (filters = {}) => request(`/demand/buyer${queryString(filters)}`),
  fishermanDemand: (filters = {}) => request(`/demand/fisherman${queryString(filters)}`),
  adminDemandAnalytics: (filters = {}) => request(`/admin/demand/analytics${queryString(filters)}`),
  adminDemandPerformance: () => request('/admin/demand/performance'),
  listing: id => request(`/listings/${id}`),
  login: body => request('/auth/login', { method: 'POST', body: JSON.stringify(body) }),
  verifyOtp: body => request('/auth/verify-otp', { method: 'POST', body: JSON.stringify(body) }),
  resendOtp: body => request('/auth/resend-otp', { method: 'POST', body: JSON.stringify(body) }),
  forgotPassword: body => request('/auth/forgot-password', { method: 'POST', body: JSON.stringify(body) }),
  verifyResetOtp: body => request('/auth/verify-reset-otp', { method: 'POST', body: JSON.stringify(body) }),
  resendResetOtp: body => request('/auth/resend-reset-otp', { method: 'POST', body: JSON.stringify(body) }),
  resetPassword: body => request('/auth/reset-password', { method: 'POST', body: JSON.stringify(body) }),
  register: body => request('/auth/register', { method: 'POST', body: JSON.stringify(body) }),
  me: () => request('/auth/me'),
  orders: () => request('/orders'),
  updateOrderStatus: (orderId, status) => request(`/orders/${encodeURIComponent(orderId)}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  setDeliverySchedule: (orderId, expectedDeliveryAt) => request(`/orders/${encodeURIComponent(orderId)}/delivery-schedule`, { method: 'PATCH', body: JSON.stringify({ expectedDeliveryAt }) }),
  transactions: () => request('/transactions'),
  buyerHistory: () => request('/buyer/history'),
  buyerReviews: () => request('/buyer/reviews'),
  submitOrderReview: (orderId, body) => request(`/orders/${encodeURIComponent(orderId)}/reviews`, { method: 'POST', body: JSON.stringify(body) }),
  reportOrderDispute: (orderId, complaint) => request(`/orders/${encodeURIComponent(orderId)}/disputes`, { method: 'POST', body: JSON.stringify({ complaint }) }),
  fishermanReputation: () => request('/fisherman/reputation'),
  pricePrediction: body => request('/price-predictions', { method: 'POST', body: JSON.stringify(body) }),
  previewPricePrediction: body => request('/price-predictions/preview', { method: 'POST', body: JSON.stringify(body) }),
  adminReputation: () => request('/admin/reputation'),
  adminReviews: () => request('/admin/reviews'),
  moderateReview: (id, body) => request(`/admin/reviews/${encodeURIComponent(id)}/moderation`, { method: 'PATCH', body: JSON.stringify(body) }),
  adminDisputes: () => request('/admin/disputes'),
  reviewDispute: (id, body) => request(`/admin/disputes/${encodeURIComponent(id)}/review`, { method: 'PATCH', body: JSON.stringify(body) }),
  setFishermanVerification: (id, verified) => request(`/admin/fishermen/${encodeURIComponent(id)}/verification`, { method: 'PATCH', body: JSON.stringify({ verified }) }),
  adminPriceAnalytics: () => request('/admin/price-analytics'),
  evaluatePriceModel: () => request('/admin/price-model/evaluate', { method: 'POST', body: JSON.stringify({}) }),
  bidMonitoring: () => request('/bid-monitoring'),
  adminAuctionAnalytics: filters => request(`/admin/auction-analytics${queryString(filters)}`),
  adminAuctionChatReports: () => request('/admin/auction-chat/reports'),
  moderateAuctionMessage: (id, body) => request(`/admin/auction-chat/${encodeURIComponent(id)}/moderation`, { method: 'PATCH', body: JSON.stringify(body) }),
  recommendations: () => request('/recommendations'),
  auction: id => request(`/auctions/${id}`),
  auctionInsights: id => request(`/auctions/${encodeURIComponent(id)}/insights`),
  auctionChat: id => request(`/auctions/${encodeURIComponent(id)}/chat`),
  sendAuctionChat: (id, content) => request(`/auctions/${encodeURIComponent(id)}/chat`, { method: 'POST', body: JSON.stringify({ content }) }),
  reportAuctionMessage: (id, messageId, reason) => request(`/auctions/${encodeURIComponent(id)}/chat/${encodeURIComponent(messageId)}/report`, { method: 'POST', body: JSON.stringify({ reason }) }),
  bid: (id, amount, requestId) => request(`/auctions/${id}/bids`, { method: 'POST', body: JSON.stringify({ amount, requestId }) }),
  automaticBidding: (id, maxAmount, requestId, totalBudget) => request(`/auctions/${id}/automatic-bidding`, { method: 'POST', body: JSON.stringify({ ...(maxAmount ? { maxAmount } : {}), ...(totalBudget ? { totalBudget } : {}), requestId }) }),
  automaticBiddingStatus: id => request(`/auctions/${id}/automatic-bidding`),
  disableAutomaticBidding: id => request(`/auctions/${id}/automatic-bidding`, { method: 'DELETE' }),
  notifications: () => request('/notifications'),
  markNotificationRead: id => request(`/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' }),
  downloadInvoice: async orderId => {
    const token = localStorage.getItem('tide_token');
    const response = await fetch(`${API}/orders/${encodeURIComponent(orderId)}/invoice`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.message || 'Could not download the receipt');
    }
    return response.blob();
  },
  createPayment: body => request('/payments/upi/orders', { method: 'POST', body: JSON.stringify(body) }),
  createRazorpayPayment: body => request('/payments/razorpay/orders', { method: 'POST', body: JSON.stringify(body) }),
  verifyRazorpayPayment: body => request('/payments/razorpay/verify', { method: 'POST', body: JSON.stringify(body) }),
  failRazorpayPayment: body => request('/payments/razorpay/failure', { method: 'POST', body: JSON.stringify(body) }),
  razorpayPaymentStatus: transactionId => request(`/payments/${encodeURIComponent(transactionId)}/status`),
  submitUpiReference: body => request('/payments/upi/submit-reference', { method: 'POST', body: JSON.stringify(body) }),
  upiPaymentStatus: transactionId => request(`/payments/upi/${encodeURIComponent(transactionId)}/status`),
  adminPendingPayments: () => request('/admin/payments/pending'),
  verifyUpiPayment: id => request(`/admin/payments/${encodeURIComponent(id)}/verify`, { method: 'PATCH' }),
  rejectUpiPayment: (id, reason) => request(`/admin/payments/${encodeURIComponent(id)}/reject`, { method: 'PATCH', body: JSON.stringify({ reason }) }),
  adminOverview: () => request('/admin/overview'),
  adminRevenue: () => request('/admin/revenue'),
  createAdminRefund: (paymentId, body) => request(`/admin/refunds/${encodeURIComponent(paymentId)}`, { method: 'POST', body: JSON.stringify(body) }),
  reconcileAdminRefund: paymentId => request(`/admin/refunds/${encodeURIComponent(paymentId)}/reconcile`, { method: 'POST' }),
  adminListings: () => request('/admin/listings'),
  removeAdminListing: id => request(`/admin/listings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminUsers: () => request('/admin/users'),
  adminFisherman: id => request(`/admin/fishermen/${id}`),
  registrationRequests: () => request('/admin/registration-requests'),
  acceptRegistration: id => request(`/admin/registration-requests/${id}/accept`, { method: 'PATCH' }),
  rejectRegistration: id => request(`/admin/registration-requests/${id}/reject`, { method: 'PATCH' }),
  createFisherman: body => request('/admin/fishermen', { method: 'POST', body: JSON.stringify(body) }),
  fishermanListings: () => request('/fisherman/listings'),
  fishermanSales: () => request('/fisherman/sales'),
  deleteListing: id => request(`/listings/${id}`, { method: 'DELETE' }),
  meta: () => request('/meta'),
  createListing: body => request('/listings', { method: 'POST', body: JSON.stringify(body) }),
  updateListing: (id, body) => request(`/listings/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  createAuction: (id, body) => request(`/listings/${id}/auction`, { method: 'POST', body: JSON.stringify(body) }),
  closeAuction: id => request(`/auctions/${id}/close`, { method: 'PATCH' })
};
