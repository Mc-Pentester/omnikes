-- Hybrid subscription billing and multi-market payments.
-- Apply ONLY to the dedicated OmniKes licensing Supabase project.
-- Provider credentials remain Cloudflare Worker secrets; never store card PAN/CVC.

alter table public.license_events
  drop constraint if exists license_events_event_type_check;

alter table public.license_events
  add constraint license_events_event_type_check
  check (event_type in (
    'ORGANIZATION_CREATED','SUBSCRIPTION_CREATED','SUBSCRIPTION_UPDATED',
    'SUBSCRIPTION_EXPIRED','PAYMENT_CREATED','PAYMENT_SUCCEEDED','PAYMENT_FAILED',
    'ACTIVATION_CODE_ISSUED','INSTALLATION_ACTIVATED','LICENSE_REFRESHED',
    'INSTALLATION_REVOKED','INSTALLATION_BLOCKED'
  ));

create table if not exists public.license_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.license_organizations(id) on delete restrict,
  subscription_id uuid references public.license_subscriptions(id) on delete restrict,
  provider text not null check (provider in ('TRANZAK')),
  provider_transaction_id text unique,
  reference text not null unique,
  payment_method text not null check (payment_method in ('moncash','natcash','card')),
  plan_code text not null check (plan_code in ('OMNIKES_149','OMNIKES_249','OMNIKES_299')),
  billing_interval text not null check (billing_interval in ('MONTHLY','ANNUAL')),
  requested_amount numeric(12,2) not null check (requested_amount > 0),
  requested_currency text not null check (requested_currency in ('USD','HTG')),
  charged_amount numeric(12,2),
  charged_currency text check (charged_currency in ('USD','HTG')),
  status text not null default 'CREATING' check (status in (
    'CREATING','PENDING','PROCESSING','SUCCEEDED','FAILED','CANCELLED',
    'REFUNDED','DISPUTED','CREATION_UNKNOWN'
  )),
  checkout_url text,
  client_secret text,
  publishable_key text,
  customer_name text not null,
  customer_email text,
  provider_metadata jsonb not null default '{}'::jsonb,
  created_by_operator text not null,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists license_payments_org_created_idx
  on public.license_payments (organization_id, created_at desc);
create index if not exists license_payments_status_created_idx
  on public.license_payments (status, created_at);

alter table public.license_payments enable row level security;
revoke all on public.license_payments from anon, authenticated;
grant all on public.license_payments to service_role;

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
language plpgsql security definer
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
    'paymentMethod', v_payment.payment_method, 'status', v_payment.status
  );
end;
$$;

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
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_payment public.license_payments%rowtype;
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
  if v_payment.status not in ('CREATING','CREATION_UNKNOWN') then
    if v_payment.provider_transaction_id = p_transaction_id then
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

create or replace function public.license_payment_get_checkout(p_reference text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_payment public.license_payments%rowtype;
begin
  select * into v_payment from public.license_payments where reference = p_reference;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  return jsonb_build_object(
    'reference', v_payment.reference, 'status', v_payment.status,
    'paymentMethod', v_payment.payment_method, 'planCode', v_payment.plan_code,
    'billingInterval', v_payment.billing_interval, 'amount', v_payment.charged_amount,
    'currency', v_payment.charged_currency, 'checkoutUrl', v_payment.checkout_url,
    'clientSecret', v_payment.client_secret, 'publishableKey', v_payment.publishable_key
  );
end;
$$;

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

  v_expires_at := case v_payment.billing_interval
    when 'MONTHLY' then now() + interval '1 month'
    when 'ANNUAL' then now() + interval '1 year'
  end;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations, operator_override
  ) values (
    v_payment.organization_id, 'ACTIVE', v_payment.plan_code,
    v_payment.billing_interval, now(), v_expires_at, 1, false
  ) returning * into v_subscription;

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

create or replace function public.license_expire_due_subscriptions()
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_count integer;
begin
  with expired as (
    update public.license_subscriptions
       set status = 'EXPIRED', updated_at = now()
     where status in ('ACTIVE','TRIAL','FREE')
       and expires_at is not null
       and expires_at <= now()
    returning id, organization_id, plan_code, expires_at
  )
  insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
  select organization_id, 'SUBSCRIPTION_EXPIRED', 'SYSTEM', 'subscription-expiry',
    jsonb_build_object('subscriptionId', id, 'planCode', plan_code, 'expiresAt', expires_at)
  from expired;

  get diagnostics v_count = row_count;
  return jsonb_build_object('expiredCount', v_count);
end;
$$;

revoke all on function public.license_operator_create_payment_intent(text,uuid,text,text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.license_payment_attach_provider(text,text,text,numeric,text,text,text,text,jsonb) from public, anon, authenticated;
revoke all on function public.license_payment_get_checkout(text) from public, anon, authenticated;
revoke all on function public.license_payment_apply_verified(text,text,text,numeric,text,jsonb) from public, anon, authenticated;
revoke all on function public.license_expire_due_subscriptions() from public, anon, authenticated;

grant execute on function public.license_operator_create_payment_intent(text,uuid,text,text,text,text,text,text) to service_role;
grant execute on function public.license_payment_attach_provider(text,text,text,numeric,text,text,text,text,jsonb) to service_role;
grant execute on function public.license_payment_get_checkout(text) to service_role;
grant execute on function public.license_payment_apply_verified(text,text,text,numeric,text,jsonb) to service_role;
grant execute on function public.license_expire_due_subscriptions() to service_role;


create or replace function public.license_payment_mark_creation_unknown(p_reference text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_payment public.license_payments%rowtype;
begin
  select * into v_payment from public.license_payments
   where reference = p_reference for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_payment.status = 'CREATING' then
    update public.license_payments set status = 'CREATION_UNKNOWN', updated_at = now()
     where id = v_payment.id returning * into v_payment;
  end if;
  return jsonb_build_object('reference', v_payment.reference, 'status', v_payment.status);
end;
$$;

revoke all on function public.license_payment_mark_creation_unknown(text) from public, anon, authenticated;
grant execute on function public.license_payment_mark_creation_unknown(text) to service_role;
