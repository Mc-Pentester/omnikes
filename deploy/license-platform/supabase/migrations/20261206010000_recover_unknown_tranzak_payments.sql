-- Recover Tranzak payment creation responses lost after the provider accepted the request.
-- Tranzak references are searchable but are NOT idempotency keys; never repeat POST /payments
-- while a previous create attempt is unresolved.
create or replace function public.license_payment_list_reconciliation_candidates(p_limit integer default 50)
returns table(reference text, transaction_id text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  return query
  with candidates as (
    select p.id
      from public.license_payments p
     where (
       (p.status in ('PENDING','PROCESSING') and p.provider_transaction_id is not null)
       or (p.status = 'CREATION_UNKNOWN' and p.provider_transaction_id is null)
     )
       and p.updated_at <= now() - interval '10 minutes'
     order by p.updated_at asc, p.created_at asc
     limit least(greatest(coalesce(p_limit, 50), 1), 100)
     for update skip locked
  )
  update public.license_payments p
     set updated_at = now()
    from candidates c
   where p.id = c.id
  returning p.reference, p.provider_transaction_id;
end;
$$;

revoke all on function public.license_payment_list_reconciliation_candidates(integer)
  from public, anon, authenticated;
grant execute on function public.license_payment_list_reconciliation_candidates(integer)
  to service_role;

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
  v_local_status text;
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

  if v_payment.provider_transaction_id is not null then
    if v_payment.provider_transaction_id <> p_transaction_id then
      raise exception 'PAYMENT_PROVIDER_MISMATCH' using errcode = 'P0001';
    end if;
    return jsonb_build_object('reference', p_reference, 'status', v_payment.status);
  end if;

  if v_payment.status <> 'CREATION_UNKNOWN' then
    raise exception 'PAYMENT_NOT_SETTLEABLE' using errcode = 'P0001';
  end if;

  -- Store the recovered provider transaction before attempting settlement.
  -- Terminal statuses are first attached as PROCESSING so the common verified
  -- settlement function can validate amount/currency and remain idempotent.
  v_local_status := case when v_provider_status in ('completed','failed')
    then 'PROCESSING' else 'PROCESSING' end;
  update public.license_payments
     set provider_transaction_id = p_transaction_id,
         status = v_local_status,
         charged_amount = p_amount,
         charged_currency = p_currency,
         checkout_url = p_checkout_url,
         client_secret = p_client_secret,
         publishable_key = p_publishable_key,
         provider_metadata = coalesce(p_provider_metadata, '{}'::jsonb),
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

revoke all on function public.license_payment_recover_provider(text,text,text,numeric,text,text,text,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.license_payment_recover_provider(text,text,text,numeric,text,text,text,text,jsonb)
  to service_role;
