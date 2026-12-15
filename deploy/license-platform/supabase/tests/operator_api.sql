begin;

do $$
declare
  v_org jsonb;
  v_sub jsonb;
  v_legacy jsonb;
  v_install public.license_installations%rowtype;
  v_id uuid;
  v_subscription_id uuid;
  v_status jsonb;
  v_revoked jsonb;
  v_reactivated jsonb;
  v_dashboard jsonb;
  v_events jsonb;
begin
  v_org := public.license_operator_create_organization(
    'ci.operator@example.test',
    'ci-operator-' || replace(gen_random_uuid()::text, '-', ''),
    'Operator API CI Organization'
  );
  v_id := (v_org->>'id')::uuid;

  v_sub := public.license_operator_create_subscription(
    'ci.operator@example.test', v_id, 'OMNIKES_249', 'TRIAL',
    null, now(), null, 3, false
  );
  v_subscription_id := (v_sub->>'id')::uuid;

  if v_sub->>'planCode' <> 'OMNIKES_249' or v_sub->>'status' <> 'TRIAL'
     or v_sub->>'billingInterval' is not null
     or (v_sub->>'expiresAt')::timestamptz <>
        (v_sub->>'startsAt')::timestamptz + interval '7 days' then
    raise exception 'operator trial provisioning did not enforce exactly seven days';
  end if;

  v_legacy := public.license_operator_create_subscription(
    'ci.operator@example.test', v_id, 'OMNIKES_149', 'LEGACY',
    null, now(), null, 2, false
  );
  if v_legacy->>'status' <> 'LEGACY'
     or v_legacy->>'planCode' <> 'OMNIKES_149'
     or v_legacy->>'expiresAt' is not null
     or v_legacy->>'billingInterval' is not null then
    raise exception 'legacy subscription is not perpetual Essentiel';
  end if;

  begin
    perform public.license_operator_create_subscription(
      'ci.operator@example.test', v_id, 'OMNIKES_249', 'TRIAL',
      null, now(), now() + interval '30 days', 1, false
    );
    raise exception 'trial duration over seven days was accepted';
  exception when invalid_parameter_value then
    null;
  end;

  v_status := public.license_operator_set_subscription_status(
    'ci.operator@example.test', v_subscription_id, 'SUSPENDED'
  );
  if v_status->>'status' <> 'SUSPENDED' then
    raise exception 'operator subscription suspension failed';
  end if;

  insert into public.license_installations (
    installation_key, organization_id, fingerprint_hash, installation_secret_hash,
    app_version, status
  ) values (
    'ci-install-' || replace(gen_random_uuid()::text, '-', ''),
    v_id, encode(gen_random_bytes(32), 'hex'), encode(gen_random_bytes(32), 'hex'),
    'ci-test', 'ACTIVE'
  ) returning * into v_install;

  v_revoked := public.license_operator_revoke_installation(
    'ci.operator@example.test', v_install.id
  );
  if v_revoked->>'status' <> 'REVOKED' then
    raise exception 'operator installation revocation failed';
  end if;

  v_reactivated := public.license_operator_reactivate_installation(
    'ci.operator@example.test', v_install.id
  );
  if v_reactivated->>'status' <> 'ACTIVE' or v_reactivated->>'id' <> v_install.id::text then
    raise exception 'operator installation reactivation failed';
  end if;

  if jsonb_array_length(public.license_operator_list_installations(
    'ci.operator@example.test', v_id
  )) <> 1 then
    raise exception 'operator installation listing failed';
  end if;

  if jsonb_array_length(public.license_operator_list_organizations(
    'ci.operator@example.test'
  )) < 1 then
    raise exception 'operator organization listing failed';
  end if;

  v_dashboard := public.license_operator_dashboard('ci.operator@example.test');
  if (v_dashboard->>'organizations')::integer < 1 then
    raise exception 'operator dashboard counts are missing';
  end if;

  v_events := public.license_operator_list_events('ci.operator@example.test', 250);
  if jsonb_array_length(v_events) < 4 then
    raise exception 'operator audit events were not recorded';
  end if;

  begin
    perform public.license_operator_create_subscription(
      'ci.operator@example.test', v_id, 'OMNIKES_149', 'TRIAL',
      'MONTHLY', now(), now() + interval '7 days', 1, false
    );
    raise exception 'invalid plan/status pair was accepted';
  exception when check_violation or invalid_parameter_value then
    null;
  end;
end;
$$;

rollback;
