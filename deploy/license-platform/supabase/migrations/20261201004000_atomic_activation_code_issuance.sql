-- Issue activation codes and their audit records in one database transaction.
create or replace function public.license_issue_activation_code(
  p_code_hash text,
  p_organization_id uuid,
  p_expires_at timestamptz,
  p_operator_id text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_organization_id uuid;
  v_subscription_id uuid;
  v_code_id uuid;
begin
  if length(coalesce(p_code_hash, '')) <> 64
     or p_code_hash !~ '^[0-9a-f]{64}$'
     or p_organization_id is null
     or p_expires_at is null
     or p_expires_at <= now()
     or length(trim(coalesce(p_operator_id, ''))) = 0
     or length(p_operator_id) > 120 then
    raise exception 'INVALID_CODE_REQUEST' using errcode = '22023';
  end if;

  select id into v_organization_id
    from public.license_organizations
   where id = p_organization_id
   for update;

  if not found then
    raise exception 'ORGANIZATION_NOT_FOUND' using errcode = 'P0001';
  end if;

  select id into v_subscription_id
    from public.license_subscriptions
   where organization_id = p_organization_id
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

  insert into public.license_activation_codes (
    code_hash, organization_id, expires_at, created_by_operator
  ) values (
    p_code_hash, p_organization_id, p_expires_at, trim(p_operator_id)
  ) returning id into v_code_id;

  insert into public.license_events (
    organization_id, event_type, actor_type, actor_id, metadata
  ) values (
    p_organization_id, 'ACTIVATION_CODE_ISSUED', 'OPERATOR', trim(p_operator_id),
    jsonb_build_object('expiresAt', p_expires_at, 'activationCodeId', v_code_id)
  );

  return jsonb_build_object(
    'activationCodeId', v_code_id,
    'organizationId', p_organization_id,
    'expiresAt', p_expires_at
  );
end;
$$;

revoke all on function public.license_issue_activation_code(text,uuid,timestamptz,text)
  from public, anon, authenticated;
grant execute on function public.license_issue_activation_code(text,uuid,timestamptz,text)
  to service_role;
