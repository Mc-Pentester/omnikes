-- Enforce the seven-day trial and perpetual LEGACY contract, and keep
-- activation and heartbeat subscription selection identical.
-- Apply only to the dedicated Supabase licensing project.

-- Normalize any pre-deployment operator records before adding constraints.
update public.license_subscriptions
   set expires_at = starts_at + interval '7 days',
       billing_interval = null,
       updated_at = now()
 where status = 'TRIAL';

update public.license_subscriptions
   set expires_at = null,
       billing_interval = null,
       updated_at = now()
 where status = 'LEGACY';

alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_trial_duration_check;
alter table public.license_subscriptions
  add constraint license_subscriptions_trial_duration_check
  check (
    status <> 'TRIAL'
    or (
      plan_code = 'OMNIKES_249'
      and billing_interval is null
      and expires_at = starts_at + interval '7 days'
    )
  );

alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_legacy_perpetual_check;
alter table public.license_subscriptions
  add constraint license_subscriptions_legacy_perpetual_check
  check (
    status <> 'LEGACY'
    or (
      plan_code = 'OMNIKES_149'
      and billing_interval is null
      and expires_at is null
    )
  );

alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_active_expiry_check;
alter table public.license_subscriptions
  add constraint license_subscriptions_active_expiry_check
  check (status <> 'ACTIVE' or expires_at is not null);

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
   order by created_at desc, id desc
   limit 1
   for share;

  if not found then
    raise exception 'SUBSCRIPTION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  if not (
    v_subscription.status = 'LEGACY'
    or (v_subscription.status = 'FREE' and
        (v_subscription.expires_at is null or v_subscription.expires_at > now()))
    or (v_subscription.status in ('ACTIVE','TRIAL') and v_subscription.expires_at > now())
  ) then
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


create or replace function public.license_operator_create_subscription(
  p_actor_email text, p_organization_id uuid, p_plan_code text, p_status text,
  p_billing_interval text, p_starts_at timestamptz, p_expires_at timestamptz,
  p_max_installations integer, p_operator_override boolean
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.license_subscriptions%rowtype;
  v_expires_at timestamptz;
begin
  if p_starts_at is not null and p_status = 'TRIAL' then
    v_expires_at := p_starts_at + interval '7 days';
  else
    v_expires_at := p_expires_at;
  end if;

  if length(trim(coalesce(p_actor_email, ''))) = 0
     or p_organization_id is null
     or p_plan_code not in ('OMNIKES_149','OMNIKES_249','OMNIKES_299','FREE')
     or p_status not in ('TRIAL','ACTIVE','FREE','LEGACY')
     or (p_billing_interval is not null and p_billing_interval not in ('MONTHLY','ANNUAL'))
     or p_starts_at is null
     or (p_status in ('ACTIVE','TRIAL') and (v_expires_at is null or v_expires_at <= now()))
     or (v_expires_at is not null and v_expires_at <= p_starts_at)
     or (p_status = 'TRIAL' and (
       p_plan_code <> 'OMNIKES_249'
       or p_billing_interval is not null
       or (p_expires_at is not null and p_expires_at <> v_expires_at)
     ))
     or (p_status = 'ACTIVE' and (
       p_plan_code = 'FREE' or p_billing_interval is null
     ))
     or (p_status = 'FREE' and (
       p_plan_code <> 'FREE' or p_billing_interval is not null
     ))
     or (p_status = 'LEGACY' and (
       p_plan_code <> 'OMNIKES_149'
       or p_billing_interval is not null
       or v_expires_at is not null
     ))
     or coalesce(p_max_installations, 0) < 1 then
    raise exception 'INVALID_SUBSCRIPTION_REQUEST' using errcode = '22023';
  end if;

  perform 1 from public.license_organizations where id = p_organization_id for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001'; end if;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations, operator_override, created_at, updated_at
  ) values (
    p_organization_id, p_status, p_plan_code, p_billing_interval, p_starts_at,
    v_expires_at, p_max_installations, coalesce(p_operator_override, false),
    clock_timestamp(), clock_timestamp()
  ) returning * into v_sub;

  insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
  values (p_organization_id, 'SUBSCRIPTION_CREATED', 'OPERATOR', trim(p_actor_email),
    jsonb_build_object('subscriptionId', v_sub.id, 'planCode', v_sub.plan_code,
      'status', v_sub.status, 'billingInterval', v_sub.billing_interval,
      'startsAt', v_sub.starts_at, 'expiresAt', v_sub.expires_at,
      'maxInstallations', v_sub.max_installations));

  return jsonb_build_object('id', v_sub.id, 'organizationId', v_sub.organization_id,
    'status', v_sub.status, 'planCode', v_sub.plan_code,
    'billingInterval', v_sub.billing_interval, 'startsAt', v_sub.starts_at,
    'expiresAt', v_sub.expires_at, 'maxInstallations', v_sub.max_installations,
    'operatorOverride', v_sub.operator_override);
end;
$$;

create or replace function public.license_operator_set_subscription_status(
  p_actor_email text, p_subscription_id uuid, p_status text
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.license_subscriptions%rowtype;
  v_previous_status text;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0
     or p_subscription_id is null
     or p_status not in ('ACTIVE','SUSPENDED','EXPIRED','CANCELLED','TRIAL','FREE','LEGACY') then
    raise exception 'INVALID_SUBSCRIPTION_STATUS_REQUEST' using errcode = '22023';
  end if;

  select * into v_sub from public.license_subscriptions
   where id = p_subscription_id for update;
  if not found then raise exception 'SUBSCRIPTION_NOT_FOUND' using errcode = 'P0001'; end if;

  if (p_status = 'FREE' and (
       v_sub.plan_code <> 'FREE' or v_sub.billing_interval is not null
     ))
     or (p_status = 'ACTIVE' and (
       v_sub.plan_code = 'FREE' or v_sub.billing_interval is null or
       v_sub.expires_at is null or v_sub.expires_at <= now()
     ))
     or (p_status = 'LEGACY' and (
       v_sub.plan_code <> 'OMNIKES_149'
       or v_sub.billing_interval is not null
       or v_sub.expires_at is not null
     ))
     or (p_status = 'TRIAL' and (
       v_sub.plan_code <> 'OMNIKES_249'
       or v_sub.billing_interval is not null
       or v_sub.expires_at is distinct from v_sub.starts_at + interval '7 days'
       or v_sub.expires_at <= now()
     )) then
    raise exception 'INVALID_SUBSCRIPTION_STATUS_PLAN_PAIR' using errcode = '22023';
  end if;

  v_previous_status := v_sub.status;
  update public.license_subscriptions set status = p_status, updated_at = now()
   where id = v_sub.id returning * into v_sub;

  insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
  values (v_sub.organization_id, 'SUBSCRIPTION_UPDATED', 'OPERATOR', trim(p_actor_email),
    jsonb_build_object('subscriptionId', v_sub.id, 'previousStatus', v_previous_status,
      'newStatus', p_status, 'planCode', v_sub.plan_code));

  return jsonb_build_object('id', v_sub.id, 'organizationId', v_sub.organization_id,
    'status', v_sub.status, 'planCode', v_sub.plan_code, 'expiresAt', v_sub.expires_at);
end;
$$;

revoke all on function public.license_activate_installation(text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.license_get_heartbeat(text,text) from public, anon, authenticated;
revoke all on function public.license_operator_create_subscription(text,uuid,text,text,text,timestamptz,timestamptz,integer,boolean) from public, anon, authenticated;
revoke all on function public.license_operator_set_subscription_status(text,uuid,text) from public, anon, authenticated;
grant execute on function public.license_activate_installation(text,text,text,text,text) to service_role;
grant execute on function public.license_get_heartbeat(text,text) to service_role;
grant execute on function public.license_operator_create_subscription(text,uuid,text,text,text,timestamptz,timestamptz,integer,boolean) to service_role;
grant execute on function public.license_operator_set_subscription_status(text,uuid,text) to service_role;
