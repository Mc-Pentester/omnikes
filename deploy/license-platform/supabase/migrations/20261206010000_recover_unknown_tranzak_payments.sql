-- Reuse an identical in-flight payment intent when an operator retries after losing
-- the Worker response. The organization row lock serializes simultaneous requests.
create or replace function public.license_operator_create_payment_intent(
  p_actor_email text,
  p_organization_id uuid,
  p_reference text,
  p_plan_code text,
  p_billing_interval text,
  p_payment_method text,
  p_customer_name text,
  p_customer_email text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_amount numeric(12,2);
  v_payment public.license_payments%rowtype;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0
     or p_organization_id is null
     or length(trim(coalesce(p_reference, ''))) < 16
     or p_reference !~ '^[A-Za-z0-9_-]+$'
     or p_plan_code not in ('OMNIKES_149','OMNIKES_249','OMNIKES_299')
     or p_billing_interval not in ('MONTHLY','ANNUAL')
     or p_payment_method not in ('moncash','natcash','card')
     or length(trim(coalesce(p_customer_name, ''))) < 2
     or length(p_customer_name) > 160
     or (p_customer_email is not null and length(p_customer_email) > 254) then
    raise exception 'INVALID_PAYMENT_REQUEST' using errcode = '22023';
  end if;

  if p_billing_interval = 'MONTHLY' then
    v_amount := case p_plan_code
      when 'OMNIKES_149' then 14.99
      when 'OMNIKES_249' then 24.99
      when 'OMNIKES_299' then 29.99
    end;
  else
    v_amount := case p_plan_code
      when 'OMNIKES_149' then 149.00
      when 'OMNIKES_249' then 249.00
      when 'OMNIKES_299' then 299.00
    end;
  end if;

  perform 1 from public.license_organizations where id = p_organization_id for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001'; end if;

  select * into v_payment
    from public.license_payments
   where organization_id = p_organization_id
     and payment_method = p_payment_method
     and plan_code = p_plan_code
     and billing_interval = p_billing_interval
     and customer_name = trim(p_customer_name)
     and customer_email is not distinct from nullif(trim(coalesce(p_customer_email, '')), '')
     and status in ('CREATING','CREATION_UNKNOWN','PENDING','PROCESSING')
   order by created_at desc
   limit 1
   for update;

  if found then
    return jsonb_build_object(
      'id', v_payment.id, 'reference', v_payment.reference,
      'amount', coalesce(v_payment.charged_amount, v_payment.requested_amount),
      'currency', coalesce(v_payment.charged_currency, v_payment.requested_currency),
      'paymentMethod', v_payment.payment_method, 'status', v_payment.status,
      'existing', true
    );
  end if;

  insert into public.license_payments (
    organization_id, provider, reference, payment_method, plan_code,
    billing_interval, requested_amount, requested_currency, customer_name,
    customer_email, created_by_operator
  ) values (
    p_organization_id, 'TRANZAK', p_reference, p_payment_method, p_plan_code,
    p_billing_interval, v_amount, 'USD', trim(p_customer_name),
    nullif(trim(coalesce(p_customer_email, '')), ''), trim(p_actor_email)
  ) returning * into v_payment;

  insert into public.license_events (
    organization_id, event_type, actor_type, actor_id, metadata
  ) values (
    p_organization_id, 'PAYMENT_CREATED', 'OPERATOR', trim(p_actor_email),
    jsonb_build_object('paymentId', v_payment.id, 'reference', v_payment.reference,
      'planCode', v_payment.plan_code, 'billingInterval', v_payment.billing_interval,
      'paymentMethod', v_payment.payment_method, 'amount', v_payment.requested_amount,
      'currency', v_payment.requested_currency)
  );

  return jsonb_build_object(
    'id', v_payment.id, 'reference', v_payment.reference,
    'amount', v_payment.requested_amount, 'currency', v_payment.requested_currency,
    'paymentMethod', v_payment.payment_method, 'status', v_payment.status,
    'existing', false
  );
end;
$$;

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
       or (p.status in ('CREATING','CREATION_UNKNOWN') and p.provider_transaction_id is null)
     )
       and p.updated_at <= now() - interval '10 minutes'
     order by p.updated_at asc, p.created_at asc
     limit least(greatest(coalesce(p_limit, 50), 1), 100)
     for update skip locked
  )
  update public.license_payments p
     set status = case when p.status = 'CREATING' then 'CREATION_UNKNOWN' else p.status end,
         updated_at = now()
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

-- Definitive provider rejections are not ambiguous network outcomes and should
-- be closed rather than retried as if a payment might already exist.
create or replace function public.license_payment_mark_creation_failed(
  p_reference text,
  p_reason text default 'provider_rejected'
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.license_payments%rowtype;
begin
  select * into v_payment from public.license_payments
   where reference = p_reference for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;

  if v_payment.status in ('CREATING','CREATION_UNKNOWN') then
    update public.license_payments
       set status = 'FAILED',
           provider_metadata = provider_metadata || jsonb_build_object(
             'creationFailure', left(coalesce(p_reason, 'provider_rejected'), 80)
           ),
           updated_at = now()
     where id = v_payment.id returning * into v_payment;
    insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
    values (v_payment.organization_id, 'PAYMENT_FAILED', 'SYSTEM', 'tranzak',
      jsonb_build_object('paymentId', v_payment.id, 'reference', v_payment.reference,
        'reason', left(coalesce(p_reason, 'provider_rejected'), 80)));
  end if;

  return jsonb_build_object('reference', v_payment.reference, 'status', v_payment.status);
end;
$$;

revoke all on function public.license_payment_mark_creation_failed(text,text)
  from public, anon, authenticated;
grant execute on function public.license_payment_mark_creation_failed(text,text)
  to service_role;
