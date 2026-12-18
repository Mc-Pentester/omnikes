begin;
do $$
declare
  v_email text := 'customer-ci-' || replace(gen_random_uuid()::text,'-','') || '@example.test';
  v_display text := 'CI Customer Store';
  v_challenge text := repeat('a',64);
  v_session text := repeat('b',64);
  v_result jsonb;
  v_resolved jsonb;
  v_payment jsonb;
  v_trial_code jsonb;
begin
  perform public.license_customer_start_verification(
    v_email,v_display,v_challenge,now()+interval '10 minutes'
  );
  v_result := public.license_customer_verify_email(
    v_email,v_challenge,v_session,now()+interval '30 days'
  );
  if v_result->>'organizationId' is null or v_result->>'email' <> v_email then
    raise exception 'Customer email verification did not provision an account';
  end if;
  v_resolved := public.license_customer_resolve_session(v_session);
  if v_resolved->>'email' <> v_email
     or v_resolved->>'organizationId' <> v_result->>'organizationId' then
    raise exception 'Customer session did not resolve to its account';
  end if;
  if (select count(*) from public.license_subscriptions
       where organization_id=(v_result->>'organizationId')::uuid
         and status='TRIAL' and plan_code='OMNIKES_249'
         and expires_at between now()+interval '6 days' and now()+interval '8 days') <> 1 then
    raise exception 'Expected one seven-day Professional trial';
  end if;
  v_trial_code := public.license_customer_issue_trial_activation_code(v_session, repeat('c',64));
  if v_trial_code->>'state' <> 'READY' then
    raise exception 'Expected a ready trial activation code';
  end if;
  if (select count(*) from public.license_activation_codes
       where organization_id=(v_result->>'organizationId')::uuid
         and code_hash=repeat('c',64)) <> 1 then
    raise exception 'Expected one hashed trial activation code';
  end if;
  v_payment := public.license_customer_create_payment_intent(
    v_session, 'OKS-' || replace(gen_random_uuid()::text,'-',''),
    'OMNIKES_249', 'ANNUAL', 'moncash'
  );
  if v_payment->>'status' <> 'CREATING'
     or (v_payment->>'amount')::numeric <> 249.00
     or v_payment->>'customerEmail' <> v_email then
    raise exception 'Customer payment intent did not use the server-side catalog and verified identity';
  end if;
  if (select count(*) from public.license_events
       where organization_id=(v_result->>'organizationId')::uuid
         and actor_id='customer-signup') <> 2 then
    raise exception 'Expected organization and trial audit events';
  end if;
end $$;
rollback;
