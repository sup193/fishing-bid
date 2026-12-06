# TideMarket API Setup

The Express API uses `@supabase/supabase-js` only on the server.

```text
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SECRET_KEY=your_backend_only_secret_key
JWT_SECRET=your_private_jwt_secret
ADMIN_PASSWORD=your_private_admin_password
RAZORPAY_KEY_ID=rzp_test_your_key_id
RAZORPAY_KEY_SECRET=your_razorpay_test_key_secret
RAZORPAY_WEBHOOK_SECRET=your_razorpay_webhook_secret
```

Never place `SUPABASE_SECRET_KEY` in `VITE_` variables or Expo configuration. Never expose it in responses or client code.

Apply the SQL migrations in version order before starting production: `../supabase/migrations/202611210001_tidemarket_schema.sql`, `../supabase/migrations/202611220001_pending_registrations.sql`, `../supabase/migrations/202611220002_password_reset.sql`, `../supabase/migrations/202611240001_fisherman_registration_approval.sql`, `../supabase/migrations/202611250001_upi_payment_review.sql`, `../supabase/migrations/202612050001_razorpay_payment_attempts.sql`, and `../supabase/migrations/202612060001_full_payment_refunds.sql`. The payment-attempt and refund functions are restricted to the Supabase service role. Direct table and storage writes remain unavailable to browser roles; Express remains the authorization boundary.

OTP email delivery uses SMTP by default. To use Resend, configure `RESEND_API_KEY` and `OTP_FROM_EMAIL` on the server. The Resend sender must use a verified domain for delivery to arbitrary users; the shared `resend.dev` test sender is routed through SMTP instead. If Resend rejects a message or is unavailable, the server tries the configured SMTP provider. For Gmail SMTP, use a Google App Password (not your account password); spaces in the 16-character app password are now removed automatically.

Buyer email verification is required only once during signup. After a successful verification, buyers can sign in with their email and password without another verification code.

## Razorpay

The API uses the official `razorpay` Node.js SDK. Configure Test Mode keys in the root `.env` for development. The public key ID is returned to the buyer's web checkout; the key secret and webhook secret remain server-side. Production requires `NODE_ENV=production` and live keys beginning `rzp_live_`; non-production requires test keys beginning `rzp_test_`.

- `POST /api/payments/razorpay/orders`: buyer-authenticated; accepts exactly one `listingId`, `auctionId`, or existing `orderId`. Amounts are read from the order in Supabase; client amounts are never used.
- `POST /api/payments/razorpay/verify`: accepts `transactionId`, `razorpay_order_id`, `razorpay_payment_id`, and `razorpay_signature`.
- `GET /api/payments/:transactionId/status`: returns status only to the buyer who owns the payment.
- `POST /api/payments/razorpay/webhook`: configure in Razorpay with `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, and `refund.failed`. Set the separate webhook signing secret in `RAZORPAY_WEBHOOK_SECRET`.

The webhook route consumes the raw body before JSON middleware. Never disable raw-body signature verification or mark a payment paid from the browser callback alone. To test, use Razorpay Test Mode and run `npm test --prefix server`; the payment API tests stub the SDK's HTTP calls and do not contact Razorpay. See the repository README for detailed checkout, live-mode, and troubleshooting instructions.

## Receipts, revenue, refunds, and notifications

- `GET /api/orders/:id/invoice` returns a PDF receipt only to the owning buyer or an administrator and only for a verified, non-practice payment. It is not a GST/tax invoice.
- `GET /api/admin/revenue` returns gross verified payments, completed refunds, net revenue, gateway/month summaries, and eligible refund cases. Demo orders are excluded.
- `POST /api/admin/refunds/:paymentId` issues a full refund only for paid orders not delivered or completed. Razorpay is processed by the SDK; UPI must first be refunded manually, then its 6–40 character reference is recorded by the admin.
- `POST /api/admin/refunds/:paymentId/reconcile` checks an unresolved Razorpay refund without issuing a second refund. A request with an uncertain provider result stays locked for reconciliation rather than being retried automatically.
- Payment success, payment failure, and refund outcomes are stored as idempotent in-app notifications for the buyer and fisherman. Buyers and fishermen can view them in their notification section.

Native Expo checkout is not supported in this repository. Do not load Razorpay's web checkout script in React Native; a future native checkout needs the official supported React Native SDK and platform-specific setup.

Run the API:

```powershell
npm run dev
```

Tests can use `TIDEMARKET_DATABASE=local` and an isolated temporary JSON file. Production rejects local database mode and requires both Supabase variables.
