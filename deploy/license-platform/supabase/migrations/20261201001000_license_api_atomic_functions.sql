-- Atomic operations for the central license API.
-- Apply after 20261201000000_central_license_schema.sql on the dedicated
-- Supabase licensing project only.

create or replace function public.license_activate_installation(
  p_code_hash text,
  p_installation_key text,
  p_fingerprint_hash text,
  p_app_version text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code public.license_activation_codes%rowtype;
  v_subscription public.license_subscriptions%rowtype;
  v_installation public.license_installations%rowtype;
  v_count integer;
begin
  if length(coalesce(p_code_hash, '')) <> 64
     or length(coalesce(p_installation_key, '')) < 20
     or length(coalesce(p_fingerprint_hash, '')) <> 64 then
    raise exception 'INVALID_ACTIVATION_REQUEST' using errcode = '22023';
  end if;

  select * into v_code
    from public.license_activation_codes
   where code_hash = p_code_hash
   for update;

  if not found or v_code.redeemed_at is not null or v_code.expires_at <= now() then
    raise exception 'ACTIVATION_CODE_INVALID' using errcode = 'P0001';
  end if;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_code.organization_id
     and status in ('ACTIVE','TRIAL','FREE')
     and starts_at <= now()
     and (expires_at is null or expires_at > now())
   order by created_at desc
   limit 1
   for share;

  if not found then
    raise exception 'SUBSCRIPTION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  select * into v_installation
    from public.license_installations
   where organization_id = v_code.organization_id
     and fingerprint_hash = p_fingerprint_hash
   for update;

  if found then
    if v_installation.status <> 'ACTIVE' then
      raise exception 'INSTALLATION_NOT_ACTIVE' using errcode = 'P0001';
    end if;
    if v_installation.installation_key <> p_installation_key then
      raise exception 'INSTALLATION_ID_CONFLICT' using errcode = 'P0001';
    end if;
  else
    select count(*) into v_count
      from public.license_installations
     where organization_id = v_code.organization_id
       and status = 'ACTIVE';

    if v_count >= v_subscription.max_installations then
      raise exception 'INSTALLATION_LIMIT_REACHED' using errcode = 'P0001';
    end if;

    insert into public.license_installations (
      installation_key, organization_id, fingerprint_hash, app_version,
      last_seen_at
    ) values (
      p_installation_key, v_code.organization_id, p_fingerprint_hash,
      left(coalesce(p_app_version, ''), 64), now()
    ) returning * into v_installation;
  end if;

  update public.license_activation_codes
     set redeemed_at = coalesce(redeemed_at, now()),
         redeemed_by_installation_id = coalesce(redeemed_by_installation_id, v_installation.id)
   where id = v_code.id;

  update public.license_installations
     set last_seen_at = now(),
         app_version = left(coalesce(p_app_version, app_version, ''), 64),
         updated_at = now()
   where id = v_installation.id
   returning * into v_installation;

  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_code.organization_id, v_installation.id, 'INSTALLATION_ACTIVATED',
    'INSTALLATION', v_installation.installation_key,
    jsonb_build_object('appVersion', v_installation.app_version)
  );

  return jsonb_build_object(
    'installationId', v_installation.installation_key,
    'installationStatus', v_installation.status,
    'organizationId', v_code.organization_id,
    'subscriptionId', v_subscription.id,
    'planCode', v_subscription.plan_code,
    'subscriptionStatus', v_subscription.status,
    'subscriptionExpiresAt', v_subscription.expires_at,
    'maxInstallations', v_subscription.max_installations
  );
end;
$$;

create or replace function public.license_get_heartbeat(p_installation_key text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_installation public.license_installations%rowtype;
  v_subscription public.license_subscriptions%rowtype;
begin
  select * into v_installation
    from public.license_installations
   where installation_key = p_installation_key
   for update;

  if not found or v_installation.status <> 'ACTIVE' then
    raise exception 'INSTALLATION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_installation.organization_id
     and status in ('ACTIVE','TRIAL','FREE')
     and starts_at <= now()
     and (expires_at is null or expires_at > now())
   order by created_at desc
   limit 1;

  update public.license_installations
     set last_seen_at = now(), updated_at = now()
   where id = v_installation.id;

  if not found or v_subscription.id is null then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id
    ) values (
      v_installation.organization_id, v_installation.id,
      'INSTALLATION_BLOCKED', 'SYSTEM', 'heartbeat'
    );
    raise exception 'SUBSCRIPTION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id
  ) values (
    v_installation.organization_id, v_installation.id,
    'LICENSE_REFRESHED', 'INSTALLATION', v_installation.installation_key
  );

  return jsonb_build_object(
    'installationId', v_installation.installation_key,
    'installationStatus', v_installation.status,
    'organizationId', v_installation.organization_id,
    'subscriptionId', v_subscription.id,
    'planCode', v_subscription.plan_code,
    'subscriptionStatus', v_subscription.status,
    'subscriptionExpiresAt', v_subscription.expires_at,
    'maxInstallations', v_subscription.max_installations
  );
end;
$$;

revoke all on function public.license_activate_installation(text,text,text,text) from public, anon, authenticated;
revoke all on function public.license_get_heartbeat(text) from public, anon, authenticated;
grant execute on function public.license_activate_installation(text,text,text,text) to service_role;
grant execute on function public.license_get_heartbeat(text) to service_role;
