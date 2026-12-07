-- Reconcile provider payments that do not emit immediate webhooks (notably NatCash),
-- and preserve already-paid time when a customer renews before expiry.
-- Apply ONLY to the dedicated OmniKes licensing Supabase project.

create index if not exists license_payments_reconciliation_idx
  on public.license_payments (updated_at, created_at)
  where status in ('PENDING', 'PROCESSING') and provider_transaction_id is not null;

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
     where p.status in ('PENDING', 'PROCESSING')
       and p.provider_transaction_id is not null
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

create or replace function public.license_payment_apply_verified(
  p_reference text,
  p_transaction_id text,
  p_status text,
  p_amount numeric,
  p_currency text,
  p_provider_metadata jsonb
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.license_payments%rowtype;
  v_subscription public.license_subscriptions%rowtype;
  v_expires_at timestamptz;
  v_period interval;
begin
  if p_status not in ('completed','failed') or p_amount is null
     or p_currency not in ('USD','HTG') then
    raise exception 'INVALID_VERIFIED_PAYMENT' using errcode = '22023';
  end if;

  select * into v_payment from public.license_payments
   where reference = p_reference for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_payment.provider_transaction_id is distinct from p_transaction_id
     or v_payment.charged_amount is distinct from p_amount
     or v_payment.charged_currency is distinct from p_currency then
    raise exception 'PAYMENT_PROVIDER_MISMATCH' using errcode = 'P0001';
  end if;

  if v_payment.status = 'SUCCEEDED' then
    return jsonb_build_object('status', v_payment.status, 'subscriptionId', v_payment.subscription_id);
  end if;
  if v_payment.status in ('FAILED','CANCELLED','REFUNDED','DISPUTED') then
    return jsonb_build_object('status', v_payment.status, 'subscriptionId', v_payment.subscription_id);
  end if;

  if p_status = 'failed' then
    update public.license_payments set status = 'FAILED',
      provider_metadata = coalesce(p_provider_metadata, provider_metadata), updated_at = now()
     where id = v_payment.id;
    insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
    values (v_payment.organization_id, 'PAYMENT_FAILED', 'SYSTEM', 'tranzak',
      jsonb_build_object('paymentId', v_payment.id, 'reference', v_payment.reference));
    return jsonb_build_object('status', 'FAILED', 'subscriptionId', null);
  end if;

  if v_payment.status not in ('PENDING','PROCESSING') then
    raise exception 'PAYMENT_NOT_SETTLEABLE' using errcode = 'P0001';
  end if;

  -- Serialize all settlements for this organization before selecting its current period.
  perform 1 from public.license_organizations
   where id = v_payment.organization_id for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001'; end if;

  v_period := case v_payment.billing_interval
    when 'MONTHLY' then interval '1 month'
    when 'ANNUAL' then interval '1 year'
  end;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_payment.organization_id
     and status in ('ACTIVE','TRIAL')
     and expires_at > now()
     and operator_override = false
   order by expires_at desc, created_at desc
   limit 1
   for update;

  if found then
    -- Extend from the existing expiry, preserving all remaining paid/trial time.
    v_expires_at := greatest(v_subscription.expires_at, now()) + v_period;
    update public.license_subscriptions
       set status = 'ACTIVE',
           plan_code = v_payment.plan_code,
           billing_interval = v_payment.billing_interval,
           expires_at = v_expires_at,
           updated_at = now()
     where id = v_subscription.id
    returning * into v_subscription;
  else
    v_expires_at := now() + v_period;
    insert into public.license_subscriptions (
      organization_id, status, plan_code, billing_interval, starts_at,
      expires_at, max_installations, operator_override
    ) values (
      v_payment.organization_id, 'ACTIVE', v_payment.plan_code,
      v_payment.billing_interval, now(), v_expires_at, 1, false
    ) returning * into v_subscription;
  end if;

  update public.license_payments set
    status = 'SUCCEEDED', subscription_id = v_subscription.id,
    paid_at = now(), provider_metadata = coalesce(p_provider_metadata, provider_metadata),
    updated_at = now()
  where id = v_payment.id;

  insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
  values (v_payment.organization_id, 'PAYMENT_SUCCEEDED', 'SYSTEM', 'tranzak',
    jsonb_build_object('paymentId', v_payment.id, 'reference', v_payment.reference,
      'subscriptionId', v_subscription.id, 'planCode', v_subscription.plan_code,
      'billingInterval', v_subscription.billing_interval, 'expiresAt', v_subscription.expires_at));

  return jsonb_build_object('status', 'SUCCEEDED', 'subscriptionId', v_subscription.id,
    'expiresAt', v_subscription.expires_at);
end;
$$;

revoke all on function public.license_payment_apply_verified(text,text,text,numeric,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.license_payment_apply_verified(text,text,text,numeric,text,jsonb)
  to service_role;
