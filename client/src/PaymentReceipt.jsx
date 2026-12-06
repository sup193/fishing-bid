import React from 'react';

const safe = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

export default function PaymentReceipt({ payment }) {
  const status = payment.status === 'paid' ? 'PAYMENT APPROVED'
    : payment.status === 'rejected' ? 'PAYMENT REJECTED'
      : payment.status === 'pending_verification' ? 'PAYMENT SUBMITTED — PENDING VERIFICATION'
        : 'PAYMENT INITIATED — NOT YET PAID';
  const date = payment.referenceSubmittedAt || payment.paidAt || payment.createdAt;
  const formatted = date ? new Date(date).toLocaleString('en-IN') : '—';
  const receiptNo = `FB-${String(payment.id || '').replace(/[^a-z0-9]/gi, '').slice(-12).toUpperCase()}`;
  const print = () => {
    const popup = window.open('', '_blank', 'noopener,noreferrer,width=720,height=800');
    if (!popup) {
      window.alert('Allow pop-ups to print or save this receipt as PDF.');
      return;
    }
    popup.document.write(`<!doctype html><html><head><title>Fishing Bid Receipt ${safe(receiptNo)}</title><style>
      body{font:15px Arial,sans-serif;color:#17323a;padding:36px;max-width:680px;margin:auto}
      h1{font-size:24px;margin-bottom:4px}.muted{color:#60747a}.status{padding:12px;background:#eef5f3;border-radius:8px;font-weight:bold;margin:24px 0}
      dl{display:grid;grid-template-columns:180px 1fr;gap:14px;border-top:1px solid #ddd;padding-top:18px}
      dt{color:#60747a}dd{margin:0;font-weight:600;overflow-wrap:anywhere}
      .notice{margin-top:28px;padding:14px;background:#fff6e8;border-radius:8px;font-size:13px}
      @media print{body{padding:0}}
    </style></head><body><h1>Fishing Bid</h1><div class="muted">UPI payment acknowledgement</div>
      <div class="status">${safe(status)}</div>
      <dl>
        <dt>Receipt number</dt><dd>${safe(receiptNo)}</dd>
        <dt>Order number</dt><dd>${safe(payment.orderNumber || payment.order || '—')}</dd>
        <dt>Amount</dt><dd>₹${safe(Number(payment.amount || 0).toFixed(2))}</dd>
        <dt>Payment method</dt><dd>UPI</dd>
        <dt>Paid to</dt><dd>Supriya · itssupriyak1@okaxis</dd>
        <dt>UPI UTR</dt><dd>${safe(payment.upiUtr || 'Not submitted')}</dd>
        <dt>Payment reference</dt><dd>${safe(payment.upiPaymentReference || payment.id)}</dd>
        <dt>Date</dt><dd>${safe(formatted)}</dd>
      </dl>
      <div class="notice">${payment.status === 'paid'
        ? 'Payment approved by the Fishing Bid administrator after checking the received funds.'
        : 'This is an acknowledgement of submitted payment details only. It is not proof that funds have been received. The order remains unpaid until an administrator verifies the bank/UPI credit.'}</div>
      <script>window.onload=()=>window.print()</script></body></html>`);
    popup.document.close();
  };
  return <article className="payment-receipt" aria-label="Payment acknowledgement receipt">
    <div><strong>Fishing Bid · Payment receipt</strong><span>{receiptNo}</span></div>
    <p><strong>₹{Number(payment.amount || 0).toFixed(2)}</strong></p>
    <p>{status}</p>
    <small>Order {payment.orderNumber || payment.order || '—'} · {formatted}</small>
    <small>Payee: Supriya · itssupriyak1@okaxis</small>
    {payment.upiUtr && <small>UTR: {payment.upiUtr}</small>}
    <button className="button secondary small" type="button" onClick={print}>Download / Print PDF</button>
  </article>;
}
