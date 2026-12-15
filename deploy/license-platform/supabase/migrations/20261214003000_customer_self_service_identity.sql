-- Customer self-service identity: deliberately separate from Supabase Auth
-- operator accounts. Operator signup/MFA policy is not modified.
create table if not exists public.license_customer_accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  organization_id uuid not null unique references public.license_organizations(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.license_customer_email_challenges (
  email text primary key,
  challenge_hash text not null,
  display_name text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts between 0 and 5),
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.license_customer_sessions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.license_customer_accounts(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.license_customer_accounts enable row level security;
alter table public.license_customer_email_challenges enable row level security;
alter table public.license_customer_sessions enable row level security;
revoke all on public.license_customer_accounts, public.license_customer_email_challenges,
  public.license_customer_sessions from anon, authenticated;
grant all on public.license_customer_accounts, public.license_customer_email_challenges,
  public.license_customer_sessions to service_role;

create or replace function public.license_customer_start_verification(
  p_email text, p_display_name text, p_challenge_hash text, p_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_email text := lower(trim(coalesce(p_email,'')));
begin
  if length(v_email) > 254 or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     or length(trim(coalesce(p_display_name,''))) < 2 or length(p_display_name) > 160
     or p_challenge_hash !~ '^[0-9a-f]{64}$'
     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;

     or p_expires_at <= now() or p_expires_at > now() + interval '20 minutes' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  insert into public.license_customer_email_challenges(email,challenge_hash,display_name,expires_at,attempts,consumed_at)
  values(v_email,p_challenge_hash,trim(p_display_name),p_expires_at,0,null)
  on conflict(email) do update set challenge_hash=excluded.challenge_hash,
    display_name=excluded.display_name, expires_at=excluded.expires_at, attempts=0, consumed_at=null, created_at=now();
  return jsonb_build_object('accepted',true);
end;
$$;

create or replace function public.license_customer_verify_email(
  p_email text, p_challenge_hash text, p_session_hash text, p_session_expires_at timestamptz
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email,'')));
  v_challenge public.license_customer_email_challenges%rowtype;
  v_account public.license_customer_accounts%rowtype;
  v_org public.license_organizations%rowtype;
  v_session_id uuid;
begin
  if p_challenge_hash !~ '^[0-9a-f]{64}$' or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_expires_at <= now() or p_session_expires_at > now() + interval '31 days' then
    raise exception 'INVALID_CUSTOMER_VERIFICATION_REQUEST' using errcode='22023';
  end if;
  select * into v_challenge from public.license_customer_email_challenges
   where email=v_email for update;
  if not found or v_challenge.consumed_at is not null
     or v_challenge.expires_at <= now() or v_challenge.attempts >= 5 then
    raise exception 'CUSTOMER_VERIFICATION_EXPIRED' using errcode='P0001';
  end if;
  if v_challenge.challenge_hash <> p_challenge_hash then
    update public.license_customer_email_challenges set attempts=attempts+1 where email=v_email;
    return jsonb_build_object('error','CUSTOMER_VERIFICATION_INVALID');
  end if;

  select * into v_account from public.license_customer_accounts where email=v_email;
  if not found then
    insert into public.license_organizations(organization_key,display_name)
    values('customer-' || replace(gen_random_uuid()::text,'-',''), v_challenge.display_name)
    returning * into v_org;
    insert into public.license_customer_accounts(email,organization_id)
    values(v_email,v_org.id) returning * into v_account;

    insert into public.license_subscriptions(organization_id,status,plan_code,billing_interval,
      starts_at,expires_at,max_installations,operator_override)
    values(v_org.id,'TRIAL','OMNIKES_249', 'ANNUAL',now(),now()+interval '7 days',1,false);

    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'ORGANIZATION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('email',v_email,'accountId',v_account.id));
    insert into public.license_events(organization_id,event_type,actor_type,actor_id,metadata)
    values(v_org.id,'SUBSCRIPTION_CREATED','SYSTEM','customer-signup',
      jsonb_build_object('planCode','OMNIKES_249','status','TRIAL','durationDays',7));
  end if;

  update public.license_customer_email_challenges set consumed_at=now() where email=v_email;
  insert into public.license_customer_sessions(account_id,token_hash,expires_at)
  values(v_account.id,p_session_hash,p_session_expires_at)
  returning id into v_session_id;

  return jsonb_build_object('accountId',v_account.id,'organizationId',v_account.organization_id,
    'sessionId',v_session_id,'email',v_email,'sessionExpiresAt',p_session_expires_at);
end;
$$;

create or replace function public.license_customer_resolve_session(p_session_hash text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_result jsonb;
begin
  if p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001';
  end if;
  select jsonb_build_object('accountId',a.id,'email',a.email,'organizationId',a.organization_id)
    into v_result
    from public.license_customer_sessions s
    join public.license_customer_accounts a on a.id=s.account_id
   where s.token_hash=p_session_hash and s.revoked_at is null and s.expires_at>now();
  if v_result is null then raise exception 'CUSTOMER_SESSION_INVALID' using errcode='P0001'; end if;
  return v_result;
end;
$$;

revoke all on function public.license_customer_start_verification(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_verify_email(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.license_customer_resolve_session(text) from public,anon,authenticated;
grant execute on function public.license_customer_start_verification(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_verify_email(text,text,text,timestamptz) to service_role;
grant execute on function public.license_customer_resolve_session(text) to service_role;
