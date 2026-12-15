begin;
do $$
declare
  v_email text := 'customer-ci-' || replace(gen_random_uuid()::text,'-','') || '@example.test';
  v_display text := 'CI Customer Store';
  v_challenge text := repeat('a',64);
  v_session text := repeat('b',64);
  v_result jsonb;
  v_resolved jsonb;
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
  if (select count(*) from public.license_events
       where organization_id=(v_result->>'organizationId')::uuid
         and actor_id='customer-signup') <> 2 then
    raise exception 'Expected organization and trial audit events';
  end if;
end $$;
rollback;
