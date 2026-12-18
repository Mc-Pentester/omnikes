-- Idempotent activation-code issuance for provider-confirmed payments.
-- Apply only to the dedicated OmniKes licensing Supabase project.

alter table public.license_activation_codes
  add column if not exists payment_id uuid
    references public.license_payments(id) on delete restrict;

create unique index if not exists license_activation_codes_payment_uidx
  on public.license_activation_codes(payment_id)
  where payment_id is not null;

create or replace function public.license_payment_issue_activation_code(
  p_reference text,
  p_code_hash text,
  p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.license_payments%rowtype;
  v_code public.license_activation_codes%rowtype;
begin
  if length(coalesce(p_reference, '')) < 16
     or p_reference !~ '^[A-Za-z0-9_-]+$'
     or length(coalesce(p_code_hash, '')) <> 64
     or p_code_hash !~ '^[0-9a-f]{64}$'
     or p_expires_at is null
     or p_expires_at <= now() then
    raise exception 'INVALID_PAYMENT_ACTIVATION_CODE_REQUEST' using errcode = '22023';
  end if;

  select * into v_payment
    from public.license_payments
   where reference = p_reference
   for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_payment.status <> 'SUCCEEDED' or v_payment.subscription_id is null then
    raise exception 'PAYMENT_NOT_SUCCEEDED' using errcode = 'P0001';
  end if;

  select * into v_code
    from public.license_activation_codes
   where payment_id = v_payment.id
   for update;

  if found then
    if v_code.code_hash <> p_code_hash then
      raise exception 'PAYMENT_ACTIVATION_CODE_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object(
      'activationCodeId', v_code.id,
      'organizationId', v_code.organization_id,
      'expiresAt', v_code.expires_at,
      'existing', true,
      'state', case
        when v_code.redeemed_at is not null then 'REDEEMED'
        when v_code.expires_at <= now() then 'EXPIRED'
        else 'READY'
      end
    );
  end if;

  if not exists (
    select 1 from public.license_subscriptions s
     where s.id = v_payment.subscription_id
       and s.organization_id = v_payment.organization_id
       and s.status = 'ACTIVE'
       and s.starts_at <= now()
       and s.expires_at > now()
  ) then
    raise exception 'SUBSCRIPTION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  insert into public.license_activation_codes (
    code_hash, organization_id, expires_at, created_by_operator, payment_id
  ) values (
    p_code_hash, v_payment.organization_id, p_expires_at, 'SYSTEM:TRANZAK', v_payment.id
  ) returning * into v_code;

  insert into public.license_events (
    organization_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_payment.organization_id, 'ACTIVATION_CODE_ISSUED', 'SYSTEM', 'tranzak',
    jsonb_build_object(
      'activationCodeId', v_code.id,
      'paymentId', v_payment.id,
      'paymentReference', v_payment.reference,
      'expiresAt', v_code.expires_at
    )
  );

  return jsonb_build_object(
    'activationCodeId', v_code.id,
    'organizationId', v_code.organization_id,
    'expiresAt', v_code.expires_at,
    'existing', false,
    'state', 'READY'
  );
end;
$$;

revoke all on function public.license_payment_issue_activation_code(text,text,timestamptz)
  from public, anon, authenticated;
grant execute on function public.license_payment_issue_activation_code(text,text,timestamptz)
  to service_role;

-- Keep the public checkout status payload minimal; the Worker derives the
-- activation credential from its server-only HMAC secret after this lookup.
create or replace function public.license_payment_get_checkout(p_reference text)
returns jsonb
language plpgsql
security definer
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
    'clientSecret', v_payment.client_secret, 'publishableKey', v_payment.publishable_key,
    'organizationId', v_payment.organization_id
  );
end;
$$;

revoke all on function public.license_payment_get_checkout(text) from public, anon, authenticated;
grant execute on function public.license_payment_get_checkout(text) to service_role;
