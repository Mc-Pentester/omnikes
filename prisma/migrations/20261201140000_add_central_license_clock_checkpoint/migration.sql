-- Persist the greatest local wall-clock time observed by the Windows service.
-- This is an additive anti-rollback checkpoint; existing license cache values
-- and operational POS data remain unchanged.
alter table public.organizations
  add column if not exists "centralLicenseLastObservedAt" TIMESTAMP(3);

update public.organizations
   set "centralLicenseLastObservedAt" = "centralLicenseLastSyncAt"
 where "centralLicenseLastObservedAt" is null
   and "centralLicenseLastSyncAt" is not null;
