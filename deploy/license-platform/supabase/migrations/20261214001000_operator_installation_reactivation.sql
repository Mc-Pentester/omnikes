-- Extend the audit-event allowlist for the operator reactivation action.
alter table public.license_events
  drop constraint if exists license_events_event_type_check;
alter table public.license_events
  add constraint license_events_event_type_check
  check (event_type in (
    'ORGANIZATION_CREATED','SUBSCRIPTION_CREATED','SUBSCRIPTION_UPDATED',
    'SUBSCRIPTION_EXPIRED','PAYMENT_CREATED','PAYMENT_SUCCEEDED','PAYMENT_FAILED',
    'PAYMENT_REFUNDED','ACTIVATION_CODE_ISSUED','INSTALLATION_ACTIVATED',
    'LICENSE_REFRESHED','INSTALLATION_REVOKED','INSTALLATION_BLOCKED',
    'INSTALLATION_REACTIVATED'
  ));

-- Safely restore a previously revoked installation without changing its identity or secret.
create or replace function public.license_operator_reactivate_installation(
  p_actor_email text, p_installation_id uuid
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_installation public.license_installations%rowtype;
  v_max_installations integer;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 or p_installation_id is null then
    raise exception 'INVALID_INSTALLATION_REQUEST' using errcode = '22023';
  end if;
  select * into v_installation from public.license_installations
   where id = p_installation_id for update;
  if not found then raise exception 'INSTALLATION_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_installation.status <> 'REVOKED' then
    raise exception 'INSTALLATION_NOT_REVOKED' using errcode = 'P0001';
  end if;
  if v_installation.installation_secret_hash is null then
    raise exception 'INSTALLATION_SECRET_MISSING' using errcode = 'P0001';
  end if;

  perform 1 from public.license_organizations
   where id = v_installation.organization_id for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001'; end if;

  select s.max_installations into v_max_installations
    from public.license_subscriptions s
   where s.organization_id = v_installation.organization_id
     and s.status in ('ACTIVE','TRIAL','FREE','LEGACY')
     and s.starts_at <= now()
     and (s.expires_at is null or s.expires_at > now())
   order by s.created_at desc limit 1;
  if not found then raise exception 'SUBSCRIPTION_NOT_ACTIVE' using errcode = 'P0001'; end if;

  if (select count(*) from public.license_installations
       where organization_id = v_installation.organization_id and status = 'ACTIVE')
       >= v_max_installations then
    raise exception 'INSTALLATION_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  update public.license_installations
     set status = 'ACTIVE', revoked_at = null, updated_at = now()
   where id = v_installation.id returning * into v_installation;
  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_installation.organization_id, v_installation.id, 'INSTALLATION_REACTIVATED',
    'OPERATOR', trim(p_actor_email),
    jsonb_build_object('installationKey', v_installation.installation_key)
  );
  return jsonb_build_object('id', v_installation.id,
    'installationKey', v_installation.installation_key,
    'status', v_installation.status, 'revokedAt', v_installation.revoked_at);
end;
$$;
revoke all on function public.license_operator_reactivate_installation(text, uuid)
  from public, anon, authenticated;
grant execute on function public.license_operator_reactivate_installation(text, uuid)
  to service_role;
