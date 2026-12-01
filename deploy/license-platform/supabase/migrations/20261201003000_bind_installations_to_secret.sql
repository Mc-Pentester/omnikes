-- Bind every installation heartbeat to a random per-installation secret.
-- The secret is generated and stored by the Windows client; only its SHA-256
-- hash is stored centrally. Never put the secret in a URL or log it.

alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_status_check;

alter table public.license_subscriptions
  add constraint license_subscriptions_status_check
  check (status in ('TRIAL','ACTIVE','FREE','LEGACY','SUSPENDED','EXPIRED','CANCELLED'));

-- Remove the pre-secret RPC signatures from the previous migration. They
-- must not remain callable after per-installation authentication is enabled.
drop function if exists public.license_activate_installation(text,text,text,text);
drop function if exists public.license_get_heartbeat(text);

alter table public.license_installations
  add column if not exists installation_secret_hash text;

alter table public.license_installations
  drop constraint if exists license_installations_secret_hash_format_check;

alter table public.license_installations
  add constraint license_installations_secret_hash_format_check
  check (
    installation_secret_hash is null
    or installation_secret_hash ~ '^[0-9a-f]{64}$'
  );

create or replace function public.license_activate_installation(
  p_code_hash text,
  p_installation_key text,
  p_fingerprint_hash text,
  p_installation_secret_hash text,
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
  v_organization_id uuid;
  v_count integer;
begin
  if length(coalesce(p_code_hash, '')) <> 64
     or p_code_hash !~ '^[0-9a-f]{64}$'
     or length(coalesce(p_installation_key, '')) < 20
     or length(p_installation_key) > 80
     or p_installation_key !~ '^[A-Za-z0-9-]+$'
     or length(coalesce(p_fingerprint_hash, '')) <> 64
     or p_fingerprint_hash !~ '^[0-9a-f]{64}$'
     or length(coalesce(p_installation_secret_hash, '')) <> 64
     or p_installation_secret_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_ACTIVATION_REQUEST' using errcode = '22023';
  end if;

  select * into v_code
    from public.license_activation_codes
   where code_hash = p_code_hash
   for update;

  if not found or v_code.expires_at <= now() then
    raise exception 'ACTIVATION_CODE_INVALID' using errcode = 'P0001';
  end if;

  select id into v_organization_id
    from public.license_organizations
   where id = v_code.organization_id
   for update;

  if not found then
    raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001';
  end if;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_code.organization_id
     and starts_at <= now()
     and (
       status = 'LEGACY'
       or (status = 'FREE' and (expires_at is null or expires_at > now()))
       or (status in ('ACTIVE','TRIAL') and expires_at > now())
     )
   order by created_at desc, id desc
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
    if v_installation.installation_secret_hash is not null
       and v_installation.installation_secret_hash <> p_installation_secret_hash then
      raise exception 'INSTALLATION_SECRET_CONFLICT' using errcode = 'P0001';
    end if;
  elsif v_code.redeemed_at is not null then
    raise exception 'ACTIVATION_CODE_ALREADY_REDEEMED' using errcode = 'P0001';
  else
    select count(*) into v_count
      from public.license_installations
     where organization_id = v_code.organization_id
       and status = 'ACTIVE';

    if v_count >= v_subscription.max_installations
       and not v_subscription.operator_override then
      raise exception 'INSTALLATION_LIMIT_REACHED' using errcode = 'P0001';
    end if;

    insert into public.license_installations (
      installation_key, organization_id, fingerprint_hash,
      installation_secret_hash, app_version, last_seen_at
    ) values (
      p_installation_key, v_code.organization_id, p_fingerprint_hash,
      p_installation_secret_hash, left(coalesce(p_app_version, ''), 64), now()
    ) returning * into v_installation;
  end if;

  if v_code.redeemed_at is not null
     and v_code.redeemed_by_installation_id is distinct from v_installation.id then
    raise exception 'ACTIVATION_CODE_ALREADY_REDEEMED' using errcode = 'P0001';
  end if;

  update public.license_activation_codes
     set redeemed_at = coalesce(redeemed_at, now()),
         redeemed_by_installation_id = coalesce(redeemed_by_installation_id, v_installation.id)
   where id = v_code.id;

  update public.license_installations
     set installation_secret_hash = coalesce(installation_secret_hash, p_installation_secret_hash),
         last_seen_at = now(),
         app_version = left(coalesce(p_app_version, app_version, ''), 64),
         updated_at = now()
   where id = v_installation.id
   returning * into v_installation;

  if v_code.redeemed_at is null then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (
      v_code.organization_id, v_installation.id, 'INSTALLATION_ACTIVATED',
      'INSTALLATION', v_installation.installation_key,
      jsonb_build_object('appVersion', v_installation.app_version)
    );
  end if;

  return jsonb_build_object(
    'blocked', false,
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

  if v_installation.status <> 'ACTIVE' then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (
      v_installation.organization_id, v_installation.id,
      'INSTALLATION_BLOCKED', 'SYSTEM', 'heartbeat',
      jsonb_build_object('reason', 'INSTALLATION_NOT_ACTIVE')
    );

    return jsonb_build_object(
      'blocked', true,
      'reason', 'INSTALLATION_NOT_ACTIVE',
      'installationId', v_installation.installation_key
    );
  end if;

  select * into v_subscription
    from public.license_subscriptions
   where organization_id = v_installation.organization_id
     and status in ('ACTIVE','TRIAL','FREE','LEGACY')
     and starts_at <= now()
     and (expires_at is null or expires_at > now())
   order by created_at desc, id desc
   limit 1;

  update public.license_installations
     set last_seen_at = now(), updated_at = now()
   where id = v_installation.id;

  if not found or v_subscription.id is null then
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (
      v_installation.organization_id, v_installation.id,
      'INSTALLATION_BLOCKED', 'SYSTEM', 'heartbeat',
      jsonb_build_object('reason', 'SUBSCRIPTION_NOT_ACTIVE')
    );

    return jsonb_build_object(
      'blocked', true,
      'reason', 'SUBSCRIPTION_NOT_ACTIVE',
      'installationId', v_installation.installation_key
    );
  end if;

  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id
  ) values (
    v_installation.organization_id, v_installation.id,
    'LICENSE_REFRESHED', 'INSTALLATION', v_installation.installation_key
  );

  return jsonb_build_object(
    'blocked', false,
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

revoke all on function public.license_activate_installation(text,text,text,text) from public, anon, authenticated, service_role;
revoke all on function public.license_get_heartbeat(text) from public, anon, authenticated, service_role;
revoke all on function public.license_activate_installation(text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.license_get_heartbeat(text,text) from public, anon, authenticated;
grant execute on function public.license_activate_installation(text,text,text,text,text) to service_role;
grant execute on function public.license_get_heartbeat(text,text) to service_role;

drop function public.license_activate_installation(text,text,text,text);
drop function public.license_get_heartbeat(text);
