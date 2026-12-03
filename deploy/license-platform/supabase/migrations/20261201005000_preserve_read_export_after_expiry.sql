-- Return the latest subscription state even after expiry so the signed
-- license can preserve historical read/export access, matching the local
-- SubscriptionEntitlementService rules.

create or replace function public.license_get_heartbeat(
  p_installation_key text,
  p_installation_secret_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_installation public.license_installations%rowtype;
  v_subscription public.license_subscriptions%rowtype;
  v_effective_status text;
begin
  if length(coalesce(p_installation_secret_hash, '')) <> 64
     or p_installation_secret_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INSTALLATION_AUTH_FAILED' using errcode = 'P0001';
  end if;

  select * into v_installation
    from public.license_installations
   where installation_key = p_installation_key
   for update;

  if not found or v_installation.installation_secret_hash is null
     or v_installation.installation_secret_hash <> p_installation_secret_hash then
    raise exception 'INSTALLATION_AUTH_FAILED' using errcode = 'P0001';
  end if;

  update public.license_installations
     set last_seen_at = now(), updated_at = now()
   where id = v_installation.id;

  if v_installation.status <> 'ACTIVE' then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (
      v_installation.organization_id, v_installation.id,
      'INSTALLATION_BLOCKED', 'SYSTEM', 'heartbeat',
      jsonb_build_object('reason', 'INSTALLATION_NOT_ACTIVE', 'mode', 'READ_EXPORT')
    );

    return jsonb_build_object(
      'blocked', false,
      'installationId', v_installation.installation_key,
      'installationStatus', v_installation.status,
      'organizationId', v_installation.organization_id,
      'subscriptionId', null,
      'planCode', null,
      'subscriptionStatus', 'SUSPENDED',
      'subscriptionExpiresAt', null,
      'maxInstallations', 1
    );
  end if;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_installation.organization_id
     and starts_at <= now()
   order by created_at desc, id desc
   limit 1
   for share;

  if not found then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (
      v_installation.organization_id, v_installation.id,
      'INSTALLATION_BLOCKED', 'SYSTEM', 'heartbeat',
      jsonb_build_object('reason', 'SUBSCRIPTION_NOT_FOUND', 'mode', 'READ_EXPORT')
    );

    return jsonb_build_object(
      'blocked', false,
      'installationId', v_installation.installation_key,
      'installationStatus', v_installation.status,
      'organizationId', v_installation.organization_id,
      'subscriptionId', null,
      'planCode', null,
      'subscriptionStatus', 'NONE',
      'subscriptionExpiresAt', null,
      'maxInstallations', 1
    );
  end if;

  v_effective_status := v_subscription.status;
  if v_effective_status in ('ACTIVE', 'TRIAL')
     and (v_subscription.expires_at is null or v_subscription.expires_at <= now()) then
    v_effective_status := 'EXPIRED';
  elsif v_effective_status = 'FREE'
     and v_subscription.expires_at is not null
     and v_subscription.expires_at <= now() then
    v_effective_status := 'EXPIRED';
  end if;

  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_installation.organization_id, v_installation.id,
    'LICENSE_REFRESHED', 'INSTALLATION', v_installation.installation_key,
    jsonb_build_object(
      'subscriptionStatus', v_effective_status,
      'mode', case
        when v_effective_status in ('ACTIVE', 'TRIAL', 'FREE', 'LEGACY') then 'FULL'
        else 'READ_EXPORT'
      end
    )
  );

  return jsonb_build_object(
    'blocked', false,
    'installationId', v_installation.installation_key,
    'installationStatus', v_installation.status,
    'organizationId', v_installation.organization_id,
    'subscriptionId', v_subscription.id,
    'planCode', v_subscription.plan_code,
    'subscriptionStatus', v_effective_status,
    'subscriptionExpiresAt', v_subscription.expires_at,
    'maxInstallations', v_subscription.max_installations
  );
end;
$$;

revoke all on function public.license_get_heartbeat(text,text)
  from public, anon, authenticated;
grant execute on function public.license_get_heartbeat(text,text)
  to service_role;
