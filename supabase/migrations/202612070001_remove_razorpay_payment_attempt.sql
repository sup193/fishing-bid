-- Remove the unused third-party checkout attempt RPC.
-- Keep existing payment rows and historical migration files intact.
DROP FUNCTION IF EXISTS public.tidemarket_create_razorpay_payment_attempt(
  text, text, text, text, timestamptz
);
