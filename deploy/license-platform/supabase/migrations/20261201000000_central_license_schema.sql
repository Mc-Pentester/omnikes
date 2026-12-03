-- OmniKes central licensing database.
-- Apply ONLY to the dedicated Supabase project for the license platform.
-- Never apply this migration to a customer's local POS database.

create extension if not exists pgcrypto;

create table if not exists public.license_organizations (
  id uuid primary key default gen_random_uuid(),
  organization_key text not null unique,
  display_name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.license_subscriptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.license_organizations(id) on delete restrict,
  status text not null check (status in ('TRIAL','ACTIVE','FREE','SUSPENDED','EXPIRED','CANCELLED')),
  plan_code text not null check (plan_code in ('OMNIKES_149','OMNIKES_249','OMNIKES_299','FREE')),
  billing_interval text check (billing_interval in ('MONTHLY','ANNUAL')),
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  max_installations integer not null default 1 check (max_installations > 0),
  operator_override boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists license_subscriptions_org_status_idx
  on public.license_subscriptions (organization_id, status, expires_at desc);

create table if not exists public.license_installations (
  id uuid primary key default gen_random_uuid(),
  installation_key text not null unique,
  organization_id uuid not null references public.license_organizations(id) on delete restrict,
  fingerprint_hash text not null,
  app_version text,
  status text not null default 'ACTIVE' check (status in ('ACTIVE','REVOKED','BLOCKED')),
  activated_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_license_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, fingerprint_hash)
);

create index if not exists license_installations_org_status_idx
  on public.license_installations (organization_id, status);

create table if not exists public.license_activation_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  organization_id uuid not null references public.license_organizations(id) on delete restrict,
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  redeemed_by_installation_id uuid references public.license_installations(id) on delete restrict,
  created_by_operator text not null,
  created_at timestamptz not null default now()
);

create index if not exists license_activation_codes_org_idx
  on public.license_activation_codes (organization_id, expires_at);

create table if not exists public.license_events (
  id bigint generated always as identity primary key,
  organization_id uuid references public.license_organizations(id) on delete restrict,
  installation_id uuid references public.license_installations(id) on delete restrict,
  event_type text not null check (event_type in (
    'ORGANIZATION_CREATED','SUBSCRIPTION_CREATED','SUBSCRIPTION_UPDATED',
    'ACTIVATION_CODE_ISSUED','INSTALLATION_ACTIVATED','LICENSE_REFRESHED',
    'INSTALLATION_REVOKED','INSTALLATION_BLOCKED'
  )),
  actor_type text not null check (actor_type in ('OPERATOR','INSTALLATION','SYSTEM')),
  actor_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists license_events_org_created_idx
  on public.license_events (organization_id, created_at desc);
create index if not exists license_events_installation_created_idx
  on public.license_events (installation_id, created_at desc);

-- All access is server-mediated through the Cloudflare Worker using the
-- Supabase service-role key stored as a secret. Never expose that key to clients.
alter table public.license_organizations enable row level security;
alter table public.license_subscriptions enable row level security;
alter table public.license_installations enable row level security;
alter table public.license_activation_codes enable row level security;
alter table public.license_events enable row level security;

revoke all on public.license_organizations from anon, authenticated;
revoke all on public.license_subscriptions from anon, authenticated;
revoke all on public.license_installations from anon, authenticated;
revoke all on public.license_activation_codes from anon, authenticated;
revoke all on public.license_events from anon, authenticated;

grant all on public.license_organizations to service_role;
grant all on public.license_subscriptions to service_role;
grant all on public.license_installations to service_role;
grant all on public.license_activation_codes to service_role;
grant all on public.license_events to service_role;
grant usage, select on sequence public.license_events_id_seq to service_role;
