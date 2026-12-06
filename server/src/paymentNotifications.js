import { insert } from './db.js';

const paymentMessages = {
  paid: {
    type: 'payment_success',
    title: 'Payment confirmed',
    buyerMessage: amount => `Your payment of INR ${amount} for order {orderNumber} was confirmed.`,
    fishermanMessage: amount => `A payment of INR ${amount} was confirmed for order {orderNumber}.`
  },
  failed: {
    type: 'payment_failure',
    title: 'Payment not completed',
    buyerMessage: amount => `Your payment of INR ${amount} for order {orderNumber} was not completed.`,
    fishermanMessage: amount => `Payment for order {orderNumber} (INR ${amount}) was not completed.`
  },
  rejected: {
    type: 'payment_failure',
    title: 'Payment not verified',
    buyerMessage: amount => `Your payment reference for order {orderNumber} (INR ${amount}) could not be verified.`,
    fishermanMessage: amount => `The payment reference for order {orderNumber} (INR ${amount}) was not verified.`
  },
  refunded: {
    type: 'payment_refund',
    title: 'Payment refunded',
    buyerMessage: amount => `Your full refund of INR ${amount} for order {orderNumber} has been confirmed.`,
    fishermanMessage: amount => `The payment for order {orderNumber} (INR ${amount}) was refunded.`
  },
  refund_failed: {
    type: 'payment_refund',
    title: 'Refund needs review',
    buyerMessage: amount => `Your refund of INR ${amount} for order {orderNumber} could not be completed and needs admin review.`,
    fishermanMessage: amount => `The refund for order {orderNumber} (INR ${amount}) needs admin review.`
  },
  refund_pending: {
    type: 'payment_refund',
    title: 'Refund processing',
    buyerMessage: amount => `Your full refund of INR ${amount} for order {orderNumber} is being processed.`,
    fishermanMessage: amount => `A full refund for order {orderNumber} (INR ${amount}) is being processed.`
  }
};

export async function notifyPaymentStatus(payment, status, order) {
  const message = paymentMessages[status];
  if (!message || !order) return;
  const amount = Number(payment.amount || order.amount || 0).toFixed(2);
  const orderNumber = order.orderNumber || order.id;
  const recipients = [
    { id: payment.buyer || order.buyer, message: message.buyerMessage(amount) },
    { id: payment.fisherman || order.fisherman, message: message.fishermanMessage(amount) }
  ];
  for (const recipient of recipients) {
    if (!recipient.id) continue;
    try {
      await insert('notifications', {
        user: recipient.id,
        type: message.type,
        title: message.title,
        message: recipient.message.replaceAll('{orderNumber}', orderNumber),
        read: false
      }, `payment_${payment.id}_${status}_${recipient.id}`);
    } catch (error) {
      console.error(`Payment notification failed for ${recipient.id}:`, error.message);
    }
  }
}
