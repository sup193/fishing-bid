export const UPI_RECIPIENT_ID = 'itssupriyak1@okaxis';

export function createUpiPaymentUri({ amount, orderNumber, transactionReference }) {
  const params = new URLSearchParams({
    pa: UPI_RECIPIENT_ID,
    pn: 'Fishing Bid',
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: `Fishing Bid order ${orderNumber}`,
    tr: transactionReference
  });
  return `upi://pay?${params.toString()}`;
}
