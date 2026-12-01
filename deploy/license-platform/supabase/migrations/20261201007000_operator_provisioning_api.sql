-- Operator provisioning and lifecycle API for the central license platform.
-- Apply only to the dedicated Supabase licensing project.

create index if not exists license_organizations_created_idx
  on public.license_organizations (created_at desc);
create index if not exists license_events_created_idx
  on public.license_events (created_at desc);

create or replace function public.license_operator_dashboard(p_actor_email text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 then
    raise exception 'OPERATOR_ID_REQUIRED' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'organizations', (select count(*) from public.license_organizations),
    'activeSubscriptions', (select count(*) from public.license_subscriptions
      where status in ('ACTIVE','TRIAL','FREE','LEGACY')
        and starts_at <= now() and (expires_at is null or expires_at > now())),
    'expiringSubscriptions', (select count(*) from public.license_subscriptions
      where status in ('ACTIVE','TRIAL') and expires_at > now()
        and expires_at <= now() + interval '30 days'),
    'activeInstallations', (select count(*) from public.license_installations where status = 'ACTIVE'),
    'revokedInstallations', (select count(*) from public.license_installations where status = 'REVOKED'),
    'recentEvents', (select count(*) from public.license_events where created_at >= now() - interval '24 hours')
  );
end;
$$;

create or replace function public.license_operator_list_organizations(p_actor_email text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 then
    raise exception 'OPERATOR_ID_REQUIRED' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(item order by created_at desc), '[]'::jsonb)
    into v_result
    from (
      select o.created_at,
        jsonb_build_object(
          'id', o.id,
          'organizationKey', o.organization_key,
          'displayName', o.display_name,
          'createdAt', o.created_at,
          'subscriptions', coalesce((
            select jsonb_agg(jsonb_build_object(
              'id', s.id, 'status', s.status, 'planCode', s.plan_code,
              'billingInterval', s.billing_interval, 'startsAt', s.starts_at,
              'expiresAt', s.expires_at, 'maxInstallations', s.max_installations,
              'operatorOverride', s.operator_override
            ) order by s.created_at desc)
            from public.license_subscriptions s where s.organization_id = o.id
          ), '[]'::jsonb),
          'activeInstallations', (select count(*) from public.license_installations i
            where i.organization_id = o.id and i.status = 'ACTIVE')
        ) as item
      from public.license_organizations o
    ) organizations;
  return v_result;
end;
$$;

create or replace function public.license_operator_create_organization(
  p_actor_email text, p_organization_key text, p_display_name text
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_org public.license_organizations%rowtype;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0
     or length(trim(coalesce(p_organization_key, ''))) < 2
     or length(p_organization_key) > 80
     or p_organization_key !~ '^[A-Za-z0-9][A-Za-z0-9_-]*$'
     or length(trim(coalesce(p_display_name, ''))) < 2
     or length(p_display_name) > 160 then
    raise exception 'INVALID_ORGANIZATION_REQUEST' using errcode = '22023';
  end if;
  insert into public.license_organizations (organization_key, display_name)
  values (lower(trim(p_organization_key)), trim(p_display_name))
  returning * into v_org;

  insert into public.license_events (organization_id, event_type, actor_type, actor_id, metadata)
  values (v_org.id, 'ORGANIZATION_CREATED', 'OPERATOR', trim(p_actor_email),
    jsonb_build_object('organizationKey', v_org.organization_key, 'displayName', v_org.display_name));

  return jsonb_build_object('id', v_org.id, 'organizationKey', v_org.organization_key,
    'displayName', v_org.display_name, 'createdAt', v_org.created_at);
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
declare v_sub public.license_subscriptions%rowtype;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0
     or p_organization_id is null
     or p_plan_code not in ('OMNIKES_149','OMNIKES_249','OMNIKES_299','FREE')
     or p_status not in ('TRIAL','ACTIVE','FREE','LEGACY')
     or (p_billing_interval is not null and p_billing_interval not in ('MONTHLY','ANNUAL'))
     or p_starts_at is null
     or (p_status in ('ACTIVE','TRIAL') and p_expires_at is null)
     or (p_expires_at is not null and p_expires_at <= p_starts_at)
     or coalesce(p_max_installations, 0) < 1
     or (p_status = 'FREE' and p_plan_code <> 'FREE')
     or (p_status = 'ACTIVE' and p_plan_code = 'FREE')
     or (p_status = 'LEGACY' and p_plan_code <> 'OMNIKES_149')
     or (p_status = 'TRIAL' and p_plan_code <> 'OMNIKES_249') then
    raise exception 'INVALID_SUBSCRIPTION_REQUEST' using errcode = '22023';
  end if;
  perform 1 from public.license_organizations where id = p_organization_id for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001'; end if;

  insert into public.license_subscriptions (
    organization_id, status, plan_code, billing_interval, starts_at,
    expires_at, max_installations, operator_override
  ) values (
    p_organization_id, p_status, p_plan_code, p_billing_interval, p_starts_at,
    p_expires_at, p_max_installations, coalesce(p_operator_override, false)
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
declare v_sub public.license_subscriptions%rowtype;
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
  if (p_status = 'FREE' and v_sub.plan_code <> 'FREE')
     or (p_status = 'ACTIVE' and v_sub.plan_code = 'FREE')
     or (p_status = 'LEGACY' and v_sub.plan_code <> 'OMNIKES_149')
     or (p_status = 'TRIAL' and v_sub.plan_code <> 'OMNIKES_249') then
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

create or replace function public.license_operator_list_installations(
  p_actor_email text, p_organization_id uuid
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 or p_organization_id is null then
    raise exception 'INVALID_INSTALLATION_QUERY' using errcode = '22023';
  end if;
  if not exists (select 1 from public.license_organizations where id = p_organization_id) then
    raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', i.id, 'installationKey', i.installation_key, 'appVersion', i.app_version,
    'status', i.status, 'activatedAt', i.activated_at, 'lastSeenAt', i.last_seen_at,
    'revokedAt', i.revoked_at
  ) order by i.last_seen_at desc nulls last), '[]'::jsonb)
  into v_result from public.license_installations i where i.organization_id = p_organization_id;
  return v_result;
end;
$$;

create or replace function public.license_operator_revoke_installation(
  p_actor_email text, p_installation_id uuid
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_installation public.license_installations%rowtype;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 or p_installation_id is null then
    raise exception 'INVALID_INSTALLATION_REQUEST' using errcode = '22023';
  end if;
  select * into v_installation from public.license_installations
   where id = p_installation_id for update;
  if not found then raise exception 'INSTALLATION_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_installation.status <> 'REVOKED' then
    update public.license_installations set status = 'REVOKED',
      revoked_at = now(), updated_at = now()
     where id = v_installation.id returning * into v_installation;
    insert into public.license_events (
      organization_id, installation_id, event_type, actor_type, actor_id, metadata
    ) values (v_installation.organization_id, v_installation.id, 'INSTALLATION_REVOKED',
      'OPERATOR', trim(p_actor_email), jsonb_build_object('installationKey', v_installation.installation_key));
  end if;
  return jsonb_build_object('id', v_installation.id,
    'installationKey', v_installation.installation_key, 'status', v_installation.status,
    'revokedAt', v_installation.revoked_at);
end;
$$;

create or replace function public.license_operator_list_events(p_actor_email text, p_limit integer default 100)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 then
    raise exception 'OPERATOR_ID_REQUIRED' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id, 'organizationId', e.organization_id, 'installationId', e.installation_id,
    'eventType', e.event_type, 'actorType', e.actor_type, 'actorId', e.actor_id,
    'metadata', e.metadata, 'createdAt', e.created_at
  ) order by e.created_at desc), '[]'::jsonb)
  into v_result from (
    select * from public.license_events order by created_at desc
    limit greatest(1, least(coalesce(p_limit, 100), 250))
  ) e;
  return v_result;
end;
$$;

do $$
declare fn record;
begin
  for fn in select p.oid::regprocedure as signature
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'license_operator_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.signature);
    execute format('grant execute on function %s to service_role', fn.signature);
  end loop;
end;
$$;
