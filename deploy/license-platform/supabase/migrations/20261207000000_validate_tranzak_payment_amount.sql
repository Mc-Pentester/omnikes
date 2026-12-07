-- Enforce that the amount charged by Tranzak matches the selected OmniKes plan.
-- MonCash/NatCash convert the USD request to HTG; validate Tranzak's signed/read-back
-- conversion details rather than comparing the HTG charge directly to the USD price.
-- Apply ONLY to the dedicated OmniKes licensing Supabase project.

create or replace function public.license_payment_amount_is_valid(
  p_payment_method text,
  p_requested_amount numeric,
  p_charged_amount numeric,
  p_charged_currency text,
  p_provider_metadata jsonb
) returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_conversion jsonb;
  v_original_amount text;
  v_original_currency text;
  v_rate text;
  v_conversion_amount text;
  v_conversion_currency text;
begin
  if p_requested_amount is null or p_charged_amount is null or p_charged_amount <= 0 then
    return false;
  end if;

  if p_payment_method = 'card' then
    return p_charged_currency = 'USD'
      and p_charged_amount = p_requested_amount;
  end if;

  if p_payment_method not in ('moncash','natcash') or p_charged_currency <> 'HTG' then
    return false;
  end if;

  v_conversion := coalesce(
    p_provider_metadata->'conversion',
    p_provider_metadata->'tranzak_conversion'
  );
  if v_conversion is null or jsonb_typeof(v_conversion) <> 'object' then
    return false;
  end if;

  v_original_amount := v_conversion->>'original_amount';
  v_original_currency := v_conversion->>'original_currency';
  v_rate := v_conversion->>'exchange_rate';
  v_conversion_amount := v_conversion->>'charged_amount';
  v_conversion_currency := v_conversion->>'charged_currency';

  if coalesce(v_original_amount, '') !~ '^[0-9]+([.][0-9]+)?$'
     or coalesce(v_rate, '') !~ '^[0-9]+([.][0-9]+)?$'
     or coalesce(v_conversion_amount, '') !~ '^[0-9]+([.][0-9]+)?$' then
    return false;
  end if;

  return v_original_currency = 'USD'
    and v_conversion_currency = 'HTG'
    and v_original_amount::numeric = p_requested_amount
    and v_rate::numeric > 0
    and v_conversion_amount::numeric = p_charged_amount
    and p_charged_amount = ceil(p_requested_amount * v_rate::numeric);
end;
$$;

revoke all on function public.license_payment_amount_is_valid(text,numeric,numeric,text,jsonb)
  from public, anon, authenticated;

create or replace function public.license_payment_attach_provider(
  p_reference text,
  p_transaction_id text,
  p_status text,
  p_charged_amount numeric,
  p_charged_currency text,
  p_checkout_url text,
  p_client_secret text,
  p_publishable_key text,
  p_provider_metadata jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.license_payments%rowtype;
begin
  if p_reference is null or p_transaction_id is null
     or p_status not in ('PENDING','PROCESSING')
     or p_charged_amount is null or p_charged_amount <= 0
     or p_charged_currency not in ('USD','HTG') then
    raise exception 'INVALID_PROVIDER_PAYMENT' using errcode = '22023';
  end if;

  select * into v_payment from public.license_payments
   where reference = p_reference for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;

  if not public.license_payment_amount_is_valid(
    v_payment.payment_method, v_payment.requested_amount,
    p_charged_amount, p_charged_currency, p_provider_metadata
  ) then
    raise exception 'PAYMENT_AMOUNT_MISMATCH' using errcode = 'P0001';
  end if;

  if v_payment.status not in ('CREATING','CREATION_UNKNOWN') then
    if v_payment.provider_transaction_id = p_transaction_id
       and v_payment.charged_amount = p_charged_amount
       and v_payment.charged_currency = p_charged_currency then
      return jsonb_build_object('id', v_payment.id, 'reference', v_payment.reference, 'status', v_payment.status);
    end if;
    raise exception 'PAYMENT_ALREADY_INITIALIZED' using errcode = 'P0001';
  end if;

  update public.license_payments set
    provider_transaction_id = p_transaction_id,
    status = p_status,
    charged_amount = p_charged_amount,
    charged_currency = p_charged_currency,
    checkout_url = p_checkout_url,
    client_secret = p_client_secret,
    publishable_key = p_publishable_key,
    provider_metadata = coalesce(p_provider_metadata, '{}'::jsonb),
    updated_at = now()
  where id = v_payment.id returning * into v_payment;

  return jsonb_build_object('id', v_payment.id, 'reference', v_payment.reference, 'status', v_payment.status);
end;
$$;

create or replace function public.license_payment_recover_provider(
  p_reference text,
  p_transaction_id text,
  p_status text,
  p_amount numeric,
  p_currency text,
  p_checkout_url text,
  p_client_secret text,
  p_publishable_key text,
  p_provider_metadata jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.license_payments%rowtype;
  v_provider_status text := lower(coalesce(p_status, ''));
  v_result jsonb;
begin
  if p_reference is null or p_transaction_id is null or length(p_transaction_id) < 6
     or p_amount is null or p_amount <= 0
     or p_currency not in ('USD','HTG')
     or v_provider_status not in ('processing','pending','requires_payment_method','completed','failed') then
    raise exception 'INVALID_PROVIDER_PAYMENT' using errcode = '22023';
  end if;

  select * into v_payment from public.license_payments
   where reference = p_reference for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;

  if v_payment.provider_transaction_id is not null
     and v_payment.provider_transaction_id <> p_transaction_id then
    raise exception 'PAYMENT_PROVIDER_MISMATCH' using errcode = 'P0001';
  end if;

  if v_payment.status not in ('CREATION_UNKNOWN','PENDING','PROCESSING') then
    raise exception 'PAYMENT_NOT_SETTLEABLE' using errcode = 'P0001';
  end if;

  if not public.license_payment_amount_is_valid(
    v_payment.payment_method, v_payment.requested_amount,
    p_amount, p_currency, p_provider_metadata
  ) then
    raise exception 'PAYMENT_AMOUNT_MISMATCH' using errcode = 'P0001';
  end if;

  update public.license_payments
     set provider_transaction_id = p_transaction_id,
         status = 'PROCESSING',
         charged_amount = p_amount,
         charged_currency = p_currency,
         checkout_url = coalesce(p_checkout_url, checkout_url),
         client_secret = coalesce(p_client_secret, client_secret),
         publishable_key = coalesce(p_publishable_key, publishable_key),
         provider_metadata = coalesce(p_provider_metadata, provider_metadata),
         updated_at = now()
   where id = v_payment.id;

  if v_provider_status in ('completed','failed') then
    v_result := public.license_payment_apply_verified(
      p_reference, p_transaction_id, v_provider_status, p_amount, p_currency,
      coalesce(p_provider_metadata, '{}'::jsonb)
    );
    return v_result;
  end if;

  return jsonb_build_object('reference', p_reference, 'status', 'PROCESSING',
    'transactionId', p_transaction_id);
end;
$$;

revoke all on function public.license_payment_attach_provider(text,text,text,numeric,text,text,text,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.license_payment_attach_provider(text,text,text,numeric,text,text,text,text,jsonb)
  to service_role;
revoke all on function public.license_payment_recover_provider(text,text,text,numeric,text,text,text,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.license_payment_recover_provider(text,text,text,numeric,text,text,text,text,jsonb)
  to service_role;
