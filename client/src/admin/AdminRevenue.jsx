import { useCallback, useEffect, useState } from 'react';
import { CircleDollarSign, RefreshCw } from 'lucide-react';
import { api } from '../api.js';

const money = amount => `INR ${Number(amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function AdminRevenue() {
  const [data, setData] = useState(null);
  const [references, setReferences] = useState({});
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState('');

  const load = useCallback(async () => {
    setError('');
    setData(await api.adminRevenue());
  }, []);

  useEffect(() => {
    load().catch(loadError => setError(loadError.message));
  }, [load]);

  const startRefund = async row => {
    const confirmed = window.confirm(`Issue a full refund of ${money(row.amount)} for order ${row.orderNumber}? This will cancel the order.`);
    if (!confirmed) return;
    const reference = references[row.paymentId]?.trim() || '';
    if (row.gateway === 'upi' && !/^[a-z\d]{6,40}$/i.test(reference)) {
      setError('Enter the completed UPI refund reference (6–40 letters or numbers).');
      return;
    }
    setError('');
    setMessage('');
    setBusyId(row.paymentId);
    try {
      const result = await api.createAdminRefund(row.paymentId, {
        ...(row.gateway === 'upi' ? { reference } : {})
      });
      setMessage(result.message || 'Refund status updated.');
      await load();
    } catch (requestError) {
      setError(requestError.message);
      try {
        setData(await api.adminRevenue());
      } catch (loadError) {
        setError(`${requestError.message}. Revenue data could not be refreshed: ${loadError.message}`);
      }
    } finally {
      setBusyId('');
    }
  };

  const reconcileRefund = async row => {
    setError('');
    setMessage('');
    setBusyId(row.paymentId);
    try {
      const result = await api.reconcileAdminRefund(row.paymentId);
      setMessage(`Refund status: ${result.refund?.status || 'updated'}.`);
      await load();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusyId('');
    }
  };

  return <section className="panel admin-page admin-revenue-page">
    <div className="panel-title"><div><p className="kicker">PAYMENT PERFORMANCE</p><h2>Revenue &amp; refunds</h2></div><button className="admin-refresh" type="button" onClick={() => load().catch(loadError => setError(loadError.message))}><RefreshCw size={15} /> Refresh</button></div>
    <p className="history-note">Totals include verified, non-practice payments. Net revenue is gross paid volume less completed full refunds.</p>
    {error && <p className="notice" role="alert">{error}</p>}
    {message && <p className="success-notice" role="status">{message}</p>}
    {!data && !error && <p role="status">Loading revenue data…</p>}
    {data && <>
      <div className="metrics admin-metrics">
        <RevenueMetric label="Gross paid" amount={data.summary.grossPaid} detail={`${data.summary.paidTransactionCount} verified payments`} />
        <RevenueMetric label="Refunded" amount={data.summary.refunded} detail={`${data.summary.refundedTransactionCount} completed refunds`} />
        <RevenueMetric label="Net revenue" amount={data.summary.netRevenue} detail="After completed refunds" />
      </div>
      <section className="revenue-breakdown" aria-label="Revenue by payment method">
        <h3>Payment methods</h3>
        {data.byGateway.map(item => <article className="sale-line" key={item.gateway}>
          <strong>{item.gateway === 'razorpay' ? 'Razorpay' : 'UPI'}</strong>
          <span>Gross {money(item.grossPaid)} · Refunded {money(item.refunded)} · Net {money(item.netRevenue)}</span>
          <small>{item.transactions} verified transactions</small>
        </article>)}
        {!data.byGateway.length && <p className="empty">Verified payment totals will appear here.</p>}
      </section>
      <section className="revenue-breakdown" aria-label="Monthly revenue">
        <h3>Recent monthly totals</h3>
        {data.monthly.map(item => <article className="sale-line" key={item.month}>
          <strong>{new Date(`${item.month}-01T00:00:00.000Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}</strong>
          <span>Gross {money(item.grossPaid)} · Refunded {money(item.refunded)} · Net {money(item.netRevenue)}</span>
        </article>)}
        {!data.monthly.length && <p className="empty">No verified payments have been recorded yet.</p>}
      </section>
      <section className="revenue-breakdown" aria-label="Refund management">
        <h3>Order refund management</h3>
        <p className="history-note">Full refunds are allowed only before delivery or completion. Razorpay refunds are automated; UPI refunds require a completed manual transfer and reference.</p>
        {data.refunds.map(row => <article className="refund-case" key={row.paymentId}>
          <div className="refund-case-details">
            <strong>Order {row.orderNumber} · {row.fishType}</strong>
            <small>Buyer: {row.buyer?.name || 'Unknown buyer'} · Fisherman: {row.fisherman?.name || 'Unknown fisherman'}</small>
            <small>{row.gateway === 'razorpay' ? 'Razorpay' : 'UPI'} · {money(row.amount)} · Order status: {row.orderStatus}</small>
            {row.refund && <small>Refund: {row.refund.status}{row.refund.gatewayRefundId ? ` · ${row.refund.gatewayRefundId}` : ''}{row.refund.reference ? ` · Reference ${row.refund.reference}` : ''}</small>}
            {row.refund?.gatewayError && <small>{row.refund.gatewayError}</small>}
          </div>
          {row.canRefund && <div className="refund-case-actions">
            {row.gateway === 'upi' && <label>Completed refund reference<input
              value={references[row.paymentId] || ''}
              onChange={event => setReferences(current => ({ ...current, [row.paymentId]: event.target.value }))}
              maxLength={40}
              autoComplete="off"
            /></label>}
            <button className="button small primary" type="button" onClick={() => startRefund(row)} disabled={Boolean(busyId)}>
              {busyId === row.paymentId ? 'Processing…' : 'Issue full refund'}
            </button>
          </div>}
          {row.gateway === 'razorpay' && ['processing', 'pending'].includes(row.refund?.status)
            && <button className="button small secondary" type="button" onClick={() => reconcileRefund(row)} disabled={Boolean(busyId)}>
              {busyId === row.paymentId ? 'Checking…' : 'Reconcile with Razorpay'}
            </button>}
          {row.refund?.status === 'failed' && <small className="refund-review-note">Refund failed; review the gateway before starting another refund.</small>}
        </article>)}
        {!data.refunds.length && <p className="empty">No verified payments are currently eligible for refund review.</p>}
      </section>
    </>}
  </section>;
}

function RevenueMetric({ label, amount, detail }) {
  return <article className="metric">
    <span className="metric-icon"><CircleDollarSign size={17} /></span>
    <span>{label}</span>
    <strong>{money(amount)}</strong>
    <small>{detail}</small>
  </article>;
}
