-- Regression tests for multi-market subscription payments.
-- Run only against the isolated CI licensing database after all migrations.

do $$
declare
  v_org uuid;
  v_payment jsonb;
  v_attached jsonb;
  v_settled jsonb;
  v_reference text := 'OKS-ci-payment-' || replace(gen_random_uuid()::text, '-', '');
  v_failed_reference text := 'OKS-ci-failed-' || replace(gen_random_uuid()::text, '-', '');
  v_payment_id uuid;
  v_subscription_id uuid;
  v_active_count integer;
  v_status text;
  v_existing_subscription_id uuid;
  v_existing_expiry timestamptz;
  v_candidate_count integer;
  v_renew_reference text := 'OKS-ci-renew-' || replace(gen_random_uuid()::text, '-', '');
  v_pending_reference text := 'OKS-ci-pending-' || replace(gen_random_uuid()::text, '-', '');
  v_duplicate jsonb;
  v_unknown_reference text := 'OKS-ci-unknown-' || replace(gen_random_uuid()::text, '-', '');
  v_activation_code jsonb;
  v_activation_code_retry jsonb;
  v_activation_code_id uuid;
begin
  insert into public.license_organizations (organization_key, display_name)
  values ('ci-payment-' || replace(gen_random_uuid()::text, '-', ''), 'CI payment test')
  returning id into v_org;

  v_payment := public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, v_reference, 'OMNIKES_249',
    'ANNUAL', 'card', 'CI Customer', 'ci-customer@example.test'
  );
  if (v_payment->>'amount')::numeric <> 249.00 then
    raise exception 'Expected annual Professional price 249 USD';
  end if;

  select id into v_payment_id from public.license_payments where reference = v_reference;
  if (select count(*) from public.license_subscriptions where organization_id = v_org) <> 0 then
    raise exception 'A pending payment must not activate a subscription';
  end if;

  -- A card payment must match the exact USD plan price; underpayment is rejected.
  begin
    perform public.license_payment_attach_provider(
      v_reference, 'ci-underpaid-' || replace(gen_random_uuid()::text, '-', ''),
      'PENDING', 248.99, 'USD', null, 'pi_underpaid', 'pk_test_public', '{}'::jsonb
    );
    raise exception 'EXPECTED_PAYMENT_AMOUNT_MISMATCH_NOT_RAISED';
  exception when others then
    if sqlerrm <> 'PAYMENT_AMOUNT_MISMATCH' then raise; end if;
  end;

  v_attached := public.license_payment_attach_provider(
    v_reference, 'ci-tx-' || replace(gen_random_uuid()::text, '-', ''),
    'PENDING', 249.00, 'USD', null, 'pi_test_secret', 'pk_test_public', '{}'::jsonb
  );

  v_settled := public.license_payment_apply_verified(
    v_reference,
    (select provider_transaction_id from public.license_payments where id = v_payment_id),
    'completed', 249.00, 'USD', '{"event":"payment.success"}'::jsonb
  );
  if v_settled->>'status' <> 'SUCCEEDED' then
    raise exception 'Verified payment did not settle';
  end if;

  select subscription_id into v_subscription_id
    from public.license_payments where id = v_payment_id;
  if v_subscription_id is null then raise exception 'Settled payment has no subscription'; end if;

  perform public.license_payment_apply_verified(
    v_reference,
    (select provider_transaction_id from public.license_payments where id = v_payment_id),
    'completed', 249.00, 'USD', '{"event":"payment.success","duplicate":true}'::jsonb
  );
  select count(*) into v_active_count
    from public.license_subscriptions
   where organization_id = v_org and status = 'ACTIVE';
  if v_active_count <> 1 then raise exception 'Duplicate webhook created another subscription'; end if;

  if not exists (
    select 1 from public.license_subscriptions
     where id = v_subscription_id and plan_code = 'OMNIKES_249'
       and billing_interval = 'ANNUAL' and expires_at > now() + interval '360 days'
  ) then
    raise exception 'Expected annual Professional subscription was not created';
  end if;

  -- A verified payment receives one idempotent, single-use activation-code record.
  v_activation_code := public.license_payment_issue_activation_code(
    v_reference, repeat('a', 64), now() + interval '30 days'
  );
  v_activation_code_retry := public.license_payment_issue_activation_code(
    v_reference, repeat('a', 64), now() + interval '30 days'
  );
  v_activation_code_id := (v_activation_code->>'activationCodeId')::uuid;
  if v_activation_code_id is null
     or (v_activation_code_retry->>'activationCodeId')::uuid <> v_activation_code_id
     or v_activation_code_retry->>'existing' <> 'true'
     or v_activation_code->>'state' <> 'READY'
     or v_activation_code_retry->>'state' <> 'READY' then
    raise exception 'Payment activation-code issuance is not idempotent';
  end if;
  if (select count(*) from public.license_activation_codes where payment_id = v_payment_id) <> 1 then
    raise exception 'Expected exactly one activation code per paid transaction';
  end if;
  begin
    perform public.license_payment_issue_activation_code(
      v_reference, repeat('b', 64), now() + interval '30 days'
    );
    raise exception 'EXPECTED_PAYMENT_ACTIVATION_CODE_CONFLICT_NOT_RAISED';
  exception when others then
    if sqlerrm <> 'PAYMENT_ACTIVATION_CODE_CONFLICT' then raise; end if;
  end;

  -- A renewal must extend the existing paid period, not start a new clock at now().
  select id, expires_at into v_existing_subscription_id, v_existing_expiry
    from public.license_subscriptions where id = v_subscription_id;
  perform public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, v_renew_reference,
    'OMNIKES_249', 'ANNUAL', 'card', 'CI Renewal Customer', null
  );
  perform public.license_payment_attach_provider(
    v_renew_reference, 'ci-renew-tx-' || replace(gen_random_uuid()::text, '-', ''),
    'PENDING', 249.00, 'USD', null, 'pi_test_secret', 'pk_test_public', '{}'::jsonb
  );
  perform public.license_payment_apply_verified(
    v_renew_reference,
    (select provider_transaction_id from public.license_payments where reference = v_renew_reference),
    'completed', 249.00, 'USD', '{}'::jsonb
  );
  if not exists (
    select 1 from public.license_subscriptions
     where id = v_existing_subscription_id
       and status = 'ACTIVE'
       and plan_code = 'OMNIKES_249'
       and expires_at > v_existing_expiry + interval '360 days'
  ) then
    raise exception 'Renewal did not preserve the existing paid period';
  end if;

  -- Pending transactions are returned once for periodic reconciliation.
  perform public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, v_pending_reference,
    'OMNIKES_149', 'MONTHLY', 'natcash', 'CI Pending Customer', null
  );
  v_duplicate := public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, 'OKS-ci-retry-' || replace(gen_random_uuid()::text, '-', ''),
    'OMNIKES_149', 'MONTHLY', 'natcash', 'CI Pending Customer', null
  );
  if v_duplicate->>'existing' is distinct from 'true'
     or v_duplicate->>'reference' is distinct from v_pending_reference then
    raise exception 'Retry created a duplicate payment intent instead of reusing the existing one';
  end if;

  -- Missing or inconsistent USD-to-HTG conversion evidence must never attach.
  begin
    perform public.license_payment_attach_provider(
      v_pending_reference, 'ci-pending-invalid-' || replace(gen_random_uuid()::text, '-', ''),
      'PROCESSING', 1949, 'HTG', 'https://pay.example.test/pending', null, null, '{}'::jsonb
    );
    raise exception 'EXPECTED_PAYMENT_AMOUNT_MISMATCH_NOT_RAISED';
  exception when others then
    if sqlerrm <> 'PAYMENT_AMOUNT_MISMATCH' then raise; end if;
  end;

  perform public.license_payment_attach_provider(
    v_pending_reference, 'ci-pending-tx-' || replace(gen_random_uuid()::text, '-', ''),
    'PROCESSING', 1949, 'HTG', 'https://pay.example.test/pending', null, null,
    '{"conversion":{"original_amount":14.99,"original_currency":"USD","exchange_rate":130,"charged_amount":1949,"charged_currency":"HTG"}}'::jsonb
  );
  update public.license_payments
     set updated_at = now() - interval '20 minutes'
   where reference = v_pending_reference;
  select count(*) into v_candidate_count
    from public.license_payment_list_reconciliation_candidates(50)
   where reference = v_pending_reference;
  if v_candidate_count <> 1 then
    raise exception 'Pending payment was not queued for reconciliation';
  end if;

  perform public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, v_failed_reference, 'OMNIKES_149',
    'MONTHLY', 'moncash', 'CI Customer', null
  );
  perform public.license_payment_attach_provider(
    v_failed_reference, 'ci-failed-tx-' || replace(gen_random_uuid()::text, '-', ''),
    'PROCESSING', 1949, 'HTG', 'https://pay.example.test/ci', null, null,
    '{"conversion":{"original_amount":14.99,"original_currency":"USD","exchange_rate":130,"charged_amount":1949,"charged_currency":"HTG"}}'::jsonb
  );
  perform public.license_payment_apply_verified(
    v_failed_reference,
    (select provider_transaction_id from public.license_payments where reference = v_failed_reference),
    'failed', 1949, 'HTG', '{}'::jsonb
  );
  if exists (select 1 from public.license_payments where reference = v_failed_reference and status <> 'FAILED') then
    raise exception 'Failed provider payment was not marked failed';
  end if;
  if (select count(*) from public.license_subscriptions where organization_id = v_org) <> 1 then
    raise exception 'Failed payment must not create a subscription';
  end if;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations
  ) values (
    v_org, 'ACTIVE', 'OMNIKES_149', 'ANNUAL',
    now() - interval '2 years', now() - interval '1 day', 1
  );

  perform public.license_expire_due_subscriptions();
  select status into v_status from public.license_subscriptions
   where organization_id = v_org and expires_at <= now()
   order by created_at desc limit 1;
  if v_status <> 'EXPIRED' then raise exception 'Scheduled expiry did not mark due subscription EXPIRED'; end if;

  -- A provider accepted POST /payments but the HTTP response was lost.
  perform public.license_operator_create_payment_intent(
    'ci-operator@example.test', v_org, v_unknown_reference,
    'OMNIKES_149', 'MONTHLY', 'moncash', 'CI Timeout Customer', null
  );
  perform public.license_payment_mark_creation_unknown(v_unknown_reference);
  update public.license_payments
     set updated_at = now() - interval '20 minutes'
   where reference = v_unknown_reference;
  select count(*) into v_candidate_count
    from public.license_payment_list_reconciliation_candidates(50)
   where reference = v_unknown_reference and transaction_id is null;
  if v_candidate_count <> 1 then
    raise exception 'Unknown Tranzak create was not queued for reference lookup';
  end if;

  -- The timeout-recovery path must enforce the same amount check as initial attachment.
  begin
    perform public.license_payment_recover_provider(
      v_unknown_reference, 'ci-recovered-underpaid-' || replace(gen_random_uuid()::text, '-', ''),
      'processing', 1, 'HTG', 'https://pay.example.test/recovered',
      null, null, '{}'::jsonb
    );
    raise exception 'EXPECTED_PAYMENT_AMOUNT_MISMATCH_NOT_RAISED';
  exception when others then
    if sqlerrm <> 'PAYMENT_AMOUNT_MISMATCH' then raise; end if;
  end;

  perform public.license_payment_recover_provider(
    v_unknown_reference, 'ci-recovered-tx-' || replace(gen_random_uuid()::text, '-', ''),
    'processing', 1949, 'HTG', 'https://pay.example.test/recovered',
    null, null, '{"recovered":true,"conversion":{"original_amount":14.99,"original_currency":"USD","exchange_rate":130,"charged_amount":1949,"charged_currency":"HTG"}}'::jsonb
  );
  if not exists (
    select 1 from public.license_payments
     where reference = v_unknown_reference
       and status = 'PROCESSING'
       and provider_transaction_id like 'ci-recovered-tx-%'
       and checkout_url = 'https://pay.example.test/recovered'
  ) then
    raise exception 'Tranzak transaction was not attached to the timed-out payment';
  end if;
end;
$$;
