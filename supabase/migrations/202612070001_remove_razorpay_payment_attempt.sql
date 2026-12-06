-- Remove unused third-party checkout RPCs.
-- Keep existing payment rows and historical migration files intact.
DROP FUNCTION IF EXISTS public.tidemarket_create_razorpay_payment_attempt(
  text, text, text, text, timestamptz
);
DROP FUNCTION IF EXISTS public.tidemarket_mark_payment_paid(text, jsonb);
