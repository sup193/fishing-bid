# TideMarket Smart Fishing Platform

TideMarket is a React/Vite web application and Expo mobile application served by an Express API. PostgreSQL is provided by Supabase. Authentication remains Express JWT plus bcrypt; the React and mobile clients do not connect directly to Supabase.

## Setup

1. Copy `.env.example` to `.env`.
2. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Use your Supabase project URL and keep the secret key only on the Express server. This repository uses Supabase/PostgreSQL, not Firebase.
3. Apply the Supabase migrations, in order, from the Supabase SQL Editor or CLI: [`202611210001_tidemarket_schema.sql`](./supabase/migrations/202611210001_tidemarket_schema.sql), [`202611220001_pending_registrations.sql`](./supabase/migrations/202611220001_pending_registrations.sql), [`202611220002_password_reset.sql`](./supabase/migrations/202611220002_password_reset.sql), [`202611240001_fisherman_registration_approval.sql`](./supabase/migrations/202611240001_fisherman_registration_approval.sql), [`202611250001_upi_payment_review.sql`](./supabase/migrations/202611250001_upi_payment_review.sql), [`202612060001_full_payment_refunds.sql`](./supabase/migrations/202612060001_full_payment_refunds.sql), and [`202612070001_remove_razorpay_payment_attempt.sql`](./supabase/migrations/202612070001_remove_razorpay_payment_attempt.sql). The refund migration adds a service-role-only refund ledger and atomic refund lifecycle functions. If your Supabase project already has the earlier migrations applied, apply only the new `202612070001_remove_razorpay_payment_attempt.sql` migration; do not rerun completed migrations. If your Supabase project already has the earlier migrations applied, apply only the new `202612070001_remove_razorpay_payment_attempt.sql` migration; do not rerun completed migrations.
4. Configure JWT/admin variables and your UPI recipient details if needed.
5. Install and run:

```powershell
npm install
npm run install:all
npm run dev
```

The web application runs at `http://localhost:5173`. The API runs at `http://localhost:5000`.

## Direct UPI payments

The marketplace uses direct UPI QR payments only. The Express API calculates the payable amount from the reserved fixed-price order or the completed auction winner's order; client-supplied amounts are ignored. Buyers scan the dynamic QR or open a UPI app, pay the exact amount, then submit the UTR/reference from their payment receipt. An order remains unpaid until an administrator checks the bank/UPI credit and approves the reference.

The configured recipient UPI ID is held server-side in `server/src/payments.js`. Update it there only when changing the business receiving account. Keep payment verification manual: generating a QR or submitting a UTR is not proof that funds were received.

- `POST /api/payments/upi/orders` — authenticated buyer; accepts one `listingId`, `auctionId`, or `orderId`. The API calculates the amount and returns the UPI URI, QR details, and transaction ID.
- `POST /api/payments/upi/submit-reference` — payment owner submits a 6–40 character UTR/reference. This changes the attempt to pending verification, not paid.
- `GET /api/payments/upi/:transactionId/status` — buyer-only payment status.
- `GET /api/admin/payments/pending` — admin queue of submitted UPI references.
- `PATCH /api/admin/payments/:id/verify` and `PATCH /api/admin/payments/:id/reject` — admin-only bank/UPI verification decision.

## Payment history, receipts, refunds, and notifications

UPI QR payments, buyer transaction history, and payment after an auction win are already part of the application. This update adds authorized downloadable PDF payment receipts, an admin revenue breakdown (gross, completed refunds, net, and monthly totals), full-refund management, and in-app payment status notifications for buyers and fishermen. Receipts are payment confirmations, not GST/tax invoices.

Refunds are admin-only, full-amount refunds for non-practice payments whose orders have not been delivered or completed. UPI refunds are manual: the administrator must complete the transfer outside TideMarket and enter its reference before recording it. A refund in progress pauses order updates. Completed refunds cancel the application order. Refunds are recorded only after the administrator has completed the transfer and entered the refund reference.

- `GET /api/orders/:id/invoice` — buyer who owns the order or admin; downloads a PDF receipt only for a verified payment.
- `GET /api/admin/revenue` — admin-only verified revenue summary, payment-method/month breakdown, and refund cases.
- `POST /api/admin/refunds/:paymentId` — admin-only full manual UPI refund. Requires `{"reference":"..."}` for the completed transfer.
- `GET /api/notifications` and `PATCH /api/notifications/:id/read` — authenticated user payment, auction, and order notifications.

### Payment troubleshooting

- **QR could not be generated:** check the API and configured recipient UPI ID.
- **Payment still pending:** submitting a UTR does not mark an order paid. Ask an administrator to verify the credit in the bank/UPI app.
- **Reference rejected:** verify the UTR against the payer's UPI receipt before resubmitting.

## Fish images

Fish photo classification requires the Python dependencies in `requirements.txt` and a trained model artifact. On Python 3.10, run `py -3.10 -m pip install -r requirements.txt`, then `py -3.10 train.py --epochs 8`. The training script uses the tracked `FishImgDataset/val/<fish-class>` layout and reproducibly creates train/validation/test splits when pre-split folders are absent. It writes `server/models/fish_classifier.keras` and `server/models/fish_labels.json`; these generated artifacts are ignored by Git and must be provisioned on the API host. Until both artifacts and TensorFlow are installed on the host, `/api/fish-detection` returns 503 and users can select the species manually.

Fish photo classification requires the Python dependencies in `requirements.txt` and a trained model artifact. On Python 3.10, run `py -3.10 -m pip install -r requirements.txt`, then `py -3.10 train.py --epochs 8`. The training script uses the tracked `FishImgDataset/val/<fish-class>` layout and reproducibly creates train/validation/test splits when pre-split folders are absent. It writes `server/models/fish_classifier.keras` and `server/models/fish_labels.json`; these generated artifacts are ignored by Git and must be provisioned on the API host. Until both artifacts and TensorFlow are installed on the host, `/api/fish-detection` returns 503 and users can select the species manually.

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
