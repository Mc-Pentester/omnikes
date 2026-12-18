-- Regression coverage for operator-only, one-time perpetual issuance.
begin;

do $$
declare
  v_org uuid;
  v_installation uuid;
  v_license jsonb;
  v_events integer;
begin
  insert into public.license_organizations (organization_key, display_name)
  values ('perpetual-ci-' || gen_random_uuid()::text, 'Perpetual CI')
  returning id into v_org;

  insert into public.license_installations (
    installation_key, organization_id, fingerprint_hash, status
  ) values (
    'test-perpetual-installation-000001', v_org, encode(gen_random_bytes(32), 'hex'), 'ACTIVE'
  ) returning id into v_installation;

  v_license := public.license_operator_issue_perpetual_license(
    'ci-operator@omnikes.test', v_installation
  );

  if v_license->>'installationId' <> 'test-perpetual-installation-000001'
     or v_license->>'organizationId' <> v_org::text
     or v_license->>'planCode' <> 'OMNIKES_299'
     or v_license->>'subscriptionStatus' <> 'PERPETUAL'
     or v_license->'subscriptionExpiresAt' <> 'null'::jsonb then
    raise exception 'Perpetual license claims are incorrect: %', v_license;
  end if;

  select count(*) into v_events
    from public.license_events
   where installation_id = v_installation
     and event_type = 'PERPETUAL_LICENSE_ISSUED';
  if v_events <> 1 then
    raise exception 'Expected exactly one perpetual issuance audit event, got %', v_events;
  end if;

  begin
    perform public.license_operator_issue_perpetual_license(
      'ci-operator@omnikes.test', v_installation
    );
    raise exception 'A second perpetual issuance unexpectedly succeeded';
  exception when unique_violation then
    null;
  end;

  insert into public.license_installations (
    installation_key, organization_id, fingerprint_hash, status
  ) values (
    'test-perpetual-installation-revoked', v_org, encode(gen_random_bytes(32), 'hex'), 'REVOKED'
  ) returning id into v_installation;

  begin
    perform public.license_operator_issue_perpetual_license(
      'ci-operator@omnikes.test', v_installation
    );
    raise exception 'Issuance to a revoked installation unexpectedly succeeded';
  exception when raise_exception then
    if sqlerrm <> 'INSTALLATION_NOT_ACTIVE' then raise; end if;
  end;
end $$;

rollback;
