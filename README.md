# TideMarket Smart Fishing Platform

TideMarket is a React/Vite web application and Expo mobile application served by an Express API. PostgreSQL is provided by Supabase. Authentication remains Express JWT plus bcrypt; the React and mobile clients do not connect directly to Supabase.

## Setup

1. Copy `.env.example` to `.env`.
2. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Use your Supabase project URL and keep the secret key only on the Express server. This repository uses Supabase/PostgreSQL, not Firebase.
3. Apply the Supabase migrations, in order, from the Supabase SQL Editor or CLI: [`202611210001_tidemarket_schema.sql`](./supabase/migrations/202611210001_tidemarket_schema.sql), [`202611220001_pending_registrations.sql`](./supabase/migrations/202611220001_pending_registrations.sql), [`202611220002_password_reset.sql`](./supabase/migrations/202611220002_password_reset.sql), [`202611240001_fisherman_registration_approval.sql`](./supabase/migrations/202611240001_fisherman_registration_approval.sql), [`202611250001_upi_payment_review.sql`](./supabase/migrations/202611250001_upi_payment_review.sql), [`202612050001_razorpay_payment_attempts.sql`](./supabase/migrations/202612050001_razorpay_payment_attempts.sql), and [`202612060001_full_payment_refunds.sql`](./supabase/migrations/202612060001_full_payment_refunds.sql). The Razorpay migration adds the serialized payment-attempt function; the refund migration adds a service-role-only refund ledger and atomic refund lifecycle functions.
4. Configure the Razorpay test credentials as described below, plus JWT/admin variables if needed.
5. Install and run:

```powershell
npm install
npm run install:all
npm run dev
```

The web application runs at `http://localhost:5173`. The API runs at `http://localhost:5000`.

## Razorpay payments

The web checkout uses Razorpay Checkout with the official Node.js SDK on the Express API. Razorpay secrets stay on the server. Fixed-price checkouts use a server-created order and listing reservation; completed auction checkouts are limited to the recorded winning buyer and use the persisted winning order amount. Checkout callbacks are verified against Razorpay, and captured payments are finalized atomically in the existing `payments`, `orders`, and `listings` records. A browser callback or closing the popup does not mark an order paid. UPI QR checkout and its administrator verification workflow remain available.

### Test-mode setup

1. Create a Razorpay account and enable **Test Mode**.
2. In **Account & Settings → API Keys**, generate a test key pair.
3. Put the credentials in the root `.env`:

   ```text
   RAZORPAY_KEY_ID=rzp_test_your_key_id
   RAZORPAY_KEY_SECRET=your_razorpay_test_key_secret
   RAZORPAY_WEBHOOK_SECRET=your_razorpay_webhook_secret
   ```

4. Start the API and web app with `npm run dev`. The server rejects test keys in production and live keys outside production.
5. Sign in as a buyer, choose a fixed-price catch or a completed auction you won, then use **Pay securely with Razorpay**. Use Razorpay's published test payment details; do not use live credentials for local testing.

### Payment APIs

- `POST /api/payments/razorpay/orders` — authenticated buyer only. Send exactly one selector: `{"listingId":"..."}`, `{"auctionId":"..."}`, or `{"orderId":"..."}`. For listing/auction selectors the API creates or finds the application order. The backend checks ownership, winner/availability, and the actual payable amount; any client-supplied amount is ignored.
- `POST /api/payments/razorpay/verify` — authenticated order owner only. Send `{"transactionId":"...","razorpay_order_id":"...","razorpay_payment_id":"...","razorpay_signature":"..."}`. The API validates the signature, fetches the payment from Razorpay, checks order/amount/currency, captures authorized payments, and finalizes only a captured payment.
- `GET /api/payments/:transactionId/status` — authenticated buyer who owns the payment attempt. Returns transaction status and non-secret details for refresh/reconciliation.
- `POST /api/payments/razorpay/webhook` — configure this URL in the Razorpay Dashboard. It validates `X-Razorpay-Signature` against the raw request body and reconciles payment and refund events idempotently.

An order-creation success response includes the public `keyId`, `gatewayOrderId`, `transactionId`, `orderNumber`, `currency`, and `amount` in **paise** (for example `1500000` for ₹15,000). The browser sends the returned Razorpay order/payment/signature values to the verification endpoint; it never sends a trusted amount. Verification and status responses return `transactionId`, `orderNumber`, `amount` in **rupees**, `currency`, `gateway`, `status`, `paymentMethod`, `createdAt`, `paidAt`, `verifiedAt`, and `failureReason`. Secrets and card details are never returned or stored. The browser only shows success when verification or a reconciled status response reports `paid`.

Webhook setup in Razorpay: add the deployed URL ending in `/api/payments/razorpay/webhook`, generate a webhook secret, and subscribe to `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, and `refund.failed`. Set that secret as `RAZORPAY_WEBHOOK_SECRET`; it is separate from the API key secret. The endpoint must be reachable over HTTPS in production.

## Payment history, receipts, refunds, and notifications

UPI QR payments, buyer transaction history, and payment after an auction win are already part of the application. This update adds authorized downloadable PDF payment receipts, an admin revenue breakdown (gross, completed refunds, net, and monthly totals), full-refund management, and in-app payment status notifications for buyers and fishermen. Receipts are payment confirmations, not GST/tax invoices.

Refunds are admin-only, full-amount refunds for non-practice payments whose orders have not been delivered or completed. Razorpay refunds are created through the Razorpay SDK and finalized only when Razorpay reports completion; pending or ambiguous results can be reconciled via refund webhooks or the admin dashboard. UPI refunds are manual: the administrator must complete the transfer outside TideMarket and enter its reference before recording it. A refund in progress pauses order updates. Completed refunds cancel the application order. The API does not automatically retry uncertain Razorpay refund requests.

- `GET /api/orders/:id/invoice` — buyer who owns the order or admin; downloads a PDF receipt only for a verified payment.
- `GET /api/admin/revenue` — admin-only verified revenue summary, payment-method/month breakdown, and refund cases.
- `POST /api/admin/refunds/:paymentId` — admin-only full refund. Razorpay body may include `reason`; UPI requires `{"reference":"..."}` for the completed manual transfer.
- `POST /api/admin/refunds/:paymentId/reconcile` — admin-only reconciliation for an unresolved Razorpay refund. Do not retry a refund with an uncertain provider result.
- `GET /api/notifications` and `PATCH /api/notifications/:id/read` — authenticated user payment, auction, and order notifications.

### Live mode and troubleshooting

For production, set `NODE_ENV=production`, replace the test values with live API keys beginning `rzp_live_`, and configure a production webhook and its secret. Keep all credentials in server-side environment variables, never in `VITE_` or Expo variables. Do not mix test and live keys.

Common issues:

- **Credentials not configured:** check the root `.env`, restart the API, and ensure the key prefix matches the environment.
- **Checkout could not start:** verify the API can reach Razorpay and that its API key pair is valid.
- **Payment signature could not be verified:** do not retry using an unverified callback; check transaction status and webhook delivery.
- **Payment still pending after checkout closes or a network interruption:** refresh transaction status and allow the webhook to reconcile it before attempting another payment.
- **Webhook signature rejected:** use the webhook secret (not the API key secret), and preserve the raw request body in middleware.

Native Expo checkout is not implemented: the mobile app does not load the web Checkout script. Buyers can complete payment on the web app, while mobile can view transaction status. A native integration requires Razorpay's supported React Native SDK, native Android/iOS configuration, and a mobile checkout flow using the same backend order and verification APIs.

## Fish images

Listing uploads use the Supabase `fish-images` storage bucket. The Express `/api/uploads/image` endpoint validates and uploads fish photos and returns a public URL plus storage path. The bucket permits public reads and denies direct browser/client writes; the backend service secret uploads images and then stores metadata in `listing_images`. The existing listing UI remains unchanged.

## Database behavior

Supabase credentials require PostgreSQL mode. Non-production tests may use the isolated local JSON adapter, but production does not fall back to local storage. Auction bids, listing reservations, buyout orders, settlement, and payment finalization use PostgreSQL transaction functions and row constraints.

Run validation:

```powershell
npm test --prefix server
npm run build --prefix client
npm run test:e2e --prefix client
npm run lint --prefix mobile
npx expo export --platform web
```
