CREATE OR REPLACE FUNCTION public.tidemarket_create_razorpay_payment_attempt(
  p_payment_id text,
  p_order_id text,
  p_buyer_id text,
  p_mode text,
  p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  order_row public.orders%ROWTYPE;
  listing_row public.listings%ROWTYPE;
  auction_row public.auctions%ROWTYPE;
  payment_row public.payments%ROWTYPE;
  amount_in_paise numeric;
BEGIN
  SELECT * INTO order_row
    FROM public.orders
   WHERE id = p_order_id
   FOR UPDATE;
  IF NOT FOUND OR order_row.buyer <> p_buyer_id THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF order_row."paymentStatus" = 'paid' THEN
    RETURN jsonb_build_object('status', 'already_paid');
  END IF;
  IF COALESCE(order_row."paymentStatus", 'pending') NOT IN ('pending', 'failed')
    OR COALESCE(order_row."orderStatus", '') IN ('cancelled', 'canceled', 'expired') THEN
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('test', 'live') THEN
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;
  amount_in_paise := order_row.amount * 100;
  IF order_row.amount IS NULL OR order_row.amount <= 0
    OR amount_in_paise <> trunc(amount_in_paise)
    OR amount_in_paise > 9007199254740991 THEN
    RETURN jsonb_build_object('status', 'invalid_amount');
  END IF;

  IF order_row."purchaseType" = 'buyout' THEN
    SELECT * INTO listing_row
      FROM public.listings
     WHERE id = order_row.listing
     FOR UPDATE;
    IF NOT FOUND OR listing_row.status <> 'reserved'
      OR listing_row."reservedBy" <> p_buyer_id
      OR listing_row."saleMode" <> 'sale' THEN
      RETURN jsonb_build_object('status', 'ineligible');
    END IF;
  ELSIF order_row."purchaseType" = 'auction' THEN
    SELECT * INTO auction_row
      FROM public.auctions
     WHERE id = order_row.auction
     FOR UPDATE;
    IF NOT FOUND OR auction_row.status <> 'completed'
      OR auction_row.winner <> p_buyer_id THEN
      RETURN jsonb_build_object('status', 'ineligible');
    END IF;
  ELSE
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;

  SELECT * INTO payment_row
    FROM public.payments
   WHERE "order" = p_order_id
     AND status IN ('creating', 'pending', 'pending_verification')
   ORDER BY "createdAt" DESC
   LIMIT 1
   FOR UPDATE;
  IF FOUND THEN
    IF payment_row.gateway = 'razorpay'
      AND payment_row.status = 'pending'
      AND payment_row."gatewayOrderId" IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'existing', 'payment', to_jsonb(payment_row));
    END IF;
    RETURN jsonb_build_object('status', 'active_other_payment');
  END IF;

  INSERT INTO public.payments (
    id, "order", "orderNumber", buyer, fisherman, listing, amount, currency,
    gateway, status, mode, demo, "createdAt", "updatedAt"
  ) VALUES (
    p_payment_id, order_row.id, order_row."orderNumber", order_row.buyer,
    order_row.fisherman, order_row.listing, order_row.amount, 'INR',
    'razorpay', 'creating', p_mode, order_row.demo, p_now, p_now
  )
  RETURNING * INTO payment_row;
  RETURN jsonb_build_object('status', 'created', 'payment', to_jsonb(payment_row));
END
$$;

CREATE OR REPLACE FUNCTION public.tidemarket_mark_payment_paid(p_payment_id text, p_payment_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  payment_row public.payments%ROWTYPE;
  order_row public.orders%ROWTYPE;
BEGIN
  SELECT * INTO payment_row FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF payment_row.status = 'paid' THEN
    IF payment_row."gatewayPaymentId" = p_payment_payload->>'id' THEN
      RETURN to_jsonb(payment_row);
    END IF;
    RAISE EXCEPTION 'Payment attempt was already finalized with another payment ID'
      USING ERRCODE = '23505';
  END IF;
  IF payment_row.status <> 'pending' THEN RETURN NULL; END IF;

  SELECT * INTO order_row FROM public.orders WHERE id = payment_row."order" FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.payments
     SET status = 'paid',
         "gatewayPaymentId" = p_payment_payload->>'id',
         "paymentMethod" = p_payment_payload->>'method',
         "paidAt" = (p_payment_payload->>'paidAt')::timestamptz,
         "verifiedAt" = (p_payment_payload->>'verifiedAt')::timestamptz,
         "updatedAt" = now(),
         version = version + 1
   WHERE id = payment_row.id
  RETURNING * INTO payment_row;
  UPDATE public.orders
     SET "paymentStatus" = 'paid',
         "orderStatus" = 'processing',
         "paymentMethod" = 'razorpay',
         gateway = 'razorpay',
         "gatewayOrderId" = p_payment_payload->>'gatewayOrderId',
         "transactionRef" = p_payment_payload->>'id',
         "paidAt" = (p_payment_payload->>'paidAt')::timestamptz,
         "updatedAt" = now(),
         version = version + 1
   WHERE id = order_row.id;
  IF order_row.listing IS NOT NULL THEN
    UPDATE public.listings
       SET status = 'sold', "reservedBy" = NULL, "updatedAt" = now(), version = version + 1
     WHERE id = order_row.listing;
  END IF;
  RETURN to_jsonb(payment_row);
END
$$;

REVOKE ALL ON FUNCTION public.tidemarket_create_razorpay_payment_attempt(text, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tidemarket_create_razorpay_payment_attempt(text, text, text, text, timestamptz)
  TO service_role;
