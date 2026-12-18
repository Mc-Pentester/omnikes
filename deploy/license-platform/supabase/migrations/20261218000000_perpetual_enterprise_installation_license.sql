-- Issue one signed, installation-bound Enterprise license with no renewal.
-- Apply ONLY to the dedicated central licensing Supabase project.
-- This does not modify customer POS databases or ordinary subscriptions.

alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_status_check;
alter table public.license_subscriptions
  add constraint license_subscriptions_status_check
  check (status in ('TRIAL','ACTIVE','FREE','LEGACY','PERPETUAL','SUSPENDED','EXPIRED','CANCELLED'));

alter table public.license_events
  drop constraint if exists license_events_event_type_check;
alter table public.license_events
  add constraint license_events_event_type_check
  check (event_type in (
    'ORGANIZATION_CREATED','SUBSCRIPTION_CREATED','SUBSCRIPTION_UPDATED',
    'SUBSCRIPTION_EXPIRED','PAYMENT_CREATED','PAYMENT_SUCCEEDED','PAYMENT_FAILED',
    'PAYMENT_REFUNDED','ACTIVATION_CODE_ISSUED','INSTALLATION_ACTIVATED',
    'LICENSE_REFRESHED','INSTALLATION_REVOKED','INSTALLATION_BLOCKED',
    'INSTALLATION_REACTIVATED','PERPETUAL_LICENSE_ISSUED'
  ));

create or replace function public.license_operator_issue_perpetual_license(
  p_actor_email text,
  p_installation_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_installation public.license_installations%rowtype;
begin
  if length(trim(coalesce(p_actor_email, ''))) = 0 or p_installation_id is null then
    raise exception 'INVALID_PERPETUAL_LICENSE_REQUEST' using errcode = '22023';
  end if;

  select * into v_installation
    from public.license_installations
   where id = p_installation_id
   for update;

  if not found then
    raise exception 'INSTALLATION_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_installation.status <> 'ACTIVE' then
    raise exception 'INSTALLATION_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  if exists (
    select 1 from public.license_events
     where installation_id = v_installation.id
       and event_type = 'PERPETUAL_LICENSE_ISSUED'
  ) then
    raise exception 'PERPETUAL_LICENSE_ALREADY_ISSUED' using errcode = '23505';
  end if;

  insert into public.license_events (
    organization_id, installation_id, event_type, actor_type, actor_id, metadata
  ) values (
    v_installation.organization_id, v_installation.id,
    'PERPETUAL_LICENSE_ISSUED', 'OPERATOR', trim(p_actor_email),
    jsonb_build_object(
      'planCode', 'OMNIKES_299',
      'status', 'PERPETUAL',
      'installationKey', v_installation.installation_key,
      'issuedAt', now()
    )
  );

  return jsonb_build_object(
    'installationId', v_installation.installation_key,
    'organizationId', v_installation.organization_id,
    'subscriptionId', null,
    'planCode', 'OMNIKES_299',
    'subscriptionStatus', 'PERPETUAL',
    'subscriptionExpiresAt', null,
    'maxInstallations', 1
  );
end;
$$;

revoke all on function public.license_operator_issue_perpetual_license(text, uuid)
  from public, anon, authenticated;
grant execute on function public.license_operator_issue_perpetual_license(text, uuid)
  to service_role;
