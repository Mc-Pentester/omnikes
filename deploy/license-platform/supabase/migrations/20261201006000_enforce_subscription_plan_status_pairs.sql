-- Keep centrally provisioned status/plan pairs aligned with the local
-- subscription entitlement engine and the approved trial policy.
alter table public.license_subscriptions
  drop constraint if exists license_subscriptions_status_plan_consistency_check;

alter table public.license_subscriptions
  add constraint license_subscriptions_status_plan_consistency_check
  check (
    (status <> 'FREE' or plan_code = 'FREE')
    and (status <> 'ACTIVE' or plan_code <> 'FREE')
    and (status <> 'LEGACY' or plan_code = 'OMNIKES_149')
    and (status <> 'TRIAL' or plan_code = 'OMNIKES_249')
  );
