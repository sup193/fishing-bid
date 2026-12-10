# TideMarket API Setup

The Express API uses `@supabase/supabase-js` only on the server.

```text
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SECRET_KEY=your_backend_only_secret_key
JWT_SECRET=your_private_jwt_secret
ADMIN_PASSWORD=your_private_admin_password
```

Never place `SUPABASE_SECRET_KEY` in `VITE_` variables or Expo configuration. Never expose it in responses or client code.

Apply the SQL migrations in version order before starting production: `../supabase/migrations/202611210001_tidemarket_schema.sql`, `../supabase/migrations/202611220001_pending_registrations.sql`, `../supabase/migrations/202611220002_password_reset.sql`, `../supabase/migrations/202611240001_fisherman_registration_approval.sql`, `../supabase/migrations/202611250001_upi_payment_review.sql`, `../supabase/migrations/202612060001_full_payment_refunds.sql`, and `../supabase/migrations/202612070001_remove_razorpay_payment_attempt.sql`. If the earlier migrations are already applied, apply only the new `202612070001_remove_razorpay_payment_attempt.sql`; do not rerun them. The refund functions are restricted to the Supabase service role. Direct table and storage writes remain unavailable to browser roles; Express remains the authorization boundary.

OTP email delivery uses SMTP by default. To use Resend, configure `RESEND_API_KEY` and `OTP_FROM_EMAIL` on the server. The Resend sender must use a verified domain for delivery to arbitrary users; the shared `resend.dev` test sender is routed through SMTP instead. If Resend rejects a message or is unavailable, the server tries the configured SMTP provider. For Gmail SMTP, use a Google App Password (not your account password); spaces in the 16-character app password are now removed automatically.

Buyer email verification is required only once during signup by default. After a successful verification, buyers can sign in with their email and password without another verification code. To temporarily test locally without signup email delivery, set `EMAIL_VERIFICATION_REQUIRED=false` in `server/.env`. Buyers are created as verified and can sign in immediately; fishermen are still sent to the existing admin-approval queue and cannot sign in until approved. Restore the setting to `true` (or remove it) to require signup verification again. Password-reset verification is unaffected, and production startup rejects a `false` setting.

## Direct UPI payments

The API creates a server-calculated UPI payment URI for fixed-price and winning-auction orders. Buyers submit their UTR/reference after paying; the payment remains unpaid until an administrator verifies the incoming credit. The UPI recipient is configured in `src/payments.js`.

- `POST /api/payments/upi/orders`: buyer-authenticated; accepts one `listingId`, `auctionId`, or existing `orderId`. The API ignores client-provided amounts.
- `POST /api/payments/upi/submit-reference`: records a buyer's UTR/reference as pending verification.
- `GET /api/payments/upi/:transactionId/status`: status for the owning buyer.
- `GET /api/admin/payments/pending`, `PATCH /api/admin/payments/:id/verify`, and `PATCH /api/admin/payments/:id/reject`: administrator review of UPI references.

## Receipts, revenue, refunds, and notifications

- `GET /api/orders/:id/invoice` returns a PDF receipt only to the owning buyer or an administrator and only for a verified, non-practice payment. It is not a GST/tax invoice.
- `GET /api/admin/revenue` returns gross verified UPI payments, completed refunds, net revenue, UPI/month summaries, and eligible refund cases. Demo orders are excluded.
- `POST /api/admin/refunds/:paymentId` issues a full refund only for paid orders not delivered or completed. UPI must first be refunded manually, then its 6–40 character reference is recorded by the admin.
- Payment success, payment failure, and refund outcomes are stored as idempotent in-app notifications for the buyer and fisherman. Buyers and fishermen can view them in their notification section.

The native Expo app can view transaction history; UPI QR checkout is currently completed in the web app.

Run the API:

```powershell
npm run dev
```

Tests can use `TIDEMARKET_DATABASE=local` and an isolated temporary JSON file. Production rejects local database mode and requires both Supabase variables.
