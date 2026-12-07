-- Record provider-confirmed refunds for operator review.
-- Apply ONLY to the dedicated OmniKes licensing Supabase project.

alter table public.license_events
  drop constraint if exists license_events_event_type_check;

alter table public.license_events
  add constraint license_events_event_type_check
  check (event_type in (
    'ORGANIZATION_CREATED','SUBSCRIPTION_CREATED','SUBSCRIPTION_UPDATED',
    'SUBSCRIPTION_EXPIRED','PAYMENT_CREATED','PAYMENT_SUCCEEDED','PAYMENT_FAILED',
    'PAYMENT_REFUNDED','ACTIVATION_CODE_ISSUED','INSTALLATION_ACTIVATED',
    'LICENSE_REFRESHED','INSTALLATION_REVOKED','INSTALLATION_BLOCKED'
  ));

create or replace function public.license_payment_record_refund(
  p_reference text,
  p_transaction_id text,
  p_amount numeric,
  p_currency text,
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
     or length(p_transaction_id) < 6
     or p_amount is null or p_amount <= 0
     or p_currency not in ('USD','HTG') then
    raise exception 'INVALID_VERIFIED_REFUND' using errcode = '22023';
  end if;

  select * into v_payment
    from public.license_payments
   where reference = p_reference
   for update;

  if not found then
    raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  if v_payment.provider_transaction_id is distinct from p_transaction_id
     or v_payment.charged_amount is distinct from p_amount
     or v_payment.charged_currency is distinct from p_currency then
    raise exception 'PAYMENT_PROVIDER_MISMATCH' using errcode = 'P0001';
  end if;

  if v_payment.status = 'REFUNDED' then
    return jsonb_build_object(
      'status', 'REFUNDED',
      'reference', v_payment.reference,
      'operatorReviewRequired', true
    );
  end if;

  if v_payment.status <> 'SUCCEEDED' then
    raise exception 'PAYMENT_NOT_REFUNDABLE' using errcode = 'P0001';
  end if;

  update public.license_payments
     set status = 'REFUNDED',
         provider_metadata = coalesce(provider_metadata, '{}'::jsonb)
           || coalesce(p_provider_metadata, '{}'::jsonb)
           || jsonb_build_object('refund', jsonb_build_object(
                'confirmed', true,
                'operatorReviewRequired', true,
                'recordedAt', now()
              )),
         updated_at = now()
   where id = v_payment.id;

  insert into public.license_events (
    organization_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_payment.organization_id, 'PAYMENT_REFUNDED', 'SYSTEM', 'tranzak',
    jsonb_build_object(
      'paymentId', v_payment.id,
      'reference', v_payment.reference,
      'transactionId', v_payment.provider_transaction_id,
      'amount', v_payment.charged_amount,
      'currency', v_payment.charged_currency,
      'subscriptionId', v_payment.subscription_id,
      'operatorReviewRequired', true
    )
  );

  return jsonb_build_object(
    'status', 'REFUNDED',
    'reference', v_payment.reference,
    'subscriptionId', v_payment.subscription_id,
    'operatorReviewRequired', true
  );
end;
$$;

revoke all on function public.license_payment_record_refund(text,text,numeric,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.license_payment_record_refund(text,text,numeric,text,jsonb)
  to service_role;
