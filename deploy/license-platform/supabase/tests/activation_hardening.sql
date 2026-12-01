-- Regression tests for activation idempotence, quota enforcement and
-- persisted heartbeat-block audit records. Run only against an isolated test DB.
begin;

do $$
declare
  v_org uuid;
  v_subscription uuid;
  v_code_hash text;
  v_second_code_hash text;
  v_third_code_hash text;
  v_fourth_code_hash text;
  v_fingerprint text;
  v_second_fingerprint text;
  v_third_fingerprint text;
  v_fourth_fingerprint text;
  v_secret_hash text;
  v_first jsonb;
  v_retry jsonb;
  v_heartbeat jsonb;
  v_error text;
  v_event_count integer;
  v_installation_key text := 'test-installation-00000001';
begin
  insert into public.license_organizations (organization_key, display_name)
  values ('ci-license-hardening-' || gen_random_uuid()::text, 'CI license hardening')
  returning id into v_org;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, max_installations, expires_at
  ) values (v_org, 'ACTIVE', 'OMNIKES_149', 1, now() + interval '1 day')
  returning id into v_subscription;

  v_code_hash := encode(digest('ci-activation-code-one', 'sha256'), 'hex');
  v_second_code_hash := encode(digest('ci-activation-code-two', 'sha256'), 'hex');
  v_fingerprint := encode(digest('ci-installation-fingerprint-one', 'sha256'), 'hex');
  v_second_fingerprint := encode(digest('ci-installation-fingerprint-two', 'sha256'), 'hex');
  v_secret_hash := encode(digest('ci-installation-secret-one', 'sha256'), 'hex');

  perform public.license_issue_activation_code(
    v_code_hash, v_org, now() + interval '1 day', 'ci-test'
  );
  perform public.license_issue_activation_code(
    v_second_code_hash, v_org, now() + interval '1 day', 'ci-test'
  );

  select count(*) into v_event_count
    from public.license_events
   where organization_id = v_org
     and event_type = 'ACTIVATION_CODE_ISSUED';
  if v_event_count <> 2 then
    raise exception 'ACTIVATION_CODE_AUDIT_NOT_ATOMIC';
  end if;

  v_first := public.license_activate_installation(
    v_code_hash, v_installation_key, v_fingerprint, v_secret_hash, 'ci-test'
  );
  v_retry := public.license_activate_installation(
    v_code_hash, v_installation_key, v_fingerprint, v_secret_hash, 'ci-test'
  );

  if v_first->>'installationId' is distinct from v_retry->>'installationId'
     or coalesce((v_retry->>'blocked')::boolean, true) then
    raise exception 'IDEMPOTENT_ACTIVATION_RETRY_FAILED';
  end if;

  select count(*) into v_event_count
    from public.license_events
   where organization_id = v_org
     and event_type = 'INSTALLATION_ACTIVATED';
  if v_event_count <> 1 then
    raise exception 'ACTIVATION_RETRY_CREATED_DUPLICATE_AUDIT_EVENTS';
  end if;

  v_error := null;
  begin
    perform public.license_activate_installation(
      v_code_hash, 'test-installation-00000002', v_second_fingerprint,
      encode(digest('ci-installation-secret-two', 'sha256'), 'hex'), 'ci-test'
    );
  exception when others then
    v_error := sqlerrm;
  end;
  if v_error is distinct from 'ACTIVATION_CODE_ALREADY_REDEEMED' then
    raise exception 'REDEEMED_CODE_REUSE_NOT_REJECTED: %', coalesce(v_error, 'no error');
  end if;

  v_error := null;
  begin
    perform public.license_activate_installation(
      v_second_code_hash, 'test-installation-00000003', v_second_fingerprint,
      encode(digest('ci-installation-secret-two', 'sha256'), 'hex'), 'ci-test'
    );
  exception when others then
    v_error := sqlerrm;
  end;
  if v_error is distinct from 'INSTALLATION_LIMIT_REACHED' then
    raise exception 'INSTALLATION_QUOTA_NOT_ENFORCED: %', coalesce(v_error, 'no error');
  end if;

  update public.license_subscriptions
     set operator_override = true
   where id = v_subscription;

  perform public.license_activate_installation(
    v_second_code_hash, 'test-installation-00000003', v_second_fingerprint,
    encode(digest('ci-installation-secret-two', 'sha256'), 'hex'), 'ci-test'
  );

  select count(*) into v_event_count
    from public.license_installations
   where organization_id = v_org and status = 'ACTIVE';
  if v_event_count <> 2 then
    raise exception 'OPERATOR_INSTALLATION_OVERRIDE_NOT_HONORED';
  end if;

  v_error := null;
  begin
    perform public.license_get_heartbeat(
      v_installation_key,
      encode(digest('wrong-installation-secret', 'sha256'), 'hex')
    );
  exception when others then
    v_error := sqlerrm;
  end;
  if v_error is distinct from 'INSTALLATION_AUTH_FAILED' then
    raise exception 'INVALID_INSTALLATION_SECRET_ACCEPTED: %', coalesce(v_error, 'no error');
  end if;

  v_heartbeat := public.license_get_heartbeat(v_installation_key, v_secret_hash);
  if coalesce((v_heartbeat->>'blocked')::boolean, true) then
    raise exception 'ACTIVE_HEARTBEAT_UNEXPECTEDLY_BLOCKED';
  end if;

  -- Issue the test activation code while the original subscription is active.
  v_third_code_hash := encode(digest('ci-activation-code-after-suspension', 'sha256'), 'hex');
  v_third_fingerprint := encode(digest('ci-installation-fingerprint-after-suspension', 'sha256'), 'hex');
  perform public.license_issue_activation_code(
    v_third_code_hash, v_org, now() + interval '1 day', 'ci-test'
  );

  update public.license_subscriptions
     set status = 'SUSPENDED'
   where id = v_subscription;

  v_heartbeat := public.license_get_heartbeat(v_installation_key, v_secret_hash);
  if coalesce((v_heartbeat->>'blocked')::boolean, true)
     or v_heartbeat->>'subscriptionStatus' is distinct from 'SUSPENDED' then
    raise exception 'SUSPENDED_SUBSCRIPTION_NOT_DOWNGRADED_TO_READ_EXPORT';
  end if;

  select count(*) into v_event_count
    from public.license_events
   where organization_id = v_org
     and event_type = 'LICENSE_REFRESHED'
     and metadata->>'subscriptionStatus' = 'SUSPENDED'
     and metadata->>'mode' = 'READ_EXPORT';
  if v_event_count <> 1 then
    raise exception 'SUSPENDED_HEARTBEAT_AUDIT_EVENT_NOT_PERSISTED';
  end if;

  update public.license_subscriptions
     set status = 'ACTIVE', expires_at = now() - interval '1 second'
   where id = v_subscription;

  v_heartbeat := public.license_get_heartbeat(v_installation_key, v_secret_hash);
  if v_heartbeat->>'subscriptionStatus' is distinct from 'EXPIRED' then
    raise exception 'EXPIRED_SUBSCRIPTION_NOT_MARKED_EXPIRED';
  end if;

  select count(*) into v_event_count
    from public.license_events
   where organization_id = v_org
     and event_type = 'LICENSE_REFRESHED'
     and metadata->>'subscriptionStatus' = 'EXPIRED'
     and metadata->>'mode' = 'READ_EXPORT';
  if v_event_count <> 1 then
    raise exception 'EXPIRED_HEARTBEAT_READ_EXPORT_AUDIT_NOT_PERSISTED';
  end if;

  -- A newer suspended subscription must override an older expired/active row
  -- consistently for both activation and heartbeat.
  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations, operator_override, created_at, updated_at
  ) values (
    v_org, 'SUSPENDED', 'OMNIKES_149', null, now(), null, 2, false,
    clock_timestamp(), clock_timestamp()
  );

  v_heartbeat := public.license_get_heartbeat(v_installation_key, v_secret_hash);
  if v_heartbeat->>'subscriptionStatus' is distinct from 'SUSPENDED' then
    raise exception 'HEARTBEAT_DID_NOT_SELECT_LATEST_SUSPENDED_SUBSCRIPTION';
  end if;

  v_error := null;
  begin
    perform public.license_activate_installation(
      v_third_code_hash, 'test-installation-00000003', v_third_fingerprint,
      encode(digest('ci-installation-secret-three', 'sha256'), 'hex'), 'ci-test'
    );
  exception when others then
    v_error := sqlerrm;
  end;
  if v_error is distinct from 'SUBSCRIPTION_NOT_ACTIVE' then
    raise exception 'ACTIVATION_IGNORED_LATEST_SUSPENDED_SUBSCRIPTION: %', coalesce(v_error, 'no error');
  end if;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations, operator_override, created_at, updated_at
  ) values (
    v_org, 'LEGACY', 'OMNIKES_149', null, now(), null, 3, false,
    clock_timestamp() + interval '1 second', clock_timestamp() + interval '1 second'
  );

  v_fourth_code_hash := encode(digest('ci-activation-code-legacy', 'sha256'), 'hex');
  v_fourth_fingerprint := encode(digest('ci-installation-fingerprint-legacy', 'sha256'), 'hex');
  perform public.license_issue_activation_code(
    v_fourth_code_hash, v_org, now() + interval '1 day', 'ci-test'
  );

  v_heartbeat := public.license_get_heartbeat(v_installation_key, v_secret_hash);
  if v_heartbeat->>'subscriptionStatus' is distinct from 'LEGACY' then
    raise exception 'LEGACY_HEARTBEAT_WAS_NOT_TREATED_AS_PERPETUAL';
  end if;

  v_first := public.license_activate_installation(
    v_fourth_code_hash, 'test-installation-00000004', v_fourth_fingerprint,
    encode(digest('ci-installation-secret-four', 'sha256'), 'hex'), 'ci-test'
  );
  if coalesce((v_first->>'blocked')::boolean, true)
     or v_first->>'subscriptionStatus' is distinct from 'LEGACY' then
    raise exception 'LEGACY_ACTIVATION_WAS_NOT_ALLOWED';
  end if;
end;
$$;

rollback;
