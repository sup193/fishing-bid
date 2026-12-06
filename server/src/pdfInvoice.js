function pdfText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/[\\()]/g, '\\$&')
    .slice(0, 110);
}

function makePdf(lines) {
  const commands = [
    'BT',
    '/F1 16 Tf',
    '50 790 Td',
    `(${pdfText(lines[0])}) Tj`,
    '/F1 10 Tf',
    ...lines.slice(1).map(line => `0 -18 Td (${pdfText(line)}) Tj`),
    'ET'
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(commands, 'ascii')} >>\nstream\n${commands}\nendstream`
  ];
  let document = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(document, 'ascii'));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(document, 'ascii');
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  document += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(document, 'ascii');
}

export function createPaymentReceiptPdf({ order, payment, buyer, fisherman, listing }) {
  const quantity = Number(order.quantity || 0);
  const amount = Number(order.amount || payment.amount || 0);
  return makePdf([
    'TideMarket payment receipt',
    'Receipt only; this document does not represent a GST or tax invoice.',
    `Order: ${order.orderNumber || order.id}`,
    `Payment status: ${payment.status === 'refunded' ? 'REFUNDED' : 'PAID'}`,
    `Payment date: ${payment.paidAt || payment.verifiedAt || 'Unavailable'}`,
    `Buyer: ${buyer?.name || 'Buyer'}`,
    `Fisherman: ${fisherman?.name || 'Fisherman'}`,
    `Catch: ${listing?.fishType || 'Fish order'}`,
    `Quantity: ${quantity.toFixed(3)} kg`,
    `Unit amount: INR ${quantity > 0 ? (amount / quantity).toFixed(2) : '0.00'} per kg`,
    `Total amount: INR ${amount.toFixed(2)}`,
    `Payment method: ${payment.paymentMethod || payment.gateway || 'Payment'}`,
    `Transaction reference: ${payment.gatewayPaymentId || payment.upiUtr || order.transactionRef || 'Unavailable'}`
  ]);
}
