CREATE TABLE IF NOT EXISTS public.refunds (
  id text PRIMARY KEY,
  payment text NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  "order" text NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  buyer text REFERENCES public.users(id) ON DELETE SET NULL,
  fisherman text REFERENCES public.users(id) ON DELETE SET NULL,
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'INR',
  gateway text NOT NULL CHECK (gateway IN ('razorpay', 'upi')),
  status text NOT NULL CHECK (status IN ('processing', 'pending', 'failed', 'refunded')),
  "gatewayRefundId" text UNIQUE,
  reference text,
  reason text,
  "requestedBy" text REFERENCES public.users(id) ON DELETE SET NULL,
  "gatewayError" text,
  "previousOrderStatus" text,
  "processedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "legacyData" jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS refunds_status_created_idx
  ON public.refunds (status, "createdAt" DESC);
CREATE UNIQUE INDEX IF NOT EXISTS refunds_upi_reference_unique
  ON public.refunds (upper(reference))
  WHERE gateway = 'upi' AND reference IS NOT NULL;

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.refunds FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.refunds TO service_role;

CREATE OR REPLACE FUNCTION public.tidemarket_begin_full_refund(
  p_refund_id text,
  p_payment_id text,
  p_admin_id text,
  p_reason text,
  p_reference text,
  p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  payment_row public.payments%ROWTYPE;
  order_row public.orders%ROWTYPE;
  refund_row public.refunds%ROWTYPE;
  amount_value numeric(14, 2);
BEGIN
  SELECT * INTO payment_row
    FROM public.payments
   WHERE id = p_payment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;
  SELECT * INTO order_row
    FROM public.orders
   WHERE id = payment_row."order"
   FOR UPDATE;
  IF NOT FOUND OR payment_row.status IS DISTINCT FROM 'paid'
     OR order_row."paymentStatus" IS DISTINCT FROM 'paid'
     OR payment_row.demo OR order_row.demo
     OR payment_row.gateway IS NULL OR payment_row.gateway NOT IN ('razorpay', 'upi')
     OR COALESCE(payment_row.currency, 'INR') <> 'INR'
     OR payment_row.amount IS NULL
     OR payment_row.amount IS DISTINCT FROM order_row.amount
     OR order_row."orderStatus" IN ('delivered', 'completed', 'refund-pending') THEN
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;
  IF payment_row.amount <= 0 OR payment_row.amount <> round(payment_row.amount, 2) THEN
    RETURN jsonb_build_object('status', 'invalid_amount');
  END IF;
  IF payment_row.gateway = 'upi'
     AND (p_reference IS NULL OR p_reference !~* '^[a-z0-9]{6,40}$') THEN
    RETURN jsonb_build_object('status', 'invalid_reference');
  END IF;
  IF payment_row.gateway = 'upi' AND EXISTS (
    SELECT 1 FROM public.refunds
     WHERE gateway = 'upi' AND upper(reference) = upper(p_reference)
  ) THEN
    RETURN jsonb_build_object('status', 'duplicate_reference');
  END IF;

  SELECT * INTO refund_row
    FROM public.refunds
   WHERE payment = p_payment_id;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'already_exists', 'refund', to_jsonb(refund_row));
  END IF;

  amount_value := payment_row.amount;
  BEGIN
    INSERT INTO public.refunds (
      id, payment, "order", buyer, fisherman, amount, currency, gateway, status,
      reference, reason, "requestedBy", "previousOrderStatus", "createdAt", "updatedAt"
    ) VALUES (
      p_refund_id, payment_row.id, order_row.id, order_row.buyer, order_row.fisherman,
      amount_value, COALESCE(payment_row.currency, 'INR'), payment_row.gateway, 'processing',
      NULLIF(btrim(p_reference), ''), left(COALESCE(btrim(p_reason), ''), 300), p_admin_id,
      COALESCE(order_row."orderStatus", 'processing'), p_now, p_now
    )
    RETURNING * INTO refund_row;
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('status', 'duplicate_reference');
  END;

  UPDATE public.orders
     SET "orderStatus" = 'refund-pending',
         "updatedAt" = p_now,
         version = version + 1
   WHERE id = order_row.id
  RETURNING * INTO order_row;

  RETURN jsonb_build_object('status', 'created', 'refund', to_jsonb(refund_row));
END;
$$;

CREATE OR REPLACE FUNCTION public.tidemarket_finalize_full_refund(
  p_refund_id text,
  p_provider_status text,
  p_gateway_refund_id text,
  p_reference text,
  p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  refund_row public.refunds%ROWTYPE;
  payment_row public.payments%ROWTYPE;
  order_row public.orders%ROWTYPE;
BEGIN
  IF p_provider_status IS NULL OR p_provider_status NOT IN ('processed', 'pending', 'failed') THEN
    RETURN jsonb_build_object('status', 'invalid_status');
  END IF;
  SELECT * INTO refund_row
    FROM public.refunds
   WHERE id = p_refund_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  SELECT * INTO payment_row
    FROM public.payments
   WHERE id = refund_row.payment
   FOR UPDATE;
  SELECT * INTO order_row
    FROM public.orders
   WHERE id = refund_row."order"
   FOR UPDATE;
  IF NOT FOUND OR payment_row.id IS NULL THEN
    RETURN jsonb_build_object('status', 'ineligible');
  END IF;
  IF refund_row.status = 'refunded' THEN
    RETURN jsonb_build_object(
      'status', 'refunded',
      'refund', to_jsonb(refund_row),
      'payment', to_jsonb(payment_row),
      'order', to_jsonb(order_row)
    );
  END IF;
  IF refund_row.status NOT IN ('processing', 'pending') THEN
    RETURN jsonb_build_object('status', 'ineligible', 'refund', to_jsonb(refund_row));
  END IF;

  IF p_provider_status = 'pending' THEN
    UPDATE public.refunds
       SET status = 'pending',
           "gatewayRefundId" = COALESCE(p_gateway_refund_id, "gatewayRefundId"),
           "updatedAt" = p_now,
           version = version + 1
     WHERE id = p_refund_id
    RETURNING * INTO refund_row;
    RETURN jsonb_build_object('status', 'pending', 'refund', to_jsonb(refund_row));
  END IF;

  IF p_provider_status = 'failed' THEN
    UPDATE public.refunds
       SET status = 'failed',
           "gatewayRefundId" = COALESCE(p_gateway_refund_id, "gatewayRefundId"),
           "updatedAt" = p_now,
           version = version + 1
     WHERE id = p_refund_id
    RETURNING * INTO refund_row;
    UPDATE public.orders
       SET "orderStatus" = refund_row."previousOrderStatus",
           "updatedAt" = p_now,
           version = version + 1
     WHERE id = order_row.id AND "orderStatus" = 'refund-pending'
    RETURNING * INTO order_row;
    RETURN jsonb_build_object('status', 'failed', 'refund', to_jsonb(refund_row));
  END IF;

  IF payment_row.status IS DISTINCT FROM 'paid'
     OR order_row."paymentStatus" IS DISTINCT FROM 'paid'
     OR order_row."orderStatus" IS DISTINCT FROM 'refund-pending'
     OR payment_row.amount IS DISTINCT FROM refund_row.amount
     OR order_row.amount IS DISTINCT FROM refund_row.amount THEN
    RETURN jsonb_build_object('status', 'ineligible', 'refund', to_jsonb(refund_row));
  END IF;

  UPDATE public.refunds
     SET status = 'refunded',
         "gatewayRefundId" = COALESCE(p_gateway_refund_id, "gatewayRefundId"),
         reference = COALESCE(NULLIF(btrim(p_reference), ''), reference),
         "processedAt" = p_now,
         "updatedAt" = p_now,
         version = version + 1
   WHERE id = p_refund_id
  RETURNING * INTO refund_row;

  UPDATE public.payments
     SET status = 'refunded',
         "updatedAt" = p_now,
         version = version + 1
   WHERE id = payment_row.id
  RETURNING * INTO payment_row;

  UPDATE public.orders
     SET "paymentStatus" = 'refunded',
         "orderStatus" = 'cancelled',
         "cancellationActor" = 'admin',
         "updatedAt" = p_now,
         version = version + 1
   WHERE id = order_row.id
  RETURNING * INTO order_row;

  RETURN jsonb_build_object(
    'status', 'refunded',
    'refund', to_jsonb(refund_row),
    'payment', to_jsonb(payment_row),
    'order', to_jsonb(order_row)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.tidemarket_begin_full_refund(text, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tidemarket_finalize_full_refund(text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tidemarket_begin_full_refund(text, text, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.tidemarket_finalize_full_refund(text, text, text, text, timestamptz) TO service_role;
