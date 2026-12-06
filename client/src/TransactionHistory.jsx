import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';

const paymentStatusLabels = {
  creating: 'Awaiting payment',
  pending: 'Awaiting payment',
  pending_verification: 'Pending verification',
  paid: 'Paid',
  rejected: 'Rejected',
  failed: 'Failed',
  refunded: 'Refunded'
};

function paymentMethodLabel(transaction) {
  if (transaction.gateway === 'upi' || transaction.paymentMethod === 'upi_qr') return 'UPI QR';
  if (transaction.gateway === 'razorpay') return 'Razorpay';
  return transaction.paymentMethod || transaction.gateway || 'Payment';
}

function formattedDate(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : 'Date unavailable';
}

export default function TransactionHistory({ title = 'Transaction history', admin = false }) {
  const [transactions, setTransactions] = useState([]);
  const [pendingPayments, setPendingPayments] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reviewingId, setReviewingId] = useState('');
  const [downloadingId, setDownloadingId] = useState('');

  const load = useCallback(async () => {
    setError('');
    const [history, pending] = await Promise.all([
      api.transactions(),
      admin ? api.adminPendingPayments() : Promise.resolve([])
    ]);
    setTransactions(history);
    setPendingPayments(pending);
  }, [admin]);

  useEffect(() => {
    let active = true;
    const refresh = () => load().catch(err => { if (active) setError(err.message); });
    refresh();
    // Keep the admin queue current so newly submitted payments appear without a manual refresh.
    const interval = window.setInterval(refresh, 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, [load]);

  const review = async (payment, action) => {
    const actionLabel = action === 'verify' ? 'approve' : 'reject';
    const prompt = action === 'verify'
      ? `Confirm that ₹${Number(payment.amount).toFixed(2)} was received for order ${payment.orderNumber}, then approve this payment?`
      : `Reject the submitted UTR for order ${payment.orderNumber}? The order will remain unpaid.`;
    if (!window.confirm(prompt)) return;
    setError('');
    setMessage('');
    setReviewingId(payment.id);
    try {
      const result = action === 'verify'
        ? await api.verifyUpiPayment(payment.id)
        : await api.rejectUpiPayment(payment.id, '');
      setMessage(result.message || `Payment ${actionLabel}d.`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setReviewingId('');
    }
  };

  const downloadReceipt = async transaction => {
    setError('');
    setDownloadingId(transaction.id);
    try {
      const blob = await api.downloadInvoice(transaction.order);
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `TideMarket-Receipt-${String(transaction.orderNumber || transaction.order).replace(/[^a-z\d_-]/gi, '_')}.pdf`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloadingId('');
    }
  };

  return <section className="panel transaction-panel">
    {admin && <section className="upi-admin-review" aria-labelledby="upi-review-title">
      <div className="panel-title"><div><p className="kicker">MANUAL PAYMENT REVIEW</p><h2 id="upi-review-title">UPI Payment Verification</h2></div><span>{pendingPayments.length} awaiting verification</span></div>
      {message && <p className="success-notice" role="status">{message}</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      {pendingPayments.map(payment => <article className="upi-review-line" key={payment.id}>
        <div className="upi-review-details">
          <strong>Order {payment.orderNumber} · {payment.fishType}</strong>
          <span>Transaction ID: {payment.id}</span>
          <span>Buyer: {payment.buyer?.name || 'Unknown buyer'}{payment.buyer?.email ? ` · ${payment.buyer.email}` : ''}</span>
          <span>Fisherman: {payment.fisherman?.name || 'Unknown fisherman'}</span>
          <span>Amount: ₹{Number(payment.amount).toFixed(2)} · UPI ID: {payment.upiRecipientId}</span>
          <span>Submitted UTR: <strong>{payment.upiUtr}</strong></span>
          <small>{formattedDate(payment.referenceSubmittedAt)} · {payment.status.replaceAll('_', ' ')}</small>
          <small>Check the actual credit in the recipient bank/UPI account before approving. A screenshot or UTR alone is not proof.</small>
        </div>
        <div className="upi-review-actions">
          <button className="button small primary" type="button" onClick={() => review(payment, 'verify')} disabled={Boolean(reviewingId)}>
            {reviewingId === payment.id ? 'Reviewing…' : 'Verify'}
          </button>
          <button className="button small secondary" type="button" onClick={() => review(payment, 'reject')} disabled={Boolean(reviewingId)}>
            {reviewingId === payment.id ? 'Reviewing…' : 'Reject'}
          </button>
        </div>
      </article>)}
      {!pendingPayments.length && <p className="empty">No UPI payments awaiting verification.</p>}
    </section>}
    <div className="panel-title"><h2>{title}</h2><span>{transactions.length} payment attempts</span></div>
    {!admin && error && <p className="notice" role="alert">{error}</p>}
    {transactions.map(transaction => {
      const status = paymentStatusLabels[transaction.status] || transaction.status;
      return <article className="transaction-line" key={transaction.id}>
        <div className="transaction-details">
          <strong>{transaction.fishType} · Order {transaction.orderNumber || transaction.order}</strong>
          <small>Transaction ID: {transaction.id}</small>
          <small>{paymentMethodLabel(transaction)}{transaction.upiUtr ? ` · UTR ${transaction.upiUtr}` : ''}</small>
          <small>{formattedDate(transaction.referenceSubmittedAt || transaction.paidAt || transaction.createdAt)} · {transaction.quantity} kg</small>
          {transaction.gateway === 'upi' && <div className="receipt-actions">
            <button className="button secondary small" type="button" onClick={() => window.print()}>Print / Save receipt as PDF</button>
          </div>}
          {transaction.demo && <small className="practice-history-note">Practice data · no real payment processed</small>}
        </div>
        <div className="transaction-amount">
          <strong>₹{Number(transaction.amount || 0).toFixed(2)}</strong>
          <span className={`transaction-status transaction-${transaction.status}`}>{status}</span>
          {!transaction.demo && ['paid', 'refunded'].includes(transaction.status) && transaction.order
            && <button className="button small secondary" type="button" onClick={() => downloadReceipt(transaction)} disabled={Boolean(downloadingId)}>
              {downloadingId === transaction.id ? 'Preparing…' : 'Download receipt'}
            </button>}
        </div>
      </article>;
    })}
    {!error && transactions.length === 0 && <p className="empty">Payments and their status will appear here.</p>}
  </section>;
}
