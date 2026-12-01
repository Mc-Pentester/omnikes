-- Cache only the signed public license token and its synchronization metadata.
-- The per-installation secret is protected by Windows DPAPI and is never stored here.
alter table public.organizations
  add column if not exists "centralLicenseToken" text,
  add column if not exists "centralLicenseInstallationId" text,
  add column if not exists "centralLicenseOfflineUntil" TIMESTAMP(3),
  add column if not exists "centralLicenseLastSyncAt" TIMESTAMP(3);
