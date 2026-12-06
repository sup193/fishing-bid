# Fresh TideMarket Supabase Setup

On a new project, run the migrations in order in the Supabase SQL Editor:

1. [`migrations/202611210001_tidemarket_schema.sql`](./migrations/202611210001_tidemarket_schema.sql)
2. [`migrations/202611220001_pending_registrations.sql`](./migrations/202611220001_pending_registrations.sql)
3. [`migrations/202611220002_password_reset.sql`](./migrations/202611220002_password_reset.sql)
4. [`migrations/202611240001_fisherman_registration_approval.sql`](./migrations/202611240001_fisherman_registration_approval.sql)
5. [`migrations/202611250001_upi_payment_review.sql`](./migrations/202611250001_upi_payment_review.sql)
6. [`migrations/202612060001_full_payment_refunds.sql`](./migrations/202612060001_full_payment_refunds.sql)
7. [`migrations/202612070001_remove_razorpay_payment_attempt.sql`](./migrations/202612070001_remove_razorpay_payment_attempt.sql)

For an existing Fishing Bid project with the first three migrations already applied, apply only `202611240001_fisherman_registration_approval.sql`. It replaces the OTP-consumption and fisherman-review functions, changes approval indexes to cover fishermen only, and queues existing unverified fisherman accounts for review without deleting user records.

The migration creates:

- User and registration records for the existing Express JWT/bcrypt system
- Fish categories and listings
- One or more image records per listing in `listing_images`
- Auctions, bids, bids history, and private proxy-bid state
- Orders, payments, notifications, reviews, disputes, reputation, verification history
- Price models, predictions, evaluations
- Auction chat, reports, and rate limits
- The public-read `fish-images` Storage bucket
- Indexes, constraints, row versions, RLS, and transaction functions

No old application data is imported. The SQL is intended only for a fresh database.

Set this in the backend environment:

```text
SUPABASE_URL=https://jrgkxtlcuakxvdkqygxs.supabase.co
SUPABASE_SECRET_KEY=<your-backend-only-secret-key>
```

The SQL disables direct table access for `anon` and `authenticated`. Storage permits public image reads but denies direct client writes. The backend secret key and Express authorization checks are required for writes.
